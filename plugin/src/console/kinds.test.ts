import { describe, expect, it } from 'vitest';
import type { Obj } from '../model/types';
import { CONSOLE_KINDS, consoleKind, consoleKindOfTab, kindAvailability } from './kinds';
import { initialSession, SessionEvent, sessionReducer } from './session';
import { screenView } from './view';

describe('console kinds', () => {
  it('lists Graphical, Serial, then Remote desktop (RDP)', () => {
    expect(CONSOLE_KINDS.map(k => [k.id, k.label])).toEqual([
      ['vnc', 'Graphical'],
      ['serial', 'Serial'],
      ['rdp', 'Remote desktop (RDP)'],
    ]);
  });

  it('the remote desktop needs rdp of the guest bridge, which the VM operator role grants', () => {
    expect(consoleKind('rdp').access).toEqual({
      group: 'subresources.hangar.magesgate.com',
      resource: 'virtualmachineinstances',
      subresource: 'rdp',
    });
    expect(consoleKind('rdp').openLabel).toBe('Open remote desktop');
  });

  it('reads the kind of a console window route, Graphical when absent or unknown', () => {
    expect(consoleKind('serial').id).toBe('serial');
    expect(consoleKind('vnc').id).toBe('vnc');
    expect(consoleKind('rdp').id).toBe('rdp');
    expect(consoleKind(undefined).id).toBe('vnc');
    expect(consoleKind('telnet').id).toBe('vnc');
  });

  it('maps the Console tab paths of a VM page to kinds', () => {
    expect(consoleKindOfTab('console')?.id).toBe('vnc');
    expect(consoleKindOfTab('serial')?.id).toBe('serial');
    expect(consoleKindOfTab('rdp')?.id).toBe('rdp');
    expect(consoleKindOfTab('guest')).toBeUndefined();
    expect(consoleKindOfTab(undefined)).toBeUndefined();
  });
});

describe('console kinds: sessions', () => {
  const dropped = (id: string) => {
    const opts = consoleKind(id).session;
    const events: SessionEvent[] = [
      { type: 'vmi', available: true, uid: 'u1', now: 0 },
      { type: 'opened', epoch: 1 },
      { type: 'closed', epoch: 1, opened: true, now: 60000 },
    ];
    return events.reduce((s, e) => sessionReducer(s, e, opts), initialSession());
  };

  it('a dropped graphical session reconnects on its own, without taking the console over', () => {
    expect(dropped('vnc')).toMatchObject({ phase: 'connecting', takeover: false });
  });

  it('a remote desktop waits for the sign-in, allows one connection, and shows why it ended without reconnecting', () => {
    const opts = consoleKind('rdp').session;
    const on = { loaded: true, missing: false, available: true, power: { kind: 'on', label: 'Powered on', tone: 'on', printable: '' } } as const;
    const step = (s: ReturnType<typeof initialSession>, e: SessionEvent) => sessionReducer(s, e, opts);
    let s = step(initialSession(), { type: 'vmi', available: true, uid: 'u1', now: 0 });
    expect(s.phase).toBe('ready');
    s = step(s, { type: 'connect' });
    s = step(s, { type: 'opened', epoch: 1 });
    expect(step(s, { type: 'connect' })).toBe(s);
    s = step(s, { type: 'closed', epoch: 1, opened: true, now: 60000, message: 'Another user signed in to this VM.' });
    expect(s).toMatchObject({ phase: 'stopped', reason: 'closed', epoch: 1 });
    expect(screenView(on, s, 'rdp').message).toMatchObject({
      title: 'Session ended',
      detail: 'Another user signed in to this VM.',
      action: 'reconnect',
    });
    expect(step(s, { type: 'retry' })).toBe(s);
    expect(step(s, { type: 'reconnect' }).phase).toBe('ready');
  });

  it('a remote desktop waits 3 s after a session before Connect counts, and closes a connection stalled for 20 s', () => {
    const opts = consoleKind('rdp').session;
    expect(opts).toMatchObject({ coolDownMs: 3000, stallMs: 20000 });
    const step = (s: ReturnType<typeof initialSession>, e: SessionEvent) => sessionReducer(s, e, opts);
    let s = step(initialSession(), { type: 'vmi', available: true, uid: 'u1', now: 0 });
    s = step(step(s, { type: 'connect' }), { type: 'opened', epoch: 1 });
    s = step(s, { type: 'closed', epoch: 1, opened: true, now: 60000 });
    expect(s.coolUntil).toBe(63000);
    s = step(step(s, { type: 'cooled', until: 63000 }), { type: 'connect' });
    expect(step(s, { type: 'stalled', epoch: 2, now: 83000 })).toMatchObject({ phase: 'stopped', reason: 'stalled' });
  });

  it('a dropped serial session waits for the user, who may be on it elsewhere', () => {
    const s = dropped('serial');
    expect(s).toMatchObject({ phase: 'stopped', reason: 'closed' });
    const on = { loaded: true, missing: false, available: true, power: { kind: 'on', label: 'Powered on', tone: 'on', printable: '' } } as const;
    expect(screenView(on, s, 'serial').message?.detail).toBe(
      'The session ended. The serial console may be open in another tab, window or terminal.'
    );
    expect(screenView(on, { ...s }, 'vnc').message?.detail).toBe('The session ended.');
  });
});

describe('console kinds: availability', () => {
  const vm = (devices: Record<string, unknown> = {}): Obj =>
    ({ metadata: { name: 'web-01', namespace: 'demo' }, spec: { template: { spec: { domain: { devices } } } } }) as Obj;

  it('a VM without a graphics card has no graphical console, and points to the serial one', () => {
    expect(kindAvailability(consoleKind('vnc'), vm({ autoattachGraphicsDevice: false }))).toEqual({
      state: 'unavailable',
      icon: 'mdi:monitor-off',
      title: 'web-01 runs headless',
      detail: 'It has no graphics card, so there is no screen to show. Use the serial console, or add a graphics card in Configure → Devices.',
      action: { label: 'Open the serial console', kind: 'serial' },
    });
    expect(kindAvailability(consoleKind('serial'), vm({ autoattachGraphicsDevice: false }))).toEqual({ state: 'available' });
  });

  it('the graphical and serial consoles are available on a VM with a graphics card', () => {
    for (const k of CONSOLE_KINDS.filter(k => k.id !== 'rdp')) {
      expect(kindAvailability(k, vm())).toEqual({ state: 'available' });
      expect(kindAvailability(k, vm({ autoattachGraphicsDevice: true }))).toEqual({ state: 'available' });
    }
  });

  it('the remote desktop follows the VM’s RDP settings, then its check (rdp/availability.ts)', () => {
    const rdp = consoleKind('rdp');
    const win = { ...vm(), metadata: { name: 'win-01', namespace: 'demo', annotations: { 'hangar.magesgate.com/os': 'windows' } } } as Obj;
    expect(kindAvailability(rdp, vm())).toMatchObject({ state: 'unavailable', title: 'Remote desktop is off for web-01' });
    expect(rdp.check?.key(vm(), null)).toBeNull();
    expect(kindAvailability(rdp, win)).toMatchObject({ state: 'checking' });
    expect(rdp.check?.key(win, null)).toBe('demo/win-01//3389');
    const ok = { kind: 'answer', probe: { available: true, reason: 'ok', address: '10.0.0.5', port: 3389, protocols: ['hybrid_ex'], nla: true, checkedAt: '' } };
    expect(kindAvailability(rdp, win, { check: ok })).toMatchObject({ state: 'available' });
    expect(rdp.offered?.(win, null)).toBe(true);
    expect(rdp.offered?.(vm(), null)).toBe(false);
  });
});
