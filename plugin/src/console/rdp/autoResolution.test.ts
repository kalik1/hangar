import { describe, expect, it } from 'vitest';
import type { Timers } from '../resize';
import {
  connectionDesktop,
  DesktopFollower,
  DesktopTarget,
  desktopTargetFor,
  MIN_GAP_MS,
  scaleFactorFor,
  SETTLE_MS,
} from './autoResolution';

describe("the desktop's scale factor", () => {
  it("follows the browser's devicePixelRatio in 25 % steps", () => {
    expect(scaleFactorFor(1)).toBe(100);
    expect(scaleFactorFor(1.25)).toBe(125);
    expect(scaleFactorFor(1.5)).toBe(150);
    expect(scaleFactorFor(2)).toBe(200);
    expect(scaleFactorFor(3)).toBe(300);
    // Browser zoom gives ratios between the steps: the nearest step.
    expect(scaleFactorFor(1.1)).toBe(100);
    expect(scaleFactorFor(1.2)).toBe(125);
    expect(scaleFactorFor(1.75)).toBe(175);
    expect(scaleFactorFor(2.2)).toBe(225);
  });

  it('stays within 100 % and 500 %', () => {
    expect(scaleFactorFor(0.5)).toBe(100);
    expect(scaleFactorFor(0.9)).toBe(100);
    expect(scaleFactorFor(6)).toBe(500);
  });

  it('is 100 % without a usable ratio', () => {
    expect(scaleFactorFor(0)).toBe(100);
    expect(scaleFactorFor(NaN)).toBe(100);
    expect(scaleFactorFor(undefined as unknown as number)).toBe(100);
  });
});

describe('the desktop size the console asks for', () => {
  it("is the console's area in device pixels, at the screen's scale factor", () => {
    expect(desktopTargetFor({ width: 1280, height: 800 }, 1)).toEqual({ width: 1280, height: 800, scale: 100 });
    expect(desktopTargetFor({ width: 1600, height: 900 }, 2)).toEqual({ width: 3200, height: 1800, scale: 200 });
    expect(desktopTargetFor({ width: 1000, height: 700 }, 1.5)).toEqual({ width: 1500, height: 1050, scale: 150 });
  });

  it('has whole pixels and an even width (RDP\'s monitor layout wants one)', () => {
    expect(desktopTargetFor({ width: 1279.6, height: 801.2 }, 1)).toEqual({ width: 1280, height: 801, scale: 100 });
    expect(desktopTargetFor({ width: 1281, height: 720 }, 1)).toEqual({ width: 1280, height: 720, scale: 100 });
    // 1001 x 1.25 = 1251.25 device pixels.
    expect(desktopTargetFor({ width: 1001, height: 700 }, 1.25)).toEqual({ width: 1250, height: 875, scale: 125 });
  });

  it('stays within 640 x 480 and 8192 x 8192', () => {
    expect(desktopTargetFor({ width: 300, height: 200 }, 1)).toEqual({ width: 640, height: 480, scale: 100 });
    expect(desktopTargetFor({ width: 5000, height: 4500 }, 2)).toEqual({ width: 8192, height: 8192, scale: 200 });
    expect(desktopTargetFor({ width: 641, height: 479 }, 1)).toEqual({ width: 640, height: 480, scale: 100 });
  });

  it('is nothing while the console has no size (hidden)', () => {
    expect(desktopTargetFor(null, 1)).toBeNull();
    expect(desktopTargetFor({ width: 0, height: 0 }, 1)).toBeNull();
    expect(desktopTargetFor({ width: 800, height: 0 }, 2)).toBeNull();
  });
});

describe('the desktop size a connection opens with', () => {
  it("is the console's area in device pixels, at the screen's scale factor", () => {
    expect(connectionDesktop({ width: 1600, height: 900 }, 2)).toEqual({ width: 3200, height: 1800, scale: 200 });
    expect(connectionDesktop({ width: 300, height: 200 }, 1)).toEqual({ width: 640, height: 480, scale: 100 });
  });

  it('is 1280 x 800 while the console has no size, at the scale of the screen', () => {
    expect(connectionDesktop(null, 1)).toEqual({ width: 1280, height: 800, scale: 100 });
    expect(connectionDesktop({ width: 0, height: 0 }, 1.5)).toEqual({ width: 1280, height: 800, scale: 150 });
  });
});

/** A clock whose timers run when the test advances it. */
function clock(start = 1_000_000): Timers & { advance: (ms: number) => void; at: number } {
  let id = 0;
  const due = new Map<number, { at: number; f: () => void }>();
  const c = {
    at: start,
    now: () => c.at,
    setTimeout: (f: () => void, ms: number) => {
      due.set(++id, { at: c.at + ms, f });
      return id;
    },
    clearTimeout: (i: number) => void due.delete(i),
    advance: (ms: number) => {
      const end = c.at + ms;
      for (;;) {
        const next = [...due.entries()].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        due.delete(next[0]);
        c.at = next[1].at;
        next[1].f();
      }
      c.at = end;
    },
  };
  return c;
}

const size = (width: number, height: number, scale = 100): DesktopTarget => ({ width, height, scale });

/** A follower on a console whose area the test sets; what it asked the guest for, and when. */
function follower(o: { on?: boolean; opened?: DesktopTarget | null } = {}) {
  const t = clock();
  const sent: { at: number; size: DesktopTarget }[] = [];
  const area = { now: size(1280, 800) as DesktopTarget | null };
  const f = new DesktopFollower({ wanted: () => area.now, send: s => sent.push({ at: t.now(), size: s }), timers: t });
  f.setEnabled(o.on ?? true);
  const start = t.now();
  if (o.opened !== null) f.opened(o.opened ?? size(1280, 800));
  /** The console's area becomes this. */
  const resize = (s: DesktopTarget | null) => {
    area.now = s;
    f.changed();
  };
  return { f, t, sent, resize, area, since: (at: number) => at - start };
}

describe('the desktop following the console (automatic resolution)', () => {
  it('asks for a new size once it has been stable for 1.5 s', () => {
    const { t, sent, resize } = follower();
    t.advance(10_000);
    resize(size(1600, 900));
    t.advance(SETTLE_MS - 1);
    expect(sent).toEqual([]);
    t.advance(1);
    expect(sent.map(s => s.size)).toEqual([size(1600, 900)]);
    t.advance(60_000);
    expect(sent.length).toBe(1);
  });

  it('waits while the window is being dragged: 1.5 s after the last change', () => {
    const { t, sent, resize } = follower();
    t.advance(10_000);
    const from = t.now();
    for (let i = 1; i <= 10; i++) {
      resize(size(1280 + i * 20, 800));
      t.advance(500);
    }
    expect(sent).toEqual([]);
    t.advance(SETTLE_MS - 500);
    expect(sent).toEqual([{ at: from + 4500 + SETTLE_MS, size: size(1480, 800) }]);
  });

  it('never asks sooner than 4 s after the connection', () => {
    const { t, sent, resize, since } = follower();
    t.advance(500);
    resize(size(1600, 900));
    t.advance(SETTLE_MS);
    expect(sent).toEqual([]);
    t.advance(MIN_GAP_MS - 500 - SETTLE_MS - 1);
    expect(sent).toEqual([]);
    t.advance(1);
    expect(sent.map(s => since(s.at))).toEqual([MIN_GAP_MS]);
  });

  it('never asks sooner than 4 s after the previous request', () => {
    const { t, sent, resize } = follower();
    t.advance(10_000);
    resize(size(1600, 900));
    t.advance(SETTLE_MS);
    const first = t.now();
    t.advance(100);
    resize(size(1280, 800));
    t.advance(MIN_GAP_MS - 101);
    expect(sent.length).toBe(1);
    t.advance(1);
    expect(sent).toEqual([
      { at: first, size: size(1600, 900) },
      { at: first + MIN_GAP_MS, size: size(1280, 800) },
    ]);
  });

  it('fullscreen toggled on and off quickly: requests stay 4 s apart', () => {
    // The lab's crash: 3440x1440, then 2014x830 and 3440x1440 in the same second.
    const { t, sent, resize } = follower({ opened: size(3440, 1440) });
    t.advance(10_000);
    for (let i = 0; i < 6; i++) {
      resize(size(2014, 830));
      t.advance(1_700);
      resize(size(3440, 1440));
      t.advance(1_700);
    }
    t.advance(30_000);
    expect(sent.length).toBeGreaterThan(0);
    for (let i = 1; i < sent.length; i++) expect(sent[i].at - sent[i - 1].at).toBeGreaterThanOrEqual(MIN_GAP_MS);
    expect(sent[sent.length - 1].size).toEqual(size(3440, 1440));
  });

  it('sends only the latest size: one request for several changes', () => {
    const { t, sent, resize, since } = follower();
    t.advance(100);
    resize(size(1600, 900));
    t.advance(900);
    resize(size(1920, 1080));
    t.advance(1_000);
    resize(size(2560, 1440, 125));
    t.advance(30_000);
    expect(sent.map(s => ({ at: since(s.at), size: s.size }))).toEqual([{ at: MIN_GAP_MS, size: size(2560, 1440, 125) }]);
  });

  it('asks nothing when the console is back at the size last asked for', () => {
    const { t, sent, resize } = follower();
    t.advance(10_000);
    resize(size(1600, 900));
    t.advance(500);
    resize(size(1280, 800));
    t.advance(30_000);
    expect(sent).toEqual([]);
    // Another scale is another desktop.
    resize(size(1280, 800, 125));
    t.advance(SETTLE_MS);
    expect(sent.map(s => s.size)).toEqual([size(1280, 800, 125)]);
  });

  it('asks nothing while the console has no size (a hidden tab or window)', () => {
    const { t, sent, resize } = follower();
    t.advance(10_000);
    resize(null);
    t.advance(30_000);
    expect(sent).toEqual([]);
  });

  it('off: the desktop keeps the size of the connection', () => {
    const { t, sent, resize } = follower({ on: false });
    t.advance(10_000);
    resize(size(1600, 900));
    t.advance(30_000);
    expect(sent).toEqual([]);
  });

  it('turned on during a session: asks for the console\'s size once settled', () => {
    const { f, t, sent, resize } = follower({ on: false });
    t.advance(10_000);
    resize(size(1600, 900));
    t.advance(10_000);
    f.setEnabled(true);
    t.advance(SETTLE_MS - 1);
    expect(sent).toEqual([]);
    t.advance(1);
    expect(sent.map(s => s.size)).toEqual([size(1600, 900)]);
  });

  it('turned off with a request waiting: it does not go out', () => {
    const { f, t, sent, resize } = follower();
    t.advance(10_000);
    resize(size(1600, 900));
    t.advance(1_000);
    f.setEnabled(false);
    t.advance(30_000);
    expect(sent).toEqual([]);
  });

  it('asks nothing while connecting, then follows a change made meanwhile', () => {
    const { f, t, sent, resize } = follower({ opened: null });
    resize(size(1600, 900));
    t.advance(30_000);
    expect(sent).toEqual([]);
    const at = t.now();
    // The connection asked for the size of its start.
    f.opened(size(1280, 800));
    t.advance(30_000);
    expect(sent).toEqual([{ at: at + MIN_GAP_MS, size: size(1600, 900) }]);
  });

  it('asks nothing once disposed (the session ended)', () => {
    const { f, t, sent, resize } = follower();
    t.advance(10_000);
    resize(size(1600, 900));
    f.dispose();
    t.advance(30_000);
    resize(size(1920, 1080));
    t.advance(30_000);
    expect(sent).toEqual([]);
  });
});
