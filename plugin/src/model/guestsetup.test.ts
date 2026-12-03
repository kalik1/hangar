import { GuestSetup, setupChanges, setupFailure, setupProblem, setupStateText } from './guestsetup';

/** The bridge's answer for a Windows as it is installed, and with both actions applied. */
const fresh: GuestSetup = {
  actions: [
    {
      name: 'remote-desktop',
      state: 'off',
      settings: [
        { name: 'connections', value: 'refused', apply: 'allowed' },
        { name: 'nla', value: 'off', apply: 'on' },
        { name: 'service', value: 'stopped', apply: 'running' },
        { name: 'firewall', value: 'partly', apply: 'on' },
      ],
    },
    { name: 'frame-rate', state: 'off', settings: [{ name: 'frame-interval', value: 'default', apply: '15' }] },
  ],
};
const [off, slow] = fresh.actions;

describe('what Hangar sets up in Windows', () => {
  it('says exactly what applying changes, in plain words', () => {
    expect(setupChanges(off, false)).toEqual([
      'Remote Desktop connections: refused → allowed',
      'Network Level Authentication (the sign-in comes before the desktop): not required → required',
      'The service Remote Desktop Services: stopped → running',
      'Windows’ own firewall rules for Remote Desktop: some off → on',
    ]);
    expect(setupChanges(slow, false)).toEqual(['The registry value DWMFRAMEINTERVAL: not set (30 frames per second) → 15 (60 frames per second)']);
  });

  it('says exactly what undoing puts back, and nothing else', () => {
    expect(
      setupChanges(
        {
          name: 'remote-desktop',
          state: 'on',
          settings: [
            { name: 'connections', value: 'allowed', undo: 'refused' },
            { name: 'nla', value: 'on' },
            { name: 'service', value: 'running', undo: 'disabled' },
            { name: 'firewall', value: 'on' },
          ],
        },
        true
      )
    ).toEqual(['Remote Desktop connections: allowed → refused', 'The service Remote Desktop Services: running → disabled, from the next start of Windows']);
    expect(setupChanges({ name: 'frame-rate', state: 'on', settings: [{ name: 'frame-interval', value: '15', undo: '33' }] }, true)).toEqual([
      'The registry value DWMFRAMEINTERVAL: 15 (60 frames per second) → 33',
    ]);
  });

  it('says the state of each action, and that Windows must restart first', () => {
    const state = (a: Partial<typeof off>) => setupStateText({ ...off, ...a });
    expect(state({ state: 'on' })).toBe('On');
    expect(state({ state: 'off' })).toBe('Off');
    expect(state({ state: 'partly' })).toBe('On, but not all of its settings are');
    expect(setupStateText({ ...slow, state: 'on', restartNeeded: true })).toBe('Set. It applies after Windows restarts.');
    expect(setupStateText({ ...slow, state: 'off', restartNeeded: true })).toBe('Undone. It applies after Windows restarts.');
    expect(state({ state: 'unavailable', reason: 'edition' })).toBe(
      'Not in this edition: Windows Home has no Remote Desktop server. Windows Pro, Enterprise, Education and Server have one.'
    );
    expect(state({ state: 'unavailable', reason: 'policy' })).toContain('A policy in Windows keeps Remote Desktop off');
  });

  it('says why a call failed and what to do, from its status and message', () => {
    expect(setupFailure(503, 'argument unsupported: QEMU guest agent is not connected')).toMatch(/guest agent is not connected.*virtio-win guest tools/i);
    expect(setupFailure(503, 'the guest agent is not responding (x)')).toMatch(/does not respond.*Restart-Service QEMU-GA/);
    expect(setupFailure(403, 'the guest agent’s configuration disables guest-exec (qemu-ga --allow-rpcs or --block-rpcs; …)')).toMatch(/does not let Hangar run/);
    expect(setupFailure(403, 'virtualmachineinstances.subresources.hangar.magesgate.com "vm" is forbidden: User "x" cannot update')).toMatch(/Your role does not allow/);
    expect(setupFailure(403, 'a policy in Windows keeps Remote Desktop off (…)')).toMatch(/^A policy in Windows keeps/);
    expect(setupFailure(504, 'the program did not end within 30s')).toMatch(/did not answer in time.*may still/i);
    expect(setupFailure(501, 'Windows Home has no Remote Desktop server: …')).toBe('Windows Home has no Remote Desktop server: …');
    expect(setupFailure(500, 'Windows answered: the service cannot be started')).toBe('Windows answered: the service cannot be started');
  });

  it('says why it cannot be used, without Kubernetes words', () => {
    const texts = [
      setupProblem({ kind: 'not-running' }),
      setupProblem({ kind: 'absent' }),
      setupProblem({ kind: 'forbidden' }),
      setupProblem({ kind: 'failed', message: 'The guest agent is not connected.' }),
    ];
    expect(texts[0]).toContain('not running');
    expect(texts[1]).toContain('guest bridge');
    expect(texts[2]).toContain('Your role');
    expect(texts[3]).toBe('The guest agent is not connected.');
    expect(texts.join(' ')).not.toMatch(/\bpods?\b|annotation|namespace|kubernetes|kubevirt/i);
    expect(setupProblem({ kind: 'ok', setup: fresh, canApply: true, canUndo: true })).toBeUndefined();
    expect(setupProblem({ kind: 'loading' })).toBeUndefined();
  });
});
