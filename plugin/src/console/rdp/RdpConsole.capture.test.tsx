/*
 * Fullscreen and mouse capture in the remote desktop console, end to end in
 * the page: the toolbar's buttons, the captureFullscreen setting, the
 * release keys, the captured pointer following the VM's own moves, and
 * relative mouse gated on the guest's input flags.
 * IronRDP is a fake <iron-remote-desktop> with a 1280×800 canvas shown at
 * 640×400; the browser's Pointer Lock and Fullscreen are stand-ins (jsdom
 * has neither).
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { windowsVm, windowsVmi } from '../../model/guestinfo.fixture';
import { Obj } from '../../model/types';
import { powerState } from '../../model/vm';
import type { IronRdp } from '../ironrdp';
import { RdpConsole } from './RdpConsole';
import { RELATIVE_UNSUPPORTED, RELATIVE_UNSUPPORTED_SETTING } from './relativeMouse';
import { CAPTURED_HINT } from './useMouseCapture';

const watch = vi.hoisted(() => ({ vm: null as Obj | null, vmi: null as Obj | null }));

vi.mock('../useVmStatus', () => ({
  isConsoleAvailable: (vmi: Obj | null) => vmi?.status?.phase === 'Running',
  useVmStatus: () => ({
    loaded: true,
    missing: false,
    vm: watch.vm,
    vmi: watch.vmi,
    vmiUid: watch.vmi?.metadata.uid,
    available: true,
    power: watch.vm ? powerState(watch.vm as any, watch.vmi as any) : null,
  }),
}));
vi.mock('./socket', () => ({
  headlampSocket: async (path: string) => ({ url: `wss://headlamp.example/clusters/main${path}`, protocols: [] }),
  watchSocket: () => ({ close: () => undefined, closed: () => undefined, traffic: () => ({ received: 0, sent: 0 }) }),
}));
vi.mock('./probe', () => ({ readRdpProbe: async () => ({ kind: 'none' }) }));

/** The extensions of the last connection. */
let extensions: unknown[] = [];
let endSession: (() => void) | null = null;
/** What reached IronRDP's keyboard handler (a window listener) and its canvas's mousemove handler. */
let ironKeys: string[] = [];
let canvasMoves: [number, number][] = [];
/** The buttons that reached IronRDP's canvas handlers. */
let canvasButtons: string[] = [];
let fullscreenRequests: Element[] = [];
/** What Pointer Lock was asked for. */
let lockOptions: unknown[] = [];
/** The guest's input flags ([MS-RDPBCGR] 2.2.7.1.6), as Hangar's IronRDP patch server-input-flags reports them. */
let serverFlags: number | null = 0;
/** The relative mouse events the session sent (patch relative-mouse). */
let relativeEvents: unknown[] = [];

// Windows 11 25H2's input flags as the prototype's lab logged them, with relative mouse (0x0080); Windows 10 22H2
// announces no relative mouse (here the same set without it and without QoE timestamps, with fast-path input).
const WINDOWS_11_25H2 = 0x03f5;
const WINDOWS_10_22H2 = 0x017d;

function fakeUserInteraction() {
  const builder: Record<string, unknown> = {};
  for (const m of ['withDestination', 'withProxyAddress', 'withWebSocketProtocols', 'withAuthToken', 'withUsername', 'withPassword', 'withDesktopSize']) {
    builder[m] = () => builder;
  }
  const exts: unknown[] = [];
  builder.withExtension = (e: unknown) => {
    exts.push(e);
    return builder;
  };
  builder.build = () => exts;
  return {
    configBuilder: () => builder,
    connect: async (config: unknown[]) => {
      extensions = config;
      return {
        initialDesktopSize: { width: 1280, height: 800 },
        run: () =>
          new Promise<{ reason(): string }>(resolve => {
            endSession = () => resolve({ reason: () => 'user initiated disconnect' });
          }),
      };
    },
    setVisibility: () => undefined,
    ctrlAltDel: () => undefined,
    shutdown: () => endSession?.(),
    invokeExtension: (ext: { serverInputFlags?: true; relative?: unknown }) => {
      if (ext.serverInputFlags) return serverFlags;
      if (ext.relative === undefined) return undefined;
      // The session drops a relative event the guest's flags leave out (patch server-input-flags).
      if (serverFlags === null || !(serverFlags & 0x0080)) return false;
      relativeEvents.push(ext.relative);
      return true;
    },
  };
}

const setLock = (el: Element | null) => {
  Object.defineProperty(document, 'pointerLockElement', { value: el, configurable: true });
  document.dispatchEvent(new Event('pointerlockchange'));
};
const setFullscreen = (el: Element | null) => {
  Object.defineProperty(document, 'fullscreenElement', { value: el, configurable: true });
  document.dispatchEvent(new Event('fullscreenchange'));
};

if (!customElements.get('iron-remote-desktop')) {
  customElements.define(
    'iron-remote-desktop',
    class extends HTMLElement {
      connectedCallback() {
        const canvas = document.createElement('canvas');
        canvas.width = 1280;
        canvas.height = 800;
        canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON: () => '' });
        canvas.requestPointerLock = ((o?: unknown) => {
          lockOptions.push(o);
          setLock(this);
          return Promise.resolve();
        }) as typeof canvas.requestPointerLock;
        // IronRDP's getMousePos and setMouseButtonState.
        canvas.addEventListener('mousemove', e => canvasMoves.push([Math.round(e.clientX * 2), Math.round(e.clientY * 2)]));
        canvas.addEventListener('mousedown', e => canvasButtons.push(`down ${e.button}`));
        canvas.addEventListener('mouseup', e => canvasButtons.push(`up ${e.button}`));
        this.attachShadow({ mode: 'open' }).appendChild(canvas);
        setTimeout(() => this.dispatchEvent(new CustomEvent('ready', { detail: { irgUserInteraction: fakeUserInteraction() } })));
      }
    }
  );
}

const ironrdp: IronRdp = {
  backend: {
    init: async () => undefined,
    Backend: {},
    gfxH264: (on: boolean) => ({ gfxH264: on }),
    pointerPosition: (cb: (x: number, y: number) => void) => ({ pointerPosition: cb }),
    relativeMouse: (on: boolean) => ({ relativeMouse: on }),
    relativeMouseMove: (dx: number, dy: number) => ({ relative: { dx, dy } }),
    relativeMouseButton: (button: number, pressed: boolean) => ({ relative: { button, pressed } }),
    serverInputFlags: () => ({ serverInputFlags: true }),
  },
};

const ironKeyListener = (e: KeyboardEvent) => ironKeys.push(`${e.type} ${e.code}`);

function vmWith(annotations: Record<string, string> = {}) {
  const vm = windowsVm();
  vm.metadata.name = 'win';
  vm.metadata.annotations = { ...vm.metadata.annotations, ...annotations };
  watch.vm = vm;
}

async function connect() {
  render(<RdpConsole namespace="vms" name="win" cluster="main" ironrdp={ironrdp} />);
  fireEvent.change(screen.getByLabelText('User name'), { target: { value: 'alice' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Capture mouse' })).toHaveProperty('disabled', false));
}

const desktopElement = () => document.querySelector('iron-remote-desktop')!;
const canvas = () => desktopElement().shadowRoot!.querySelector('canvas')!;
/** The VM shows or hides its pointer: IronRDP sets its canvas's CSS cursor. */
const vmPointer = async (css: 'none' | 'default') => {
  await act(async () => {
    canvas().style.cursor = css;
    // MutationObserver reports after this task's microtasks.
    await new Promise(r => setTimeout(r));
  });
};
/** A mouse button on the remote desktop while captured. */
const button = (type: 'mousedown' | 'mouseup', b: number) =>
  act(() => {
    canvas().dispatchEvent(new MouseEvent(type, { button: b, bubbles: true, composed: true, cancelable: true }));
  });
const shell = () => screen.getByRole('region', { name: 'Remote desktop of win' });
const captureButton = () => screen.getByRole('button', { name: 'Capture mouse' });

async function captureMouse() {
  await act(async () => {
    fireEvent.click(captureButton());
  });
  await waitFor(() => expect(captureButton().getAttribute('aria-pressed')).toBe('true'));
}

/** A key on the remote desktop (where the keyboard is while captured). */
const key = (type: 'keydown' | 'keyup', code: string) =>
  act(() => {
    canvas().dispatchEvent(new KeyboardEvent(type, { code, bubbles: true, composed: true, cancelable: true }));
  });

/** The user moves the mouse by (dx, dy) screen pixels. */
const moveBy = (dx: number, dy: number) =>
  act(() => {
    const e = new MouseEvent('mousemove', { bubbles: true, composed: true, clientX: 320, clientY: 200 });
    Object.defineProperties(e, { movementX: { value: dx }, movementY: { value: dy } });
    canvas().dispatchEvent(e);
  });

beforeEach(() => {
  localStorage.clear();
  extensions = [];
  endSession = null;
  ironKeys = [];
  canvasMoves = [];
  canvasButtons = [];
  fullscreenRequests = [];
  lockOptions = [];
  serverFlags = WINDOWS_11_25H2;
  relativeEvents = [];
  watch.vmi = windowsVmi();
  watch.vmi.metadata.name = 'win';
  vmWith();
  HTMLElement.prototype.requestFullscreen = function (this: HTMLElement) {
    fullscreenRequests.push(this);
    setFullscreen(this);
    return Promise.resolve();
  };
  document.exitFullscreen = () => {
    setFullscreen(null);
    return Promise.resolve();
  };
  document.exitPointerLock = () => setLock(null);
  window.addEventListener('keydown', ironKeyListener);
  window.addEventListener('keyup', ironKeyListener);
});

afterEach(() => {
  window.removeEventListener('keydown', ironKeyListener);
  window.removeEventListener('keyup', ironKeyListener);
  setLock(null);
  setFullscreen(null);
  localStorage.clear();
});

describe('mouse capture', () => {
  it('Capture mouse locks the pointer on the desktop, says how to release it, and goes fullscreen (the default)', async () => {
    await connect();
    await captureMouse();
    expect(document.pointerLockElement).toBe(desktopElement());
    expect(fullscreenRequests).toEqual([shell()]);
    expect(screen.getByText(CAPTURED_HINT)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeTruthy();
  });

  it('Right Ctrl + Right Alt releases it and leaves the fullscreen it entered; the VM never gets the keys', async () => {
    await connect();
    await captureMouse();
    await key('keydown', 'ControlRight');
    await key('keydown', 'AltRight');
    expect(document.pointerLockElement).toBeNull();
    expect(document.fullscreenElement).toBeNull();
    expect(captureButton().getAttribute('aria-pressed')).toBe('false');
    await key('keyup', 'AltRight');
    await key('keyup', 'ControlRight');
    expect(ironKeys).toEqual([]);
  });

  it('AltGr (Left Ctrl + Right Alt) types in the VM and keeps the mouse captured', async () => {
    await connect();
    await captureMouse();
    await key('keydown', 'ControlLeft');
    await key('keydown', 'AltRight');
    await key('keydown', 'KeyQ');
    expect(document.pointerLockElement).toBe(desktopElement());
    expect(ironKeys).toEqual(['keydown ControlLeft', 'keydown KeyQ']);
  });

  it("with the setting off (the VM's default), capturing stays in the window and releasing keeps it that way", async () => {
    vmWith({ 'hangar.magesgate.com/rdp-defaults': '{"captureFullscreen": false}' });
    await connect();
    await captureMouse();
    expect(fullscreenRequests).toEqual([]);
    await key('keydown', 'AltRight');
    await key('keydown', 'ControlRight');
    expect(document.pointerLockElement).toBeNull();
  });

  it('fullscreen is independent: the toolbar button goes fullscreen with the pointer free, and capture then keeps fullscreen when released', async () => {
    await connect();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }));
    });
    expect(document.fullscreenElement).toBe(shell());
    expect(document.pointerLockElement ?? null).toBeNull();
    await captureMouse();
    expect(fullscreenRequests).toEqual([shell()]);
    await key('keydown', 'ControlRight');
    await key('keydown', 'AltRight');
    expect(document.pointerLockElement).toBeNull();
    expect(document.fullscreenElement).toBe(shell());
  });

  it('in fullscreen the toolbar slides away, comes back at the top edge, and stays away while the mouse is captured', async () => {
    await connect();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }));
    });
    const bar = () => screen.getByRole('toolbar', { name: 'Remote desktop controls' }).parentElement!;
    // Shown for a moment, so the user sees where it goes.
    expect(bar().dataset.fullscreenToolbar).toBe('shown');
    await waitFor(() => expect(bar().dataset.fullscreenToolbar).toBe('hidden'), { timeout: 3000 });
    fireEvent.mouseEnter(screen.getByTestId('toolbar-edge'));
    expect(bar().dataset.fullscreenToolbar).toBe('shown');
    fireEvent.mouseLeave(bar());
    await waitFor(() => expect(bar().dataset.fullscreenToolbar).toBe('hidden'));
    await captureMouse();
    expect(bar().dataset.fullscreenToolbar).toBe('hidden');
    expect(screen.queryByTestId('toolbar-edge')).toBeNull();
  });

  it('in fullscreen the Files panel opens inside the console, and the toolbar stays while it is open', async () => {
    await connect();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }));
    });
    // The open panel hides the rest from the accessibility tree: the element itself, found before.
    const bar = screen.getByRole('toolbar', { name: 'Remote desktop controls' }).parentElement!;
    fireEvent.click(screen.getByRole('button', { name: 'Files' }));
    const panel = await screen.findByRole('presentation');
    // Only the fullscreen element and what is in it are shown.
    expect(shell().contains(panel)).toBe(true);
    // Past the toolbar's 2 s intro: the open panel keeps it.
    await act(() => new Promise(r => setTimeout(r, 2200)));
    expect(bar.dataset.fullscreenToolbar).toBe('shown');
    fireEvent.keyDown(panel, { key: 'Escape' });
    await waitFor(() => expect(bar.dataset.fullscreenToolbar).toBe('hidden'));
  });

  it("moves the VM's pointer by the mouse's movement and follows the VM's own pointer moves (patch pointer-position)", async () => {
    await connect();
    const vmMoved = (extensions.find(e => (e as { pointerPosition?: unknown }).pointerPosition) as {
      pointerPosition: (x: number, y: number) => void;
    }).pointerPosition;
    await captureMouse();
    // It starts in the middle of the desktop (the real pointer was on the toolbar).
    expect(canvasMoves).toEqual([[640, 400]]);
    // The desktop is shown at half size: a screen pixel is two desktop pixels.
    await moveBy(10, -5);
    expect(canvasMoves.at(-1)).toEqual([660, 390]);
    // A game centres the pointer under its camera.
    act(() => vmMoved(100, 200));
    await moveBy(5, 5);
    expect(canvasMoves.at(-1)).toEqual([110, 210]);
  });

  it('the session ending releases the mouse and leaves the fullscreen the capture entered', async () => {
    await connect();
    await captureMouse();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    });
    await waitFor(() => expect(screen.getByText('Session ended')).toBeTruthy());
    expect(document.pointerLockElement).toBeNull();
    expect(document.fullscreenElement).toBeNull();
  });
});

describe('relative mouse', () => {
  it("on a guest that announces it, sends the captured mouse's movement and buttons as relative events while the VM hides its pointer", async () => {
    await connect();
    expect(extensions).toContainEqual({ relativeMouse: true });
    await captureMouse();
    // Raw movement for a game's camera, where the browser has it.
    expect(lockOptions).toEqual([{ unadjustedMovement: true }]);
    expect(screen.getByText(CAPTURED_HINT)).toBeTruthy();
    // A game turns its camera: the VM hides its pointer.
    await vmPointer('none');
    await moveBy(10, -5);
    await moveBy(-3, 0);
    await button('mousedown', 0);
    await button('mouseup', 0);
    expect(relativeEvents).toEqual([
      { dx: 10, dy: -5 },
      { dx: -3, dy: 0 },
      { button: 0, pressed: true },
      { button: 0, pressed: false },
    ]);
    // IronRDP sent nothing with a position: only the capture's starting point.
    expect(canvasMoves).toEqual([[640, 400]]);
    expect(canvasButtons).toEqual([]);
  });

  it('with the VM\'s pointer shown (a desktop, a menu), moves it with positions, so the pointer drawn is where the VM has it', async () => {
    await connect();
    await captureMouse();
    await moveBy(10, -5);
    await button('mousedown', 2);
    expect(relativeEvents).toEqual([]);
    expect(canvasMoves.at(-1)).toEqual([660, 390]);
    expect(canvasButtons).toEqual(['down 2']);
  });

  it('a button pressed during the camera is released the same way when the VM shows its pointer, and when the capture ends', async () => {
    await connect();
    await captureMouse();
    await vmPointer('none');
    await button('mousedown', 0);
    await button('mousedown', 2);
    // A game's menu opens on the click: the pointer comes back.
    await vmPointer('default');
    await button('mouseup', 0);
    expect(relativeEvents).toEqual([
      { button: 0, pressed: true },
      { button: 2, pressed: true },
      { button: 0, pressed: false },
    ]);
    // Released while the right button is still down: the VM gets its release.
    await key('keydown', 'ControlRight');
    await key('keydown', 'AltRight');
    expect(document.pointerLockElement).toBeNull();
    expect(relativeEvents.at(-1)).toEqual({ button: 2, pressed: false });
    expect(canvasButtons).toEqual([]);
  });

  it('on a guest that does not announce it (Windows 10), the capture stays emulated and the console says relative mouse is not supported', async () => {
    serverFlags = WINDOWS_10_22H2;
    await connect();
    await captureMouse();
    expect(screen.getByText(`${CAPTURED_HINT} ${RELATIVE_UNSUPPORTED}`)).toBeTruthy();
    // The system's pointer movement, as for any emulated capture.
    expect(lockOptions).toEqual([undefined]);
    await vmPointer('none');
    await moveBy(10, -5);
    await button('mousedown', 0);
    expect(relativeEvents).toEqual([]);
    expect(canvasMoves.at(-1)).toEqual([660, 390]);
    expect(canvasButtons).toEqual(['down 0']);
    // The settings menu says so too, on the option.
    await key('keydown', 'ControlRight');
    await key('keydown', 'AltRight');
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const option = screen.getByRole('checkbox', { name: 'Relative mouse' }) as HTMLInputElement;
    expect(option.disabled).toBe(true);
    expect(screen.getByText(RELATIVE_UNSUPPORTED_SETTING)).toBeTruthy();
  });

  it("with the setting off (the VM's default), never sends relative events and has nothing to say about the guest", async () => {
    vmWith({ 'hangar.magesgate.com/rdp-defaults': '{"relativeMouse": false}' });
    serverFlags = WINDOWS_10_22H2;
    await connect();
    expect(extensions).toContainEqual({ relativeMouse: false });
    await captureMouse();
    expect(screen.getByText(CAPTURED_HINT)).toBeTruthy();
    await vmPointer('none');
    await moveBy(10, -5);
    expect(relativeEvents).toEqual([]);
    expect(canvasMoves.at(-1)).toEqual([660, 390]);
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect((screen.getByRole('checkbox', { name: 'Relative mouse' }) as HTMLInputElement).disabled).toBe(false);
  });
});
