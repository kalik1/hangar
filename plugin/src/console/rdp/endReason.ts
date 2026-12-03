/*
 * Why a remote desktop could not connect, or why its session ended, in
 * plain words for the console's overlay. IronRDP rejects with an IronError
 * (a kind, and the RDCleanPath error the guest bridge sent); the bridge's
 * codes are in bridge/internal/rdp/rdcleanpath.go. A session that ends
 * resolves with the guest's reason, as text only: Windows' ErrorInfo code
 * reaches the page as IronRDP's description of it, which the console
 * matches. How the guest bridge closed the websocket tells the network
 * cases apart (bridge/internal/rdp/gateway.go).
 */

/** IronErrorKind of iron-remote-desktop. */
const KIND = {
  General: 0,
  WrongPassword: 1,
  LogonFailure: 2,
  AccessDenied: 3,
  RDCleanPath: 4,
  ProxyConnect: 5,
  NegotiationFailure: 6,
} as const;

/** RDCleanPath error codes: IronRDP's standard ones, then the guest bridge's own. */
export const RDCLEANPATH = {
  GENERAL: 1,
  TARGET_UNREACHABLE: 103,
  TLS_HANDSHAKE_FAILED: 105,
  NO_ADDRESS: 16384,
  NOT_RDP: 16385,
  NO_TLS: 16386,
  DISABLED: 16387,
} as const;

const WSA_TIMED_OUT = 10060;
const WSA_REFUSED = 10061;
/** The guest bridge's answer above its cap of sessions per pod. */
const HTTP_TOO_MANY_REQUESTS = 429;

interface RDCleanPathDetails {
  httpStatusCode?: number;
  wsaErrorCode?: number;
  tlsAlertCode?: number;
  errorCode?: number;
}

/** The parts of IronRDP's IronError the console reads. */
interface IronErrorLike {
  kind: () => number;
  backtrace: () => string;
  rdcleanpathDetails?: () => RDCleanPathDetails | undefined;
}

function isIronError(e: unknown): e is IronErrorLike {
  const x = e as Partial<IronErrorLike> | null;
  return typeof x?.kind === 'function' && typeof x.backtrace === 'function';
}

function firstLine(e: unknown): string {
  let text: string;
  if (isIronError(e)) text = e.backtrace();
  else if (e instanceof Error) text = e.message;
  else text = e === undefined || e === null ? '' : String(e);
  return text.split('\n')[0].trim();
}

function bridgeRefusal(d: RDCleanPathDetails | undefined): string {
  switch (d?.errorCode) {
    case RDCLEANPATH.TARGET_UNREACHABLE:
      if (d.wsaErrorCode === WSA_REFUSED)
        return 'Nothing answers on the RDP port of the VM. Turn on Remote Desktop in the guest, and allow it through its firewall: for Windows, Configure → Remote desktop (RDP) does it.';
      if (d.wsaErrorCode === WSA_TIMED_OUT)
        return 'The VM did not answer on the RDP port in time. Check that Remote Desktop is on in the guest, and that its firewall allows it.';
      return 'The guest bridge could not reach the VM.';
    case RDCLEANPATH.NO_ADDRESS:
      return 'The VM reports no network address yet. Wait until it has started, or check its network.';
    case RDCLEANPATH.NOT_RDP:
      return 'Something answers on the RDP port of the VM, but it is not a remote desktop server.';
    case RDCLEANPATH.NO_TLS:
      return 'The VM offers only standard RDP security, without TLS, which Hangar does not support. Turn on Network Level Authentication in the guest.';
    case RDCLEANPATH.DISABLED:
      return 'Remote desktop is off for this VM. Switch it on in Configure → Remote desktop (RDP).';
    case RDCLEANPATH.TLS_HANDSHAKE_FAILED:
      return d.tlsAlertCode
        ? `The secure connection to the VM failed (TLS alert ${d.tlsAlertCode}).`
        : 'The secure connection to the VM failed.';
    default:
      if (d?.errorCode === RDCLEANPATH.GENERAL && d.httpStatusCode === HTTP_TOO_MANY_REQUESTS)
        return 'The guest bridge is serving as many remote desktop sessions as it can. Close another one, or try again later.';
      return d?.httpStatusCode
        ? `The guest bridge refused the connection (HTTP ${d.httpStatusCode}).`
        : 'The guest bridge refused the connection.';
  }
}

/** Why connect() failed: the session never opened. */
export function connectError(e: unknown): string {
  if (isIronError(e)) {
    switch (e.kind()) {
      case KIND.WrongPassword:
      case KIND.LogonFailure:
        return 'The VM refused the user name or password.';
      case KIND.AccessDenied:
        return 'This account may not sign in remotely. In the VM, add it to the Remote Desktop Users group.';
      case KIND.RDCleanPath:
        return bridgeRefusal(e.rdcleanpathDetails?.());
      case KIND.ProxyConnect:
        return 'The connection through the cluster failed. Check that the guest bridge is installed and running.';
      case KIND.NegotiationFailure:
        return "The VM's remote desktop refused the security settings.";
    }
  }
  const why = firstLine(e);
  return why ? `The connection failed: ${why}` : 'The connection failed.';
}

/** How the websocket closed: its close event. */
export interface SocketClose {
  code: number;
  reason?: string;
}

/** Websocket close codes the guest bridge sends. */
const CLOSE = { NORMAL: 1000, GOING_AWAY: 1001, INTERNAL_ERROR: 1011 } as const;

/**
 * Windows' ErrorInfo codes as IronRDP describes them (ironrdp-pdu,
 * server_error_info.rs; the reason after "[Protocol independent error] "),
 * and what the console says. Others keep IronRDP's text.
 */
const ERROR_INFO: Record<string, string> = {
  // Signed out, disconnected from inside.
  'The disconnection was initiated by the user logging off his or her session on the server': 'You signed out of the VM.',
  "The disconnection was initiated by an administrative tool on the server running in the user's session":
    'The session was disconnected from inside the VM. Its programs keep running: reconnect to go back to them.',
  // Taken over.
  'Another user connected to the server, forcing the disconnection of the current connection':
    "Another connection took over this session: someone signed in to the VM from another remote desktop, or on the VM's own screen.",
  // The VM's administrator, limits and power.
  'The disconnection was initiated by an administrative tool on the server in another session':
    'An administrator of the VM disconnected the session.',
  'The disconnection was due to a forced logoff initiated by an administrative tool on the server in another session':
    'An administrator of the VM signed the session out.',
  'The idle session limit timer on the server has elapsed': "The session was idle for longer than the VM's limit.",
  'The active session limit timer on the server has elapsed': "The session reached the VM's time limit.",
  'The remote server is busy shutting down': 'The VM is shutting down.',
  'The remote server is busy rebooting': 'The VM is restarting.',
  // Credentials and rights.
  'The user cannot connect to the server due to insufficient access privileges':
    'This account may not sign in remotely. In the VM, add it to the Remote Desktop Users group.',
  'The server denied the connection': 'The VM refused the connection.',
};

/** IronRDP's categories of ErrorInfo, and how the console words a code it does not know. */
const ERROR_INFO_CATEGORY: [prefix: string, lead: string][] = [
  ['[Protocol independent error] ', "The VM's remote desktop failed: "],
  ['[Protocol independent licensing error] ', 'The VM refused the session for licensing: '],
  ['[RDP specific code]: ', 'The VM ended the session after a protocol error: '],
];

function sentence(lead: string, text: string): string {
  const body = lead ? text.charAt(0).toLowerCase() + text.slice(1) : text;
  const out = lead + body;
  return /[.!?]$/.test(out) ? out : `${out}.`;
}

/**
 * Why an open session ended: the reason IronRDP's run() gave, or the error
 * it rejected with and how the websocket closed. `byUser`: the user
 * pressed Disconnect.
 */
export function sessionEnd(
  reason: string | undefined,
  opts: { byUser?: boolean; error?: unknown; close?: SocketClose } = {}
): string {
  if (opts.byUser) return 'You disconnected.';
  if (opts.error !== undefined) {
    switch (opts.close?.code) {
      case CLOSE.GOING_AWAY:
        return 'The guest bridge serving the session stopped (a restart or an update). Reconnect to continue.';
      case CLOSE.INTERNAL_ERROR:
        return 'The connection between the guest bridge and the VM failed.';
      case CLOSE.NORMAL:
        return 'The VM closed the connection.';
    }
    const why = firstLine(opts.error);
    return why ? `The connection was lost: ${why}` : 'The connection was lost.';
  }
  switch (reason) {
    case 'server initiated disconnect':
      return 'The VM ended the session.';
    case 'user initiated disconnect':
      return 'The session was closed.';
  }
  const text = (reason ?? '').trim();
  for (const [prefix, lead] of ERROR_INFO_CATEGORY) {
    if (!text.startsWith(prefix)) continue;
    const info = text.slice(prefix.length).trim();
    if (!info) break;
    if (prefix === ERROR_INFO_CATEGORY[0][0] && ERROR_INFO[info]) return ERROR_INFO[info];
    return sentence(lead, info);
  }
  // Another reason of the VM's, without a category we know.
  const plain = text.replace(/^\[[^\]]*\]:?\s*/, '').trim();
  if (!plain) return 'The remote desktop session ended.';
  return sentence('', plain);
}
