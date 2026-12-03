import { describe, expect, it } from 'vitest';
import { RelativeMouse, relativeMouseSupport } from './relativeMouse';

// [MS-RDPBCGR] 2.2.7.1.6, the server's Input Capability Set.
const SCANCODES = 0x0001;
const FASTPATH_INPUT = 0x0008;
const UNICODE = 0x0010;
const MOUSE_RELATIVE = 0x0080;
const MOUSE_HWHEEL = 0x0100;
/** Windows 11 25H2's flags as the prototype's lab logged them; Windows 10 22H2 announces no MOUSE_RELATIVE. */
const WINDOWS_11_25H2 =
  SCANCODES | 0x0004 | UNICODE | 0x0020 | 0x0040 | MOUSE_RELATIVE | MOUSE_HWHEEL | 0x0200;
const WINDOWS_10_22H2 =
  SCANCODES | 0x0004 | FASTPATH_INPUT | UNICODE | 0x0020 | 0x0040 | MOUSE_HWHEEL;

describe('relative mouse gating on the server input flags', () => {
  it('is on when the setting asked for it and the guest announced relative mouse input', () => {
    expect(relativeMouseSupport(true, WINDOWS_11_25H2)).toBe('on');
    expect(relativeMouseSupport(true, MOUSE_RELATIVE)).toBe('on');
  });

  it('is not supported by a guest that did not announce it, or whose flags are unknown', () => {
    expect(relativeMouseSupport(true, WINDOWS_10_22H2)).toBe('unsupported');
    expect(relativeMouseSupport(true, 0)).toBe('unsupported');
    expect(relativeMouseSupport(true, null)).toBe('unsupported');
  });

  it('is off with the setting off, whatever the guest announced', () => {
    expect(relativeMouseSupport(false, WINDOWS_11_25H2)).toBe('off');
    expect(relativeMouseSupport(false, WINDOWS_10_22H2)).toBe('off');
    expect(relativeMouseSupport(false, null)).toBe('off');
  });
});

describe("a captured mouse's relative events", () => {
  it('sends whole units of movement and keeps the fractions for the next move', () => {
    const m = new RelativeMouse();
    expect(m.move(3, -2)).toEqual({ dx: 3, dy: -2 });
    expect(m.move(0.25, 0.25)).toBeNull();
    expect(m.move(0.5, -0.5)).toBeNull();
    // 0.25 + 0.5 + 0.5 = 1.25 across: 1 now, 0.25 waits; 0.25 - 0.5 = -0.25 down waits.
    expect(m.move(0.5, 0)).toEqual({ dx: 1, dy: 0 });
    // 0.25 - 1.5 = -1.25 across; -0.25 - 0.75 = -1 down.
    expect(m.move(-1.5, -0.75)).toEqual({ dx: -1, dy: -1 });
  });

  it('a button goes relative when pressed in relative mode, and its release follows its press', () => {
    const m = new RelativeMouse();
    // Left pressed while the VM hides its pointer (a game's camera): relative.
    expect(m.button(0, true, true)).toBe(true);
    // The game shows its pointer (a menu): the release still goes the way of the press,
    // or the VM would keep the button down.
    expect(m.button(0, false, false)).toBe(true);
    // Right pressed with the pointer shown: IronRDP sends it with the position; its release too,
    // even if the pointer is hidden by then (IronRDP keeps which buttons it pressed).
    expect(m.button(2, true, false)).toBe(false);
    expect(m.button(2, false, true)).toBe(false);
    // A release with no press seen: IronRDP's (it ignores one it did not press).
    expect(m.button(1, false, true)).toBe(false);
  });

  it('knows which buttons are down through relative events, to release them when the capture ends', () => {
    const m = new RelativeMouse();
    m.button(0, true, true);
    m.button(4, true, true);
    m.button(2, true, false);
    expect(m.held()).toEqual([0, 4]);
    m.button(4, false, false);
    expect(m.held()).toEqual([0]);
    m.reset();
    expect(m.held()).toEqual([]);
    expect(m.button(0, false, true)).toBe(false);
  });

  it('starts each capture without the last one’s fractions', () => {
    const m = new RelativeMouse();
    m.move(0.75, 0.75);
    m.reset();
    expect(m.move(0.5, 0.5)).toBeNull();
  });
});
