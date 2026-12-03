/*
 * Automatic resolution (spec #46): the guest's desktop follows the size of
 * the console through RDP's Display Control channel (MS-RDPEDISP).
 */

import type { Timers } from '../resize';
import type { DesktopSize } from './signIn';

/** A new size is asked for once the console's size has been stable this long (a window being dragged). */
export const SETTLE_MS = 1500;
/** Never two requests closer than this (the connection counts as one). */
export const MIN_GAP_MS = 4000;

/** A desktop size in device pixels with its scale factor (percent): what RDP is asked for. */
export interface DesktopTarget extends DesktopSize {
  scale: number;
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/**
 * RDP's desktop scale factor (percent) for the browser's devicePixelRatio:
 * Windows scales in 25 % steps, from 100 % to 500 %.
 */
export function scaleFactorFor(devicePixelRatio: number): number {
  if (!(devicePixelRatio > 0)) return 100;
  return clamp(Math.round(devicePixelRatio * 4) * 25, 100, 500);
}

/**
 * The desktop for a console area of this size (CSS pixels) on this
 * screen: the area in device pixels, whole, with an even width (RDP's
 * monitor layout wants one), 640–8192 × 480–8192, at the screen's scale
 * factor; null while the area has no size (a hidden console).
 */
export function desktopTargetFor(screen: DesktopSize | null, devicePixelRatio: number): DesktopTarget | null {
  if (!screen || !(screen.width > 0) || !(screen.height > 0)) return null;
  const ratio = devicePixelRatio > 0 ? devicePixelRatio : 1;
  const width = clamp(Math.round(screen.width * ratio), 640, 8192);
  return {
    width: width - (width % 2),
    height: clamp(Math.round(screen.height * ratio), 480, 8192),
    scale: scaleFactorFor(ratio),
  };
}

/**
 * The desktop a connection opens with, whether it follows the console
 * afterwards or not: the console's (desktopTargetFor), 1280 × 800 while the
 * console has no size.
 */
export function connectionDesktop(screen: DesktopSize | null, devicePixelRatio: number): DesktopTarget {
  return (
    desktopTargetFor(screen, devicePixelRatio) ?? { width: 1280, height: 800, scale: scaleFactorFor(devicePixelRatio) }
  );
}

const sameTarget = (a: DesktopTarget, b: DesktopTarget | null) =>
  !!b && a.width === b.width && a.height === b.height && a.scale === b.scale;

const browserTimers: Timers = {
  setTimeout: (f, ms) => window.setTimeout(f, ms),
  clearTimeout: id => window.clearTimeout(id),
  now: () => Date.now(),
};

export interface FollowerDeps {
  /** The desktop for the console now (desktopTargetFor); null while it has no size. */
  wanted: () => DesktopTarget | null;
  /** Asks the guest for this desktop (RDP Display Control). */
  send: (target: DesktopTarget) => void;
  timers?: Timers;
}

/**
 * Asks the guest for the console's desktop while automatic resolution is
 * on: SETTLE_MS after the console's size last changed, never sooner than
 * MIN_GAP_MS after the previous request or the connection, and only the
 * size of that moment. (In the lab, Windows 11's remote display driver
 * crashed after three requests within 12 s, two of them in the same
 * second: a fullscreen toggle.)
 */
export class DesktopFollower {
  private enabled = false;
  private timer = 0;
  /** The last desktop asked for (or the connection's), and when; null until the session opens. */
  private last: DesktopTarget | null = null;
  private lastAt = -Infinity;
  private disposed = false;
  private readonly t: Timers;

  constructor(private readonly deps: FollowerDeps) {
    this.t = deps.timers ?? browserTimers;
  }

  /** On or off (the autoResolution setting); off, the desktop keeps its size. */
  setEnabled(on: boolean) {
    if (on === this.enabled) return;
    this.enabled = on;
    if (on) this.changed();
    else this.stop();
  }

  /**
   * The session opened, asking for this desktop: it counts as a request.
   * The console may have changed while it connected: that follows.
   */
  opened(asked: DesktopTarget) {
    this.last = asked;
    this.lastAt = this.t.now();
    this.changed();
  }

  /** The console's size or the screen's scale changed. */
  changed() {
    if (this.enabled && this.last && !this.disposed) this.arm(SETTLE_MS);
  }

  /** The session ended: nothing more goes out. */
  dispose() {
    this.disposed = true;
    this.stop();
  }

  private arm(ms: number) {
    this.t.clearTimeout(this.timer);
    this.timer = this.t.setTimeout(() => this.due(), ms);
  }

  private stop() {
    this.t.clearTimeout(this.timer);
    this.timer = 0;
  }

  private due() {
    this.timer = 0;
    if (!this.enabled || !this.last || this.disposed) return;
    const wait = this.lastAt + MIN_GAP_MS - this.t.now();
    if (wait > 0) {
      this.arm(wait);
      return;
    }
    const want = this.deps.wanted();
    if (!want || sameTarget(want, this.last)) return;
    this.last = want;
    this.lastAt = this.t.now();
    this.deps.send(want);
  }
}
