import { describe, expect, it } from 'vitest';
import { KeyPress, keyStrokes, releaseKeys } from './releaseKeys';

const down = (code: string, repeat = false): KeyPress => ({ type: 'keydown', code, repeat });
const up = (code: string): KeyPress => ({ type: 'keyup', code });

/** What reaches the VM for a run of key events: the held-back keys sent, then the events IronRDP gets. */
function run(events: KeyPress[]) {
  const keys = releaseKeys();
  const vm: string[] = [];
  let releases = 0;
  for (const e of events) {
    const d = keys.key(e);
    for (const s of d.send) vm.push(`${s.down ? 'down' : 'up'} ${s.code}`);
    if (!d.stop)
      vm.push(`${e.type === 'keydown' ? 'down' : 'up'} ${e.code}${e.repeat ? ' (repeat)' : ''}`);
    if (d.release) releases++;
  }
  return { vm, releases };
}

describe('the release combination, Right Ctrl + Right Alt', () => {
  it('releases the mouse, and the VM never gets either key', () => {
    expect(
      run([down('ControlRight'), down('AltRight'), up('AltRight'), up('ControlRight')])
    ).toEqual({ vm: [], releases: 1 });
  });

  it('says while the keys of a release are still down (their release comes once the mouse is free)', () => {
    const keys = releaseKeys();
    keys.key(down('ControlRight'));
    expect(keys.swallowing()).toBe(false);
    keys.key(down('AltRight'));
    expect(keys.swallowing()).toBe(true);
    keys.key(up('ControlRight'));
    expect(keys.swallowing()).toBe(true);
    keys.key(up('AltRight'));
    expect(keys.swallowing()).toBe(false);
  });

  it('AltGr, which Windows reports as Left Ctrl + Right Alt, does not release: the VM types with it', () => {
    // AltGr+Q: "@" on an Italian keyboard.
    expect(
      run([
        down('ControlLeft'),
        down('AltRight'),
        down('KeyQ'),
        up('KeyQ'),
        up('AltRight'),
        up('ControlLeft'),
      ])
    ).toEqual({
      vm: [
        'down ControlLeft',
        'down AltRight',
        'down KeyQ',
        'up KeyQ',
        'up AltRight',
        'up ControlLeft',
      ],
      releases: 0,
    });
  });

  it('works in either order, and the keys held down repeat into nothing', () => {
    expect(
      run([
        down('AltRight'),
        down('AltRight', true),
        down('ControlRight'),
        down('ControlRight', true),
        up('AltRight'),
        up('ControlRight'),
      ])
    ).toEqual({ vm: [], releases: 1 });
  });

  it('Right Ctrl alone, or with another key, still reaches the VM, in order', () => {
    expect(run([down('ControlRight'), up('ControlRight')]).vm).toEqual([
      'down ControlRight',
      'up ControlRight',
    ]);
    expect(run([down('ControlRight'), down('KeyC'), up('KeyC'), up('ControlRight')]).vm).toEqual([
      'down ControlRight',
      'down KeyC',
      'up KeyC',
      'up ControlRight',
    ]);
  });

  it('a key held back goes to the VM when something else does (a click, the wheel) or the wait runs out', () => {
    const keys = releaseKeys();
    expect(keys.key(down('ControlRight')).stop).toBe(true);
    expect(keys.holding()).toBe(true);
    expect(keys.flush()).toEqual([{ code: 'ControlRight', down: true }]);
    expect(keys.holding()).toBe(false);
    expect(keys.flush()).toEqual([]);
    expect(keys.key(up('ControlRight'))).toEqual({ stop: false, send: [], release: false });
  });

  it('Right Alt after a Right Ctrl the VM already got still releases: the VM gets Right Ctrl back up, never Right Alt', () => {
    const keys = releaseKeys();
    keys.key(down('ControlRight'));
    keys.flush();
    expect(keys.key(down('AltRight'))).toEqual({
      stop: true,
      send: [{ code: 'ControlRight', down: false }],
      release: true,
    });
    expect(keys.key(up('AltRight')).stop).toBe(true);
    expect(keys.key(up('ControlRight')).stop).toBe(true);
    expect(keys.key(down('ControlRight')).stop).toBe(true);
    expect(keys.holding()).toBe(true);
  });

  it('when the console loses the keyboard, what was held back is forgotten (the VM never had it)', () => {
    const keys = releaseKeys();
    keys.key(down('AltRight'));
    keys.reset();
    expect(keys.holding()).toBe(false);
    expect(keys.flush()).toEqual([]);
    expect(keys.key(up('AltRight'))).toEqual({ stop: false, send: [], release: false });
  });
});

describe('the keys held back, for the VM', () => {
  it("go as IronRDP's scan codes (extended keys 0xE0xx)", () => {
    // oracle: IronRDP web-client/iron-remote-desktop/src/lib/scancodes.ts: 0xE01D ControlRight, 0xE038 AltRight.
    expect(
      keyStrokes([
        { code: 'ControlRight', down: true },
        { code: 'AltRight', down: true },
        { code: 'ControlRight', down: false },
      ])
    ).toEqual([
      { scancode: 0xe01d, down: true },
      { scancode: 0xe038, down: true },
      { scancode: 0xe01d, down: false },
    ]);
  });
});
