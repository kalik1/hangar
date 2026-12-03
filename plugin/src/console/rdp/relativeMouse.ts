/*
 * Relative mouse for a captured mouse (spec #46, "Mouse capture"): the
 * mouse's movement goes to the VM as RDP relative pointer events (RDP
 * 10.12, Hangar's IronRDP patches relative-mouse and server-input-flags), so a 3D application
 * turns its camera without the pointer stopping at the desktop's edge.
 * Only a guest that announced relative mouse input in its input flags
 * gets them: Windows 10 ends the session on one. Elsewhere the capture
 * stays emulated (pointer.ts) and the console says relative mouse is not
 * supported by this guest. The console sends relative events only while
 * the VM hides its pointer (useMouseCapture.tsx; DESIGN.md says why).
 */

/** `INPUT_FLAG_MOUSE_RELATIVE` in the server's input flags ([MS-RDPBCGR] 2.2.7.1.6). */
export const INPUT_FLAG_MOUSE_RELATIVE = 0x0080;

/** What the capture's note adds on a guest without relative mouse. */
export const RELATIVE_UNSUPPORTED = 'Relative mouse is not supported by this guest.';
/** The relative mouse option's line in the settings menu then. */
export const RELATIVE_UNSUPPORTED_SETTING =
  'Not supported by this guest: a captured mouse moves the pointer instead. Windows 11 24H2 and later support it.';

/**
 * A session's relative mouse: `on` (the setting asked for it and the guest
 * takes it), `unsupported` (the guest did not announce it), `off` (the
 * setting was off when the session opened).
 */
export type RelativeMouseSupport = 'on' | 'unsupported' | 'off';

/**
 * Relative mouse for a session that opened with the relativeMouse setting
 * `setting`, on a guest whose input flags are `serverInputFlags` (null:
 * unknown, as good as not announced).
 */
export function relativeMouseSupport(
  setting: boolean,
  serverInputFlags: number | null
): RelativeMouseSupport {
  if (!setting) return 'off';
  return serverInputFlags !== null && (serverInputFlags & INPUT_FLAG_MOUSE_RELATIVE) !== 0
    ? 'on'
    : 'unsupported';
}

/**
 * The relative events of one capture: movement in whole units (relative
 * events carry integers; the fractions wait for the next move), and which
 * buttons went down through relative events. A button's release goes the
 * way its press went: IronRDP sends a release only for a button it
 * pressed, and the VM would otherwise keep the button down.
 */
export class RelativeMouse {
  private rest = { x: 0, y: 0 };
  private pressed = new Set<number>();

  /** The mouse moved by (dx, dy): the whole units to send now, null when none. */
  move(dx: number, dy: number): { dx: number; dy: number } | null {
    const x = this.rest.x + dx;
    const y = this.rest.y + dy;
    const whole = { dx: Math.trunc(x) || 0, dy: Math.trunc(y) || 0 };
    this.rest = { x: x - whole.dx, y: y - whole.dy };
    return whole.dx || whole.dy ? whole : null;
  }

  /**
   * Button `button` (as MouseEvent.button numbers it) went down or up while
   * relative events are (`relative`) or are not sent: whether this change
   * goes as a relative event (else IronRDP sends it with the position).
   */
  button(button: number, pressed: boolean, relative: boolean): boolean {
    if (!pressed) return this.pressed.delete(button);
    if (relative) this.pressed.add(button);
    return relative;
  }

  /** The buttons down through relative events, to release when the capture ends. */
  held(): number[] {
    return [...this.pressed].sort((a, b) => a - b);
  }

  /** A new capture. */
  reset() {
    this.rest = { x: 0, y: 0 };
    this.pressed.clear();
  }
}
