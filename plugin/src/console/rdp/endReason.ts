/*
 * Why a remote desktop could not connect, or why its session ended, in
 * plain words for the console's overlay. IronRDP rejects with an IronError
 * (a kind, and the RDCleanPath error the guest bridge sent); the bridge's
 * codes are in bridge/internal/rdp/rdcleanpath.go.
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
  // 16387 is left to the session limits.
  DISABLED: 16388,
} as const;

const WSA_TIMED_OUT = 10060;
const WSA_REFUSED = 10061;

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
        return 'Nothing answers on the RDP port of the VM. Turn on Remote Desktop in the guest, and allow it through its firewall.';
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

/**
 * Why an open session ended: the reason IronRDP's run() gave, or the error
 * it rejected with. `byUser`: the user pressed Disconnect.
 */
export function sessionEnd(reason: string | undefined, opts: { byUser?: boolean; error?: unknown } = {}): string {
  if (opts.byUser) return 'You disconnected.';
  if (opts.error !== undefined) {
    const why = firstLine(opts.error);
    return why ? `The connection was lost: ${why}` : 'The connection was lost.';
  }
  switch (reason) {
    case 'server initiated disconnect':
      return 'The VM ended the session.';
    case 'user initiated disconnect':
      return 'The session was closed.';
  }
  // The VM's own reason, e.g. "[Protocol independent error] Another user connected ...".
  const text = (reason ?? '').replace(/^\[[^\]]*\]:?\s*/, '').trim();
  if (!text) return 'The remote desktop session ended.';
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
