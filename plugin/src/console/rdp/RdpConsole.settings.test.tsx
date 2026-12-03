/*
 * The remote desktop console with its settings, end to end in the page: the
 * VM's defaults and the user's choices reach IronRDP's configuration when
 * the user connects. IronRDP is a fake <iron-remote-desktop> recording the
 * configuration it is given; the VM watch is a fixed running Windows VM.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IronRdp } from '../ironrdp';
import { MIN_GAP_MS, SETTLE_MS } from './autoResolution';
import { RdpConsole } from './RdpConsole';
import { defineFakeIronRdp, fakeIronRdp, fakeUserInteraction, resetFakeIronRdp, signIn, windowsVmNamed } from './RdpConsole.fixture';
import { settingsKey } from './settings';
import { FakeContext, heard, wave } from './webAudio.fixture';

vi.mock('../useVmStatus', async () => (await import('./RdpConsole.fixture')).vmStatusModule());
vi.mock('./socket', async () =>
  (await import('./RdpConsole.fixture')).socketModule({ protocols: ['base64.binary.k8s.io'], traffic: { received: 123_456, sent: 7_890 } })
);
// The guest bridge's rdpprobe, which Diagnostics asks.
vi.mock('./probe', () => ({
  readRdpProbe: async () => ({
    kind: 'answer',
    probe: { available: true, reason: 'ok', address: '10.244.1.7', port: 3389, protocols: ['hybrid_ex'], nla: true, checkedAt: '2026-12-03T07:00:00Z' },
  }),
}));

/** What the running session reports of its graphics (Hangar's IronRDP patch graphics-codecs); null before the VM confirms. */
let graphics: unknown = null;
/** What the running session measures of its video (Hangar's IronRDP patch video-stats), and whether it was asked to. */
let video: unknown = null;
let measuring: boolean | null = null;

defineFakeIronRdp(() =>
  fakeUserInteraction({
    invokeExtension: (e: { graphicsCodecs?: boolean; videoStats?: boolean }) => {
      if (typeof e?.videoStats !== 'boolean') return e?.graphicsCodecs ? graphics : undefined;
      measuring = e.videoStats;
      return video;
    },
  })
);

const ironrdp: IronRdp = {
  backend: {
    init: async () => undefined,
    Backend: {},
    gfxH264: (on: boolean) => ({ gfxH264: on }),
    graphicsCodecs: () => ({ graphicsCodecs: true }),
    videoStats: (on: boolean) => ({ videoStats: on }),
  },
};

const KEY = settingsKey('main', 'vms', 'win');

const vmWith = (annotations: Record<string, string> = {}) => windowsVmNamed('win', annotations);
const show = (rdp: IronRdp = ironrdp) => render(<RdpConsole namespace="vms" name="win" cluster="main" ironrdp={rdp} />);

const openSettings = () => fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
const closeSettings = () => fireEvent.keyDown(screen.getByRole('dialog', { name: 'Remote desktop settings' }), { key: 'Escape' });
const option = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;

beforeEach(() => {
  // Also what the last test's console kept when it unmounted (the cool-down after a session).
  localStorage.clear();
  resetFakeIronRdp();
  graphics = null;
  video = null;
  measuring = null;
  vmWith();
});

afterEach(() => {
  localStorage.clear();
});

describe('H.264 through the settings, end to end', () => {
  it('on by default: the connection asks IronRDP for H.264', async () => {
    show();
    await signIn();
    expect(fakeIronRdp.connections[0].extensions).toEqual([{ gfxH264: true }]);
  });

  it("off by the VM's defaults (Configure): the connection does not ask for it", async () => {
    vmWith({ 'hangar.magesgate.com/rdp-defaults': '{"h264": false}' });
    show();
    await signIn();
    expect(fakeIronRdp.connections[0].extensions).toEqual([{ gfxH264: false }]);
  });

  it("the user's choice in the settings menu wins over the VM's, and is kept for this VM", async () => {
    vmWith({ 'hangar.magesgate.com/rdp-defaults': '{"h264": false}' });
    show();
    openSettings();
    fireEvent.click(option('H.264 video'));
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}')).toEqual({ h264: true });
    closeSettings();
    await signIn();
    expect(fakeIronRdp.connections[0].extensions).toEqual([{ gfxH264: true }]);
  });

  it('a change during a session waits for the next connection; Reconnect now ends the session and leads to the sign-in', async () => {
    show();
    await signIn();
    openSettings();
    fireEvent.click(option('H.264 video'));
    expect(screen.getByText('Applies at the next connection')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect now' }));
    });
    await waitFor(() => expect(screen.getByRole('form', { name: 'Sign in to win' })).toBeTruthy());
    expect(screen.queryByText('Session ended')).toBeNull();
    expect(fakeIronRdp.connections.length).toBe(1);
  });
});

describe('Diagnostics', () => {
  /** Text a user would read: the console's own region (the settings menu is a pop-up elsewhere). */
  const consoleText = () => screen.getByRole('region', { name: 'Remote desktop of win' }).textContent ?? '';
  const TECHNICAL = [/rdp\b.*virtualmachineinstances|virtualmachineinstances/, /IronRDP/, /H\.264/, /codec/i, /bit\/s/, /10\.244\.1\.7/, /hybrid/, /websocket/i, /log level/i];

  it('off by default: a connected console shows no technical information', async () => {
    show();
    await signIn();
    const text = consoleText();
    expect(text).toContain('Connected');
    for (const t of TECHNICAL) expect(text).not.toMatch(t);
    expect(screen.queryByRole('region', { name: 'Diagnostics' })).toBeNull();
  });

  it('on: keeps one height while its rows and log grow, so the desktop does not shrink with each line', async () => {
    show();
    openSettings();
    fireEvent.click(option('Diagnostics'));
    closeSettings();
    const panel = await screen.findByRole('region', { name: 'Diagnostics' });
    const before = getComputedStyle(panel).height;
    expect(before).toMatch(/^\d+px$/);
    await signIn();
    await waitFor(() => expect(screen.getByRole('log', { name: 'Diagnostics log' }).textContent).toContain('The session opened'));
    expect(getComputedStyle(panel).height).toBe(before);
  });

  it('on: connection details, the codec, throughput and a log under the screen; off again hides them', async () => {
    show();
    openSettings();
    fireEvent.click(option('Diagnostics'));
    expect(localStorage.getItem('hangar.console.rdp-diagnostics')).toBe('on');
    closeSettings();
    const panel = await screen.findByRole('region', { name: 'Diagnostics' });
    await signIn();
    await waitFor(() => expect(panel.textContent).toContain('10.244.1.7:3389, hybrid_ex, NLA'));
    expect(panel.textContent).toContain('/namespaces/vms/virtualmachineinstances/win/rdp');
    expect(panel.textContent).toContain('Not confirmed yet');
    // The VM confirms the graphics pipeline and draws with planar; jsdom has no WebCodecs.
    graphics = { version: '10.7', avc420: true, avc444: true, updates: { planar: 40 } };
    await waitFor(() => expect(panel.textContent).toContain('Version 10.7, H.264 allowed; updates: Planar 40'), { timeout: 2500 });
    expect(panel.textContent).toContain("RDP's other codecs (Planar): this browser does not decode H.264");
    expect(panel.textContent).toContain('H.264 video on');
    expect(panel.textContent).toContain('IronRDP 13a0ffaf904e');
    expect(screen.getByRole('log', { name: 'Diagnostics log' }).textContent).toContain('The session opened');
    await waitFor(() => expect(panel.textContent).toContain('in all 123.5 kB and 7.9 kB'), { timeout: 2500 });

    openSettings();
    fireEvent.click(option('Diagnostics'));
    closeSettings();
    expect(screen.queryByRole('region', { name: 'Diagnostics' })).toBeNull();
    expect(localStorage.getItem('hangar.console.rdp-diagnostics')).toBeNull();
  });
});

describe('Diagnostics of the video', () => {
  it('measures it only while the panel is shown, and says where the time goes', async () => {
    show();
    await signIn();
    expect(measuring).toBeNull();
    openSettings();
    fireEvent.click(option('Diagnostics'));
    closeSettings();
    const panel = await screen.findByRole('region', { name: 'Diagnostics' });
    const times = { median: 4, longest: 9 };
    video = { seconds: 1, received: 24, decoded: 24, painted: 12, flushes: 0, replayed: 0, opened: 0, decode: times, copy: times, convert: times, paint: times, format: 'I420' };
    await waitFor(() => expect(panel.textContent).toContain('in 1.0 s received 24, decoded 24, painted 12; decode 4.0 ms'), { timeout: 2500 });
    expect(measuring).toBe(true);

    openSettings();
    fireEvent.click(option('Diagnostics'));
    closeSettings();
    expect(measuring).toBe(false);
  });
});

describe('Sound', () => {
  /** The audio outputs the console made (Web Audio's AudioContext). */
  let outputs: FakeContext[] = [];
  /** IronRDP with its audio extension: the callback ends up in the configuration. */
  const withSound: IronRdp = {
    backend: { ...ironrdp.backend, audioPlayback: (play: (m: unknown) => void) => ({ audioPlayback: play }) },
  };
  /** The callback the connection gave IronRDP, if any. */
  const audioCallback = (n = 0) =>
    (fakeIronRdp.connections[n].extensions.find(e => (e as { audioPlayback?: unknown }).audioPlayback) as
      | { audioPlayback: (m: unknown) => void }
      | undefined)?.audioPlayback;

  beforeEach(() => {
    outputs = [];
    vi.stubGlobal(
      'AudioContext',
      class extends FakeContext {
        constructor() {
          super();
          outputs.push(this);
        }
      }
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("on by default: the Connect click starts the browser's sound, and the guest's sound plays", async () => {
    show(withSound);
    fireEvent.change(screen.getByLabelText('User name'), { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    // Within the click: browsers start a page's sound only from one.
    expect(outputs).toHaveLength(1);
    expect(outputs[0].calls).toEqual(['resume']);
    await waitFor(() => expect(fakeIronRdp.connections.length).toBe(1));
    const play = audioCallback();
    expect(play).toBeTypeOf('function');
    act(() => play!(wave(960)));
    expect(outputs[0].sources).toHaveLength(1);
    expect(heard(outputs[0].sources[0], 0)!.level).toBe(1);
  });

  it('Mute in the toolbar silences it at once; pressed again, the sound is back', async () => {
    show(withSound);
    await signIn();
    act(() => audioCallback()!(wave(960)));
    const mute = screen.getByRole('button', { name: 'Mute' });
    expect(mute.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(mute);
    expect(mute.getAttribute('aria-pressed')).toBe('true');
    expect(heard(outputs[0].sources[0], 0)!.level).toBe(0);
    fireEvent.click(mute);
    expect(heard(outputs[0].sources[0], 1)!.level).toBe(1);
  });

  it('the session that ends stops its sound; closing the console closes the output', async () => {
    const view = show(withSound);
    await signIn();
    act(() => audioCallback()!(wave(960)));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    });
    await waitFor(() => expect(outputs[0].calls).toContain('suspend'));
    expect(outputs[0].sources[0].stopped).toBe(true);
    view.unmount();
    expect(outputs[0].calls).toContain('close');
  });

  it("off by the VM's defaults: no sound asked for, none made, Mute says why it is off", async () => {
    vmWith({ 'hangar.magesgate.com/rdp-defaults': '{"audio": false}' });
    show(withSound);
    await signIn();
    expect(audioCallback()).toBeUndefined();
    expect(outputs).toHaveLength(0);
    const mute = screen.getByRole('button', { name: 'Mute' }) as HTMLButtonElement;
    expect(mute.disabled).toBe(true);
    expect(screen.getByLabelText('Sound is off in the settings')).toBeTruthy();
  });

  it('the settings menu offers Sound; changed during a session, it applies at the next connection', async () => {
    show(withSound);
    await signIn();
    openSettings();
    fireEvent.click(option('Sound'));
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}')).toEqual({ audio: false });
    expect(screen.getByText('Applies at the next connection')).toBeTruthy();
  });

  it('in a browser without Web Audio, the session asks for no sound', async () => {
    vi.stubGlobal('AudioContext', undefined);
    show(withSound);
    await signIn();
    expect(audioCallback()).toBeUndefined();
    expect((screen.getByRole('button', { name: 'Mute' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('automatic resolution through the settings, end to end', () => {
  /** A build with Display Control and the scale factor, like the real one. */
  const withDisplayControl: IronRdp = {
    backend: {
      ...ironrdp.backend,
      displayControl: (on: boolean) => ({ displayControl: on }),
      desktopScaleFactor: (percent: number) => ({ desktopScaleFactor: percent }),
    },
  };
  /** The console's area in CSS pixels, and the screen's devicePixelRatio. */
  let area = { width: 800, height: 600 };
  let observers: (() => void)[] = [];
  /** The console's area becomes this (a dragged window, fullscreen). */
  const resizeConsole = (width: number, height: number) => {
    area = { width, height };
    act(() => observers.forEach(cb => cb()));
  };

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    area = { width: 800, height: 600 };
    observers = [];
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => ({ x: 0, y: 0, top: 0, left: 0, ...area, right: area.width, bottom: area.height } as DOMRect)
    );
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          observers.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(2);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("on by default: the session opens at the console's size in device pixels, and follows the console", async () => {
    show(withDisplayControl);
    await signIn();
    expect(fakeIronRdp.connections[0].desktopSize).toEqual({ width: 1600, height: 1200 });
    expect(fakeIronRdp.connections[0].extensions).toContainEqual({ displayControl: true });
    expect(fakeIronRdp.connections[0].extensions).toContainEqual({ desktopScaleFactor: 200 });
    resizeConsole(1000, 700);
    await act(async () => {
      vi.advanceTimersByTime(MIN_GAP_MS + SETTLE_MS);
    });
    expect(fakeIronRdp.resizes).toEqual([[2000, 1400, 200]]);
  });

  it('off in the settings menu: the desktop keeps the size of the connection', async () => {
    show(withDisplayControl);
    openSettings();
    fireEvent.click(option('Automatic resolution'));
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}')).toEqual({ autoResolution: false });
    closeSettings();
    await signIn();
    resizeConsole(1000, 700);
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(fakeIronRdp.resizes).toEqual([]);
    // Back on during the session: it follows at once, nothing to reconnect.
    openSettings();
    fireEvent.click(option('Automatic resolution'));
    expect(screen.queryByText('Applies at the next connection')).toBeNull();
    closeSettings();
    await act(async () => {
      vi.advanceTimersByTime(SETTLE_MS);
    });
    expect(fakeIronRdp.resizes).toEqual([[2000, 1400, 200]]);
  });
});
