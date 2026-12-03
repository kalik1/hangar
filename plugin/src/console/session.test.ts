import { describe, expect, it } from 'vitest';
import {
  initialSession,
  SessionEvent,
  SessionOptions,
  sessionReducer,
  SessionState,
} from './session';

const VNC: SessionOptions = { canPreserve: true, maxFailures: 3, settleMs: 10000 };
const SERIAL: SessionOptions = { canPreserve: false, maxFailures: 3, settleMs: 10000 };

function run(
  events: SessionEvent[],
  opts = VNC,
  from: SessionState = initialSession()
): SessionState {
  return events.reduce((s, e) => sessionReducer(s, e, opts), from);
}

const up = (uid = 'u1', now = 0): SessionEvent => ({ type: 'vmi', available: true, uid, now });
const down = (now = 0): SessionEvent => ({ type: 'vmi', available: false, now });

describe('session: starting up', () => {
  it('stays idle while the VM is not running', () => {
    const s = run([down()]);
    expect(s.phase).toBe('idle');
    expect(s.epoch).toBe(0);
  });

  it('connects, taking over, once the VM runs', () => {
    const s = run([up()]);
    expect(s).toMatchObject({
      phase: 'connecting',
      epoch: 1,
      takeover: true,
      available: true,
      vmiUid: 'u1',
    });
  });

  it('is connected when the console answers, and later reconnects politely', () => {
    const s = run([up(), { type: 'opened', epoch: 1 }]);
    expect(s).toMatchObject({
      phase: 'connected',
      takeover: false,
      wasConnected: true,
      failures: 0,
    });
  });

  it('ignores status updates of the same instance', () => {
    const a = run([up('u1'), { type: 'opened', epoch: 1 }]);
    expect(sessionReducer(a, up('u1', 50), VNC)).toBe(a);
  });

  it('ignores events of an old socket', () => {
    const s = run([up(), { type: 'opened', epoch: 1 }, up('u2', 5)]);
    expect(s.epoch).toBe(2);
    const after = run(
      [
        { type: 'closed', epoch: 1, opened: true, now: 6 },
        { type: 'opened', epoch: 1 },
      ],
      VNC,
      s
    );
    expect(after).toBe(s);
  });
});

describe('session: VM restarts and stops', () => {
  it('connects again to a new instance of the VM', () => {
    const s = run([up('u1'), { type: 'opened', epoch: 1 }, up('u2', 100)]);
    expect(s).toMatchObject({
      phase: 'connecting',
      epoch: 2,
      vmiUid: 'u2',
      takeover: false,
      availableAt: 100,
    });
  });

  it('goes idle when the VM stops, and connects when it runs again', () => {
    let s = run([
      up('u1'),
      { type: 'opened', epoch: 1 },
      { type: 'closed', epoch: 1, opened: true, now: 1 },
    ]);
    s = run([down(2)], VNC, s);
    expect(s.phase).toBe('idle');
    s = run([up('u2', 3)], VNC, s);
    expect(s).toMatchObject({ phase: 'connecting', vmiUid: 'u2', failures: 0 });
  });

  it('goes idle when the socket closes after the VM stopped', () => {
    const s = run([
      up(),
      { type: 'opened', epoch: 1 },
      down(1),
      { type: 'closed', epoch: 1, opened: true, now: 2 },
    ]);
    expect(s.phase).toBe('idle');
  });
});

describe('session: drops and failures (VNC)', () => {
  it('settles from when the instance started, not from when the page saw it', () => {
    // Running for long before the page opened: a refused polite reconnect is checked at once.
    const s = run([
      { type: 'vmi', available: true, uid: 'u1', since: 0, now: 100000 },
      { type: 'opened', epoch: 1 },
      { type: 'closed', epoch: 1, opened: true, now: 100500 },
      { type: 'closed', epoch: 2, opened: false, now: 100600 },
    ]);
    expect(s.phase).toBe('checking');
  });

  it('never settles from a start time in the future (clock skew)', () => {
    const s = run([{ type: 'vmi', available: true, uid: 'u1', since: 999999, now: 5 }]);
    expect(s.availableAt).toBe(5);
  });

  it('reconnects at once, politely, when a connection drops', () => {
    const s = run([
      up(),
      { type: 'opened', epoch: 1 },
      { type: 'closed', epoch: 1, opened: true, now: 60000 },
    ]);
    expect(s).toMatchObject({ phase: 'connecting', epoch: 2, takeover: false });
  });

  it('checks for another session when a polite reconnect is refused', () => {
    const s = run([
      up('u1', 0),
      { type: 'opened', epoch: 1 },
      { type: 'closed', epoch: 1, opened: true, now: 60000 },
      { type: 'closed', epoch: 2, opened: false, now: 60100 },
    ]);
    expect(s.phase).toBe('checking');
    expect(run([{ type: 'checked', result: 'in-use' }], VNC, s)).toMatchObject({
      phase: 'stopped',
      reason: 'in-use',
    });
    expect(run([{ type: 'checked', result: 'unreachable' }], VNC, s)).toMatchObject({
      phase: 'retrying',
    });
    expect(run([{ type: 'checked', result: 'not-running' }], VNC, s)).toMatchObject({
      phase: 'retrying',
    });
  });

  it('retries, without checking, while the VM has just started', () => {
    const s = run([
      up('u1', 0),
      { type: 'opened', epoch: 1 },
      up('u2', 1000),
      { type: 'closed', epoch: 2, opened: false, now: 2000 },
    ]);
    expect(s).toMatchObject({ phase: 'retrying', failures: 1 });
    expect(run([{ type: 'retry' }], VNC, s)).toMatchObject({ phase: 'connecting', epoch: 3 });
  });

  it('retries a first connection that fails, and gives up after the maximum', () => {
    let s = run([up('u1', 0), { type: 'closed', epoch: 1, opened: false, now: 50000 }]);
    expect(s).toMatchObject({ phase: 'retrying', failures: 1, takeover: true });
    s = run([{ type: 'retry' }, { type: 'closed', epoch: 2, opened: false, now: 51000 }], VNC, s);
    expect(s).toMatchObject({ phase: 'retrying', failures: 2 });
    s = run([{ type: 'retry' }, { type: 'closed', epoch: 3, opened: false, now: 52000 }], VNC, s);
    expect(s).toMatchObject({ phase: 'stopped', reason: 'unreachable', failures: 3 });
  });

  it('stops on a protocol failure, with its message', () => {
    const s = run([up(), { type: 'failed', epoch: 1, message: 'Security negotiation failed' }]);
    expect(s).toMatchObject({
      phase: 'stopped',
      reason: 'failed',
      message: 'Security negotiation failed',
    });
  });

  it('takes the console over when the user reconnects', () => {
    const stopped = run([
      up('u1', 0),
      { type: 'opened', epoch: 1 },
      { type: 'closed', epoch: 1, opened: true, now: 60000 },
      { type: 'closed', epoch: 2, opened: false, now: 60100 },
      { type: 'checked', result: 'in-use' },
    ]);
    const s = run([{ type: 'reconnect' }], VNC, stopped);
    expect(s).toMatchObject({
      phase: 'connecting',
      epoch: 3,
      takeover: true,
      failures: 0,
      reason: undefined,
    });
  });

  it('does nothing on reconnect while the VM is not running', () => {
    const s = run([down()]);
    expect(sessionReducer(s, { type: 'reconnect' }, VNC)).toBe(s);
  });

  it('ignores the retry timer outside of retrying', () => {
    const s = run([up(), { type: 'opened', epoch: 1 }]);
    expect(sessionReducer(s, { type: 'retry' }, VNC)).toBe(s);
  });
});

describe('session: console held elsewhere', () => {
  const inUse = () =>
    run([
      up('u1', 0),
      { type: 'opened', epoch: 1 },
      { type: 'closed', epoch: 1, opened: true, now: 60000 },
      { type: 'closed', epoch: 2, opened: false, now: 60100 },
      { type: 'checked', result: 'in-use' },
    ]);

  it('tries again quietly and politely, staying "in use" while refused', () => {
    let s = run([{ type: 'poll' }], VNC, inUse());
    expect(s).toMatchObject({
      phase: 'connecting',
      epoch: 3,
      takeover: false,
      quiet: true,
      reason: 'in-use',
    });
    s = run([{ type: 'closed', epoch: 3, opened: false, now: 70000 }], VNC, s);
    expect(s).toMatchObject({ phase: 'stopped', reason: 'in-use', quiet: false });
  });

  it('comes back when the console is free again', () => {
    const s = run([{ type: 'poll' }, { type: 'opened', epoch: 3 }], VNC, inUse());
    expect(s).toMatchObject({ phase: 'connected', quiet: false, reason: undefined });
  });

  it('does not poll in other states, nor for the serial console', () => {
    const connected = run([up(), { type: 'opened', epoch: 1 }]);
    expect(sessionReducer(connected, { type: 'poll' }, VNC)).toBe(connected);
    const held = inUse();
    expect(sessionReducer(held, { type: 'poll' }, SERIAL)).toBe(held);
  });
});

describe('session: serial console', () => {
  it('stops when the session closes: there is no polite reconnect', () => {
    const s = run(
      [up(), { type: 'opened', epoch: 1 }, { type: 'closed', epoch: 1, opened: true, now: 60000 }],
      SERIAL
    );
    expect(s).toMatchObject({ phase: 'stopped', reason: 'closed' });
  });

  it('retries failed handshakes instead of checking', () => {
    const s = run([up('u1', 0), { type: 'closed', epoch: 1, opened: false, now: 60000 }], SERIAL);
    expect(s).toMatchObject({ phase: 'retrying', failures: 1 });
  });

  it('connects again to a new instance', () => {
    const s = run(
      [
        up('u1'),
        { type: 'opened', epoch: 1 },
        { type: 'closed', epoch: 1, opened: true, now: 5 },
        down(6),
        up('u2', 7),
      ],
      SERIAL
    );
    expect(s).toMatchObject({ phase: 'connecting', vmiUid: 'u2' });
  });
});

describe('session: connections the user starts (RDP)', () => {
  const RDP: SessionOptions = { canPreserve: false, manualConnect: true };
  const rdp = (events: SessionEvent[], from?: SessionState) => run(events, RDP, from);
  const signedIn = () => rdp([up(), { type: 'connect' }, { type: 'opened', epoch: 1 }]);

  it('waits for the user to sign in once the VM runs, and connects when asked', () => {
    expect(rdp([down()]).phase).toBe('idle');
    const ready = rdp([up()]);
    expect(ready).toMatchObject({ phase: 'ready', epoch: 0, available: true });
    expect(rdp([{ type: 'connect' }], ready)).toMatchObject({ phase: 'connecting', epoch: 1 });
    expect(signedIn()).toMatchObject({ phase: 'connected', wasConnected: true });
  });

  it('allows one connection at a time', () => {
    const connecting = rdp([up(), { type: 'connect' }]);
    expect(rdp([{ type: 'connect' }], connecting)).toBe(connecting);
    expect(rdp([{ type: 'reconnect' }], connecting)).toBe(connecting);
    const connected = signedIn();
    expect(rdp([{ type: 'connect' }], connected)).toBe(connected);
    expect(rdp([{ type: 'reconnect' }], connected)).toBe(connected);
    // Not before the VM runs either.
    const idle = rdp([down()]);
    expect(rdp([{ type: 'connect' }], idle)).toBe(idle);
  });

  it('stops with the reason when the session ends, and never reconnects by itself', () => {
    const ended = rdp([{ type: 'closed', epoch: 1, opened: true, now: 5000, message: 'You signed out.' }], signedIn());
    expect(ended).toMatchObject({ phase: 'stopped', reason: 'closed', message: 'You signed out.', epoch: 1 });
    // Nothing the console's timers send brings it back.
    for (const e of [{ type: 'retry' }, { type: 'poll' }, { type: 'checked', result: 'unreachable' }] as SessionEvent[]) {
      expect(rdp([e], ended)).toBe(ended);
    }
    // The same instance seen again changes nothing.
    expect(rdp([up('u1', 9000)], ended)).toBe(ended);
  });

  it('stops with the reason when the connection fails, without trying again', () => {
    const failed = rdp([up(), { type: 'connect' }, { type: 'failed', epoch: 1, message: 'The user name or password is wrong.' }]);
    expect(failed).toMatchObject({ phase: 'stopped', reason: 'failed', message: 'The user name or password is wrong.' });
    const dropped = rdp([up(), { type: 'connect' }, { type: 'closed', epoch: 1, opened: false, now: 10 }]);
    expect(dropped).toMatchObject({ phase: 'stopped', reason: 'failed', failures: 0 });
  });

  it('Reconnect leads back to the sign-in, never straight to a connection', () => {
    const ended = rdp([{ type: 'closed', epoch: 1, opened: true, now: 5000, message: 'bye' }], signedIn());
    const again = rdp([{ type: 'reconnect' }], ended);
    expect(again).toMatchObject({ phase: 'ready', epoch: 1, reason: undefined, message: undefined });
    expect(rdp([{ type: 'connect' }], again)).toMatchObject({ phase: 'connecting', epoch: 2 });
    // Connect from the ended overlay works too.
    expect(rdp([{ type: 'connect' }], ended)).toMatchObject({ phase: 'connecting', epoch: 2 });
  });

  it('a VM that restarts or stops ends the session and waits for the user again', () => {
    expect(rdp([up('u2', 100)], signedIn())).toMatchObject({ phase: 'ready', vmiUid: 'u2', epoch: 1 });
    expect(rdp([down(100)], signedIn())).toMatchObject({ phase: 'idle', available: false });
    expect(rdp([down(100), up('u2', 200)], signedIn())).toMatchObject({ phase: 'ready', vmiUid: 'u2' });
  });

  it('ignores the end of an older connection', () => {
    const second = rdp(
      [{ type: 'closed', epoch: 1, opened: true, now: 1 }, { type: 'connect' }, { type: 'opened', epoch: 2 }],
      signedIn()
    );
    expect(rdp([{ type: 'closed', epoch: 1, opened: true, now: 2 }], second)).toBe(second);
    expect(rdp([{ type: 'failed', epoch: 1, message: 'late' }], second)).toBe(second);
  });
});

describe('session: connect only counts for kinds the user connects', () => {
  it('a VNC or serial console ignores it', () => {
    const vnc = run([up(), { type: 'opened', epoch: 1 }]);
    expect(sessionReducer(vnc, { type: 'connect' }, VNC)).toBe(vnc);
    const serial = run([up(), { type: 'opened', epoch: 1 }, { type: 'closed', epoch: 1, opened: true, now: 1 }], SERIAL);
    expect(sessionReducer(serial, { type: 'connect' }, SERIAL)).toBe(serial);
  });
});

describe('session: remote desktop cool-down and stalls', () => {
  const RDP: SessionOptions = { canPreserve: false, manualConnect: true, coolDownMs: 3000, stallMs: 20000 };
  const rdp = (events: SessionEvent[], from?: SessionState) => run(events, RDP, from);
  const connecting = () => rdp([up(), { type: 'connect' }]);
  const signedIn = () => rdp([{ type: 'opened', epoch: 1 }], connecting());

  it('waits 3 s after a session ends before Connect counts again', () => {
    const ended = rdp([{ type: 'closed', epoch: 1, opened: true, now: 5000, message: 'You disconnected.' }], signedIn());
    expect(ended).toMatchObject({ phase: 'stopped', reason: 'closed', coolUntil: 8000 });
    // Connect from the overlay, or from the sign-in after Reconnect: nothing yet.
    expect(rdp([{ type: 'connect' }], ended)).toBe(ended);
    const signIn = rdp([{ type: 'reconnect' }], ended);
    expect(signIn).toMatchObject({ phase: 'ready', coolUntil: 8000 });
    expect(rdp([{ type: 'connect' }], signIn)).toBe(signIn);
    // The timer of that cool-down ends it; a stale one does not.
    expect(rdp([{ type: 'cooled', until: 7000 }], signIn)).toBe(signIn);
    const cooled = rdp([{ type: 'cooled', until: 8000 }], signIn);
    expect(cooled.coolUntil).toBeUndefined();
    expect(rdp([{ type: 'connect' }], cooled)).toMatchObject({ phase: 'connecting', epoch: 2 });
  });

  it('cools down after a connection that failed too', () => {
    const failed = rdp([{ type: 'failed', epoch: 1, message: 'The VM refused the user name or password.', now: 100 }], connecting());
    expect(failed).toMatchObject({ phase: 'stopped', reason: 'failed', coolUntil: 3100 });
    const dropped = rdp([{ type: 'closed', epoch: 1, opened: false, now: 200 }], connecting());
    expect(dropped).toMatchObject({ phase: 'stopped', reason: 'failed', coolUntil: 3200 });
  });

  it('cools down when a session of this VM ended a moment ago elsewhere (a reload, another tab)', () => {
    const ready = rdp([up()]);
    const cooling = rdp([{ type: 'cool', until: 4000 }], ready);
    expect(cooling).toMatchObject({ phase: 'ready', coolUntil: 4000 });
    expect(rdp([{ type: 'connect' }], cooling)).toBe(cooling);
    // A later end wins; an earlier one changes nothing.
    expect(rdp([{ type: 'cool', until: 3000 }], cooling)).toBe(cooling);
    expect(rdp([{ type: 'cool', until: 5000 }], cooling).coolUntil).toBe(5000);
    // Not while a connection is open: it is this page's own.
    const open = signedIn();
    expect(rdp([{ type: 'cool', until: 9000 }], open)).toBe(open);
  });

  it('closes a connection that makes no progress, with the reason, and cools down', () => {
    const stalled = rdp([{ type: 'stalled', epoch: 1, now: 21000 }], connecting());
    expect(stalled).toMatchObject({ phase: 'stopped', reason: 'stalled', epoch: 1, coolUntil: 24000 });
    // What the closed connection reports afterwards changes nothing.
    expect(rdp([{ type: 'failed', epoch: 1, message: 'websocket closed', now: 21001 }], stalled)).toBe(stalled);
    expect(rdp([{ type: 'closed', epoch: 1, opened: false, now: 21001 }], stalled)).toBe(stalled);
    // Only the current connection, and only while it connects.
    const second = rdp([{ type: 'cooled', until: 24000 }, { type: 'reconnect' }, { type: 'connect' }], stalled);
    expect(second).toMatchObject({ phase: 'connecting', epoch: 2 });
    expect(rdp([{ type: 'stalled', epoch: 1, now: 30000 }], second)).toBe(second);
    const open = signedIn();
    expect(rdp([{ type: 'stalled', epoch: 1, now: 30000 }], open)).toBe(open);
  });

  it('kinds without these options behave as before', () => {
    const plain: SessionOptions = { canPreserve: false, manualConnect: true };
    const ended = run([up(), { type: 'connect' }, { type: 'opened', epoch: 1 }, { type: 'closed', epoch: 1, opened: true, now: 5 }], plain);
    expect(ended.coolUntil).toBeUndefined();
    expect(sessionReducer(ended, { type: 'connect' }, plain)).toMatchObject({ phase: 'connecting', epoch: 2 });
    const vnc = run([up(), { type: 'stalled', epoch: 1, now: 30000 }, { type: 'cool', until: 99 }]);
    expect(vnc).toMatchObject({ phase: 'connecting', epoch: 1 });
    expect(vnc.coolUntil).toBeUndefined();
  });
});
