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
      'Nothing answers on the RDP port of the VM. Turn on Remote Desktop in the guest, and allow it through its firewall.'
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
    expect(
      sessionEnd('[Protocol independent error] Another user connected to the server, forcing the disconnection of the current connection')
    ).toBe('Another user connected to the server, forcing the disconnection of the current connection.');
    expect(sessionEnd('')).toBe('The remote desktop session ended.');
  });

  it('says an error ended it', () => {
    expect(sessionEnd(undefined, { error: new Error('websocket closed') })).toBe('The connection was lost: websocket closed');
  });
});
