import { describe, expect, it } from 'vitest';
import { connectError, sessionEnd } from './endReason';

/** An error as IronRDP's connect() and run() reject with. */
const ironError = (kind: number, details?: Record<string, number>, backtrace = 'technical detail') => ({
  kind: () => kind,
  backtrace: () => backtrace,
  rdcleanpathDetails: () => details,
});

describe('why a remote desktop could not connect', () => {
  it('says the guest refused the credentials', () => {
    expect(connectError(ironError(1))).toBe('The VM refused the user name or password.');
    expect(connectError(ironError(2))).toBe('The VM refused the user name or password.');
    expect(connectError(ironError(3))).toBe(
      'This account may not sign in remotely. In the VM, add it to the Remote Desktop Users group.'
    );
  });

  it("explains the guest bridge's refusals", () => {
    const rdcp = (d: Record<string, number>) => connectError(ironError(4, d));
    expect(rdcp({ errorCode: 103, wsaErrorCode: 10061 })).toBe(
      'Nothing answers on the RDP port of the VM. Turn on Remote Desktop in the guest, and allow it through its firewall: for Windows, Configure → Remote desktop (RDP) does it.'
    );
    expect(rdcp({ errorCode: 103, wsaErrorCode: 10060 })).toBe(
      'The VM did not answer on the RDP port in time. Check that Remote Desktop is on in the guest, and that its firewall allows it.'
    );
    expect(rdcp({ errorCode: 103 })).toBe('The guest bridge could not reach the VM.');
    expect(rdcp({ errorCode: 16384 })).toBe('The VM reports no network address yet. Wait until it has started, or check its network.');
    expect(rdcp({ errorCode: 16385 })).toBe('Something answers on the RDP port of the VM, but it is not a remote desktop server.');
    expect(rdcp({ errorCode: 16386 })).toBe(
      'The VM offers only standard RDP security, without TLS, which Hangar does not support. Turn on Network Level Authentication in the guest.'
    );
    expect(rdcp({ errorCode: 16387 })).toBe('Remote desktop is off for this VM. Switch it on in Configure → Remote desktop (RDP).');
    expect(rdcp({ errorCode: 105, tlsAlertCode: 40 })).toBe('The secure connection to the VM failed (TLS alert 40).');
    expect(rdcp({ errorCode: 105 })).toBe('The secure connection to the VM failed.');
    expect(rdcp({ errorCode: 1, httpStatusCode: 501 })).toBe('The guest bridge refused the connection (HTTP 501).');
    expect(rdcp({ errorCode: 1 })).toBe('The guest bridge refused the connection.');
    expect(connectError(ironError(4))).toBe('The guest bridge refused the connection.');
  });

  it('says the cluster path failed, and the security negotiation', () => {
    expect(connectError(ironError(5))).toBe(
      'The connection through the cluster failed. Check that the guest bridge is installed and running.'
    );
    expect(connectError(ironError(6))).toBe("The VM's remote desktop refused the security settings.");
  });

  it('keeps the first line of anything else, and copes with plain errors', () => {
    expect(connectError(ironError(0, undefined, 'websocket closed\n  at stack'))).toBe('The connection failed: websocket closed');
    expect(connectError(new Error('boom'))).toBe('The connection failed: boom');
    expect(connectError('nope')).toBe('The connection failed: nope');
    expect(connectError(undefined)).toBe('The connection failed.');
  });
});

describe('why a remote desktop session ended', () => {
  it('says the user disconnected', () => {
    expect(sessionEnd('user initiated disconnect', { byUser: true })).toBe('You disconnected.');
    expect(sessionEnd('server initiated disconnect', { byUser: true })).toBe('You disconnected.');
  });

  it('says the VM ended it, or gives the reason the VM sent', () => {
    expect(sessionEnd('server initiated disconnect')).toBe('The VM ended the session.');
    expect(sessionEnd('user initiated disconnect')).toBe('The session was closed.');
    expect(sessionEnd('[Protocol independent connection broker error] The target endpoint could not be found')).toBe(
      'The target endpoint could not be found.'
    );
    expect(sessionEnd('')).toBe('The remote desktop session ended.');
  });

  it('says an error ended it', () => {
    expect(sessionEnd(undefined, { error: new Error('websocket closed') })).toBe('The connection was lost: websocket closed');
  });
});

// What IronRDP's run() resolves with when Windows ends a session: the
// ErrorInfo's description (ironrdp-pdu, server_error_info.rs) after its
// category.
const errorInfo = (text: string) => `[Protocol independent error] ${text}`;

describe('each way a remote desktop session ends', () => {
  it('signed out, or disconnected from inside the VM', () => {
    expect(sessionEnd(errorInfo('The disconnection was initiated by the user logging off his or her session on the server'))).toBe(
      'You signed out of the VM.'
    );
    expect(
      sessionEnd(errorInfo("The disconnection was initiated by an administrative tool on the server running in the user's session"))
    ).toBe('The session was disconnected from inside the VM. Its programs keep running: reconnect to go back to them.');
  });

  it('taken over by another session', () => {
    expect(sessionEnd(errorInfo('Another user connected to the server, forcing the disconnection of the current connection'))).toBe(
      "Another connection took over this session: someone signed in to the VM from another remote desktop, or on the VM's own screen."
    );
  });

  it("ended by the VM's administrator, its time limits, or its shutdown", () => {
    expect(sessionEnd(errorInfo('The disconnection was initiated by an administrative tool on the server in another session'))).toBe(
      'An administrator of the VM disconnected the session.'
    );
    expect(
      sessionEnd(errorInfo('The disconnection was due to a forced logoff initiated by an administrative tool on the server in another session'))
    ).toBe('An administrator of the VM signed the session out.');
    expect(sessionEnd(errorInfo('The idle session limit timer on the server has elapsed'))).toBe(
      "The session was idle for longer than the VM's limit."
    );
    expect(sessionEnd(errorInfo('The active session limit timer on the server has elapsed'))).toBe(
      "The session reached the VM's time limit."
    );
    expect(sessionEnd(errorInfo('The remote server is busy shutting down'))).toBe('The VM is shutting down.');
    expect(sessionEnd(errorInfo('The remote server is busy rebooting'))).toBe('The VM is restarting.');
  });

  it('credentials or rights refused', () => {
    expect(sessionEnd(errorInfo('The user cannot connect to the server due to insufficient access privileges'))).toBe(
      'This account may not sign in remotely. In the VM, add it to the Remote Desktop Users group.'
    );
    expect(sessionEnd(errorInfo('The server denied the connection'))).toBe('The VM refused the connection.');
  });

  it('a server error, licensing or protocol error, with what the VM said', () => {
    expect(sessionEnd(errorInfo('The DWM process running in the remote session terminated unexpectedly'))).toBe(
      "The VM's remote desktop failed: the DWM process running in the remote session terminated unexpectedly."
    );
    expect(sessionEnd(errorInfo('The server ran out of available memory resources'))).toBe(
      "The VM's remote desktop failed: the server ran out of available memory resources."
    );
    expect(
      sessionEnd('[Protocol independent licensing error] The remote computer is not licensed to accept remote connections')
    ).toBe('The VM refused the session for licensing: the remote computer is not licensed to accept remote connections.');
    expect(sessionEnd('[RDP specific code]: Unknown pduType2 field in a received Share Data Header')).toBe(
      'The VM ended the session after a protocol error: unknown pduType2 field in a received Share Data Header.'
    );
  });

  it('the network, from how the guest bridge closed the connection', () => {
    const lost = new Error('read frame: websocket closed');
    expect(sessionEnd(undefined, { error: lost, close: { code: 1001, reason: 'the guest bridge is stopping' } })).toBe(
      'The guest bridge serving the session stopped (a restart or an update). Reconnect to continue.'
    );
    expect(sessionEnd(undefined, { error: lost, close: { code: 1011, reason: 'the connection to the VM failed' } })).toBe(
      'The connection between the guest bridge and the VM failed.'
    );
    expect(sessionEnd(undefined, { error: lost, close: { code: 1000 } })).toBe('The VM closed the connection.');
    expect(sessionEnd(undefined, { error: lost, close: { code: 1006 } })).toBe(
      'The connection was lost: read frame: websocket closed'
    );
    // Pressing Disconnect says so whatever the socket did.
    expect(sessionEnd(undefined, { byUser: true, error: lost, close: { code: 1006 } })).toBe('You disconnected.');
  });
});

describe('the guest bridge at its limit of sessions', () => {
  it('says so, and what to do', () => {
    expect(connectError(ironError(4, { errorCode: 1, httpStatusCode: 429 }))).toBe(
      'The guest bridge is serving as many remote desktop sessions as it can. Close another one, or try again later.'
    );
  });
});
