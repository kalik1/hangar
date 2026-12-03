import { describe, expect, it, vi } from 'vitest';
import { builtInRdpSettings } from '../../model/rdpOptions';
import type { IronRdp } from '../ironrdp';
import {
  enableFiles,
  mountRemoteDesktop,
  PRINTER_DEVICE_ID,
  RDP_PROTOCOL,
  sessionConfig,
  SHARED_FOLDER_DEVICE_ID,
} from './client';

/** IronRDP's ConfigBuilder, recording each call. */
function recorder() {
  const calls: [string, unknown][] = [];
  const builder: Record<string, unknown> = {};
  for (const m of ['withDestination', 'withProxyAddress', 'withWebSocketProtocols', 'withAuthToken', 'withUsername', 'withPassword', 'withServerDomain', 'withDesktopSize', 'withExtension']) {
    builder[m] = (v: unknown) => {
      calls.push([m, v]);
      return builder;
    };
  }
  builder.build = () => ({ built: calls.slice() });
  return { builder, calls };
}

const backend = {
  gfxH264: (on: boolean) => ({ ext: 'gfx_h264', on }),
  displayControl: (on: boolean) => ({ ext: 'display_control', on }),
  desktopScaleFactor: (percent: number) => ({ ext: 'desktop_scale_factor', percent }),
};

const options = {
  url: 'wss://headlamp.example/clusters/main/apis/subresources.hangar.magesgate.com/v1alpha1/namespaces/demo/virtualmachineinstances/win11/rdp',
  protocols: ['base64.binary.k8s.io', RDP_PROTOCOL],
  destination: 'win11',
  username: 'CORP\\alice',
  password: 's3cret',
  desktopSize: { width: 1280, height: 800 },
  scale: 100,
  settings: builtInRdpSettings(),
};

const extensions = (calls: [string, unknown][]) => calls.filter(([m]) => m === 'withExtension').map(([, v]) => v);

describe('the IronRDP session configuration', () => {
  it("goes to the guest bridge through Headlamp, as the user, at the console's size, asking for H.264", () => {
    const r = recorder();
    sessionConfig(r.builder as any, backend, options);
    expect(Object.fromEntries(r.calls.filter(([m]) => m !== 'withExtension'))).toEqual({
      withProxyAddress: options.url,
      withWebSocketProtocols: ['base64.binary.k8s.io', 'rdcleanpath.hangar.magesgate.com'],
      // The bridge ignores the destination and the token: it dials the VM and trusts the API server.
      withDestination: 'win11',
      withAuthToken: 'kubernetes',
      withUsername: 'CORP\\alice',
      withPassword: 's3cret',
      withDesktopSize: { width: 1280, height: 800 },
    });
    expect(extensions(r.calls)).toEqual([
      { ext: 'gfx_h264', on: true },
      // Automatic resolution can be turned on during the session: Display Control is always asked for.
      { ext: 'display_control', on: true },
      { ext: 'desktop_scale_factor', percent: 100 },
    ]);
  });

  it("opens the desktop at the screen's scale factor", () => {
    const r = recorder();
    sessionConfig(r.builder as any, backend, { ...options, desktopSize: { width: 3200, height: 1800 }, scale: 200 });
    expect(r.calls.find(([m]) => m === 'withDesktopSize')?.[1]).toEqual({ width: 3200, height: 1800 });
    expect(extensions(r.calls)).toContainEqual({ ext: 'desktop_scale_factor', percent: 200 });
  });

  it('with the H.264 setting off, asks for the other codecs only', () => {
    const r = recorder();
    sessionConfig(r.builder as any, backend, { ...options, settings: { ...builtInRdpSettings(), h264: false } });
    expect(extensions(r.calls)).toContainEqual({ ext: 'gfx_h264', on: false });
    expect(extensions(r.calls)).not.toContainEqual({ ext: 'gfx_h264', on: true });
  });

  it('names the client Hangar: the VM shows the shared folder as "Shared on Hangar"', () => {
    const r = recorder();
    sessionConfig(r.builder as any, { ...backend, clientName: (name: string) => ({ ext: 'client_name', name }) }, options);
    expect(extensions(r.calls)).toContainEqual({ ext: 'client_name', name: 'Hangar' });
  });

  it('works without H.264, Display Control or the scale factor in the build', () => {
    const r = recorder();
    sessionConfig(r.builder as any, {}, options);
    expect(r.calls.some(([m]) => m === 'withExtension')).toBe(false);
  });

  describe('the shared folder', () => {
    const withDrives = {
      ...backend,
      drives: (list: unknown) => ({ ext: 'drives', list }),
      driveRequestCallback: (cb: unknown) => ({ ext: 'drive_request_callback', cb }),
    };
    const request = () => undefined;
    const on = { ...builtInRdpSettings(), sharedFolder: true };

    it('with the setting on, announces the drive and takes its requests', () => {
      const r = recorder();
      sessionConfig(r.builder as any, withDrives, { ...options, settings: on, drive: { name: 'Shared', request } });
      expect(extensions(r.calls)).toContainEqual({ ext: 'drives', list: [{ deviceId: SHARED_FOLDER_DEVICE_ID, name: 'Shared' }] });
      expect(extensions(r.calls)).toContainEqual({ ext: 'drive_request_callback', cb: request });
    });

    it('announces none with the setting off (the default), in a browser that cannot share one, or a build without drives', () => {
      const cases = [
        sessionConfig(recorder().builder as any, withDrives, { ...options, drive: { name: 'Shared', request } }),
        sessionConfig(recorder().builder as any, withDrives, { ...options, settings: on }),
        sessionConfig(recorder().builder as any, backend, { ...options, settings: on, drive: { name: 'Shared', request } }),
      ] as { built: [string, unknown][] }[];
      for (const c of cases) {
        expect(extensions(c.built)).not.toContainEqual(expect.objectContaining({ ext: 'drives' }));
        expect(extensions(c.built)).not.toContainEqual(expect.objectContaining({ ext: 'drive_request_callback' }));
      }
    });
  });

  describe('the printer', () => {
    const withPrinter = {
      ...backend,
      printJobStreamCallbacks: (cb: unknown) => ({ ext: 'print_job_stream_callbacks', cb }),
      printerName: (name: string) => ({ ext: 'printer_name', name }),
      printerDriverName: (driver: string) => ({ ext: 'printer_driver_name', driver }),
      printerDeviceId: (id: number) => ({ ext: 'printer_device_id', id }),
    };
    const printer = { onJobData: () => undefined, onJobComplete: () => undefined };

    it('on by default: one printer "Hangar (browser)" with the Microsoft Print to PDF driver, its jobs to the console', () => {
      const r = recorder();
      sessionConfig(r.builder as any, withPrinter, { ...options, printer });
      expect(extensions(r.calls)).toEqual(
        expect.arrayContaining([
          { ext: 'print_job_stream_callbacks', cb: printer },
          { ext: 'printer_name', name: 'Hangar (browser)' },
          { ext: 'printer_driver_name', driver: 'Microsoft Print to PDF' },
          { ext: 'printer_device_id', id: PRINTER_DEVICE_ID },
        ])
      );
    });

    it('its device is not the shared folder\'s: both can be announced in one session', () => {
      expect(PRINTER_DEVICE_ID).not.toBe(SHARED_FOLDER_DEVICE_ID);
      const r = recorder();
      const both = {
        ...withPrinter,
        drives: (list: unknown) => ({ ext: 'drives', list }),
        driveRequestCallback: (cb: unknown) => ({ ext: 'drive_request_callback', cb }),
      };
      sessionConfig(r.builder as any, both, {
        ...options,
        settings: { ...builtInRdpSettings(), sharedFolder: true },
        printer,
        drive: { name: 'Shared', request: () => undefined },
      });
      expect(extensions(r.calls)).toContainEqual({ ext: 'printer_device_id', id: PRINTER_DEVICE_ID });
      expect(extensions(r.calls)).toContainEqual({ ext: 'drives', list: [{ deviceId: SHARED_FOLDER_DEVICE_ID, name: 'Shared' }] });
    });

    it('announces none with the setting off, without the console\'s callbacks, or in a build without the printer', () => {
      const partial: Record<string, unknown> = { ...withPrinter };
      delete partial.printerDeviceId;
      const cases = [
        sessionConfig(recorder().builder as any, withPrinter, { ...options, settings: { ...builtInRdpSettings(), printer: false }, printer }),
        sessionConfig(recorder().builder as any, withPrinter, options),
        sessionConfig(recorder().builder as any, partial, { ...options, printer }),
      ] as { built: [string, unknown][] }[];
      for (const c of cases) {
        expect(extensions(c.built)).not.toContainEqual(expect.objectContaining({ ext: expect.stringMatching(/^print/) }));
      }
    });
  });

  it("tells the console where the VM moves its pointer, where the build has Hangar's pointer-position patch", () => {
    const moves: [number, number][] = [];
    const withPointer = { ...backend, pointerPosition: (cb: (x: number, y: number) => void) => ({ ext: 'pointer_position', cb }) };
    const r = recorder();
    sessionConfig(r.builder as any, withPointer, { ...options, onPointerPosition: (x, y) => moves.push([x, y]) });
    const ext = extensions(r.calls).find(e => (e as { ext: string }).ext === 'pointer_position') as { cb: (x: number, y: number) => void };
    ext.cb(960, 540);
    expect(moves).toEqual([[960, 540]]);
    // Without the patch, or without a listener, it is not asked for.
    const plain = recorder();
    sessionConfig(plain.builder as any, backend, { ...options, onPointerPosition: () => undefined });
    expect(extensions(plain.calls)).not.toContainEqual(expect.objectContaining({ ext: 'pointer_position' }));
    const none = recorder();
    sessionConfig(none.builder as any, withPointer, options);
    expect(extensions(none.calls)).not.toContainEqual(expect.objectContaining({ ext: 'pointer_position' }));
  });

  it('announces relative mouse input with the relative mouse setting on (the default), and not with it off', () => {
    const withRelative = { ...backend, relativeMouse: (on: boolean) => ({ ext: 'relative_mouse', on }) };
    const on = recorder();
    sessionConfig(on.builder as any, withRelative, options);
    expect(extensions(on.calls)).toContainEqual({ ext: 'relative_mouse', on: true });
    const off = recorder();
    sessionConfig(off.builder as any, withRelative, { ...options, settings: { ...builtInRdpSettings(), relativeMouse: false } });
    expect(extensions(off.calls)).toContainEqual({ ext: 'relative_mouse', on: false });
    expect(extensions(off.calls)).not.toContainEqual({ ext: 'relative_mouse', on: true });
  });

  describe('sound', () => {
    const withSound = { ...backend, audioPlayback: (cb: unknown) => ({ ext: 'audio_playback', cb }) };
    const play = () => undefined;

    it("on (the default): the guest's sound comes to the console's player", () => {
      const r = recorder();
      sessionConfig(r.builder as any, withSound, { ...options, audio: play });
      expect(extensions(r.calls)).toContainEqual({ ext: 'audio_playback', cb: play });
    });

    it('off in the settings: the session asks the guest for no sound', () => {
      const r = recorder();
      sessionConfig(r.builder as any, withSound, { ...options, audio: play, settings: { ...builtInRdpSettings(), audio: false } });
      expect(extensions(r.calls)).not.toContainEqual(expect.objectContaining({ ext: 'audio_playback' }));
    });

    it('without a player (no Web Audio in this browser): no sound asked for', () => {
      const r = recorder();
      sessionConfig(r.builder as any, withSound, options);
      expect(extensions(r.calls)).not.toContainEqual(expect.objectContaining({ ext: 'audio_playback' }));
    });
  });

  it('the subprotocol is the one the guest bridge selects', () => {
    expect(RDP_PROTOCOL).toBe('rdcleanpath.hangar.magesgate.com');
  });
});

/** What the fake <iron-remote-desktop> was asked, in order. */
let uiCalls: unknown[][] = [];
/** What IronRDP's session extensions answer (invokeExtension), by extension. */
let extensionAnswer: (ext: { ext: string }) => unknown = () => undefined;
/** IronRDP throws on resize (its session is gone). */
let resizeThrows = false;

/** IronRDP's element as far as the console sees it: an open shadow root with the desktop's canvas. */
if (!customElements.get('iron-remote-desktop')) {
  customElements.define(
    'iron-remote-desktop',
    class extends HTMLElement {
      connectedCallback() {
        const canvas = document.createElement('canvas');
        canvas.width = 800;
        canvas.height = 600;
        this.attachShadow({ mode: 'open' }).appendChild(canvas);
        const record =
          (name: string) =>
          (...args: unknown[]) =>
            void uiCalls.push([name, ...args]);
        const builder: Record<string, unknown> = {};
        for (const m of ['withDestination', 'withProxyAddress', 'withWebSocketProtocols', 'withAuthToken', 'withUsername', 'withPassword', 'withDesktopSize', 'withExtension']) {
          builder[m] = () => builder;
        }
        builder.build = () => ({});
        const ui = {
          configBuilder: () => builder,
          connect: async () => {
            // The session opens at the size asked for.
            canvas.width = 1280;
            canvas.height = 800;
            return { initialDesktopSize: { width: 1280, height: 800 }, run: () => new Promise(() => undefined) };
          },
          setVisibility: record('setVisibility'),
          setScale: record('setScale'),
          resize: (...args: unknown[]) => {
            if (resizeThrows) throw new Error('null pointer passed to rust');
            uiCalls.push(['resize', ...args]);
          },
          ctrlAltDel: record('ctrlAltDel'),
          shutdown: record('shutdown'),
          invokeExtension: (ext: { ext: string }) => {
            uiCalls.push(['invokeExtension', ext]);
            return extensionAnswer(ext);
          },
        };
        setTimeout(() => this.dispatchEvent(new CustomEvent('ready', { detail: { irgUserInteraction: ui } })));
      }
    }
  );
}

const ironrdp: IronRdp = {
  backend: {
    init: async () => undefined,
    Backend: {},
    // Hangar's patches relative-mouse and server-input-flags.
    relativeMouseMove: (dx: number, dy: number) => ({ ext: 'relative_mouse_event', dx, dy }),
    relativeMouseButton: (button: number, pressed: boolean) => ({ ext: 'relative_mouse_event', button, pressed }),
    serverInputFlags: () => ({ ext: 'server_input_flags' }),
    // Patch graphics-codecs.
    graphicsCodecs: () => ({ ext: 'graphics_codecs' }),
    // Patch video-stats.
    videoStats: (on: boolean) => ({ ext: 'video_stats', on }),
    driveReply: (reply: unknown) => ({ ext: 'drive_reply', reply }),
  },
};
/** Mutation observers report after the current task's microtasks. */
const settle = () => new Promise(r => setTimeout(r));

async function connected() {
  uiCalls = [];
  resizeThrows = false;
  extensionAnswer = () => undefined;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const sizes: { width: number; height: number }[] = [];
  const desktop = await mountRemoteDesktop(host, ironrdp, { onDesktopSize: s => sizes.push(s) });
  await desktop.connect(options);
  await settle();
  const canvas = host.querySelector('iron-remote-desktop')!.shadowRoot!.querySelector('canvas')!;
  uiCalls = [];
  return { desktop, canvas, sizes };
}

describe('the remote desktop following the console', () => {
  it('asks the guest for a desktop through Display Control, the picture kept fitted to the console', async () => {
    const { desktop } = await connected();
    desktop.resize({ width: 3200, height: 1800, scale: 200 });
    // IronRDP's element sizes its picture at the requested size in CSS pixels: fitted again at once.
    expect(uiCalls).toEqual([
      ['resize', 3200, 1800, 200],
      ['setScale', 1],
    ]);
  });

  it('fits the picture to the console again when asked (the console changed size)', async () => {
    const { desktop } = await connected();
    desktop.fit();
    expect(uiCalls).toEqual([['setScale', 1]]);
  });

  it('when the guest takes a new desktop size: the picture is fitted again and the console told', async () => {
    const { canvas, sizes } = await connected();
    sizes.length = 0;
    canvas.width = 3200;
    canvas.height = 1800;
    await settle();
    expect(sizes).toEqual([{ width: 3200, height: 1800 }]);
    expect(uiCalls).toEqual([['setScale', 1]]);
  });

  it('stops watching once removed', async () => {
    const { desktop, canvas, sizes } = await connected();
    sizes.length = 0;
    desktop.dispose();
    canvas.width = 1920;
    await settle();
    expect(sizes).toEqual([]);
  });

  it('a request IronRDP cannot take does not break the console', async () => {
    const { desktop } = await connected();
    resizeThrows = true;
    expect(() => desktop.resize({ width: 1024, height: 768, scale: 100 })).not.toThrow();
  });
});

/** A connected desktop whose 1920×1080 picture is shown at 960×540 from (100, 50); `moves` is what IronRDP's
 * mousemove handler (getMousePos in iron-remote-desktop.svelte) makes of the console's moves. */
async function pictured() {
  const { desktop, canvas } = await connected();
  canvas.width = 1920;
  canvas.height = 1080;
  canvas.getBoundingClientRect = () => ({ left: 100, top: 50, width: 960, height: 540, right: 1060, bottom: 590, x: 100, y: 50, toJSON: () => '' });
  const moves: [number, number][] = [];
  canvas.addEventListener('mousemove', e => {
    const r = canvas.getBoundingClientRect();
    moves.push([Math.round((e.clientX - r.left) * (canvas.width / r.width)), Math.round((e.clientY - r.top) * (canvas.height / r.height))]);
  });
  const el = canvas.getRootNode() instanceof ShadowRoot ? ((canvas.getRootNode() as ShadowRoot).host as HTMLElement) : null;
  return { desktop, canvas, el: el!, moves };
}

describe("the remote desktop's picture and pointer", () => {
  it('knows its pixels and where it is shown, and moves the VM pointer to a desktop pixel through IronRDP', async () => {
    const { desktop, moves } = await pictured();
    expect(desktop.geometry()).toEqual({ desktop: { width: 1920, height: 1080 }, shown: { left: 100, top: 50, width: 960, height: 540 } });
    desktop.moveMouse(0, 0);
    desktop.moveMouse(1919, 1079);
    desktop.moveMouse(961, 3);
    expect(moves).toEqual([
      [0, 0],
      [1919, 1079],
      [961, 3],
    ]);
    desktop.dispose();
  });

  it('captures the mouse with Pointer Lock on the picture, the raw movement where the browser has it', async () => {
    const { desktop, canvas, el } = await pictured();
    const asked: unknown[] = [];
    canvas.requestPointerLock = function (this: HTMLCanvasElement, o?: { unadjustedMovement?: boolean }) {
      // As the browser's: a method of the element.
      if (this !== canvas) throw new TypeError('Illegal invocation');
      asked.push(o);
      if (o?.unadjustedMovement) return Promise.reject(new DOMException('no raw input', 'NotSupportedError'));
      Object.defineProperty(document, 'pointerLockElement', { value: el, configurable: true });
      return Promise.resolve();
    } as typeof canvas.requestPointerLock;
    expect(desktop.pointerLocked()).toBe(false);
    await desktop.lockPointer({ unadjustedMovement: true });
    expect(asked).toEqual([{ unadjustedMovement: true }, undefined]);
    expect(desktop.pointerLocked()).toBe(true);
    Object.defineProperty(document, 'pointerLockElement', { value: null, configurable: true });
    desktop.dispose();
  });

  it("reports the VM pointer's CSS cursor now and when IronRDP changes it", async () => {
    const { desktop, canvas } = await pictured();
    canvas.style.cursor = 'default';
    const seen: string[] = [];
    const stop = desktop.watchPointer(css => seen.push(css));
    canvas.style.cursor = 'none';
    await settle();
    stop();
    canvas.style.cursor = 'default';
    await settle();
    expect(seen).toEqual(['default', 'none']);
    desktop.dispose();
  });
});

describe("the remote desktop's relative mouse (Hangar's IronRDP patches relative-mouse and server-input-flags)", () => {
  it("reads the guest's input flags from the running session", async () => {
    const { desktop } = await connected();
    extensionAnswer = ext => (ext.ext === 'server_input_flags' ? 0x0089 : undefined);
    expect(desktop.serverInputFlags()).toBe(0x0089);
    expect(uiCalls).toEqual([['invokeExtension', { ext: 'server_input_flags' }]]);
  });

  it('knows no flags without a session answer or without the patch', async () => {
    const { desktop } = await connected();
    expect(desktop.serverInputFlags()).toBeNull();
    extensionAnswer = () => {
      throw new Error('unknown extension: server_input_flags');
    };
    expect(desktop.serverInputFlags()).toBeNull();
  });

  it('sends relative moves and buttons, and says whether the session sent them', async () => {
    const { desktop } = await connected();
    extensionAnswer = () => true;
    expect(desktop.moveMouseBy(12, -7)).toBe(true);
    expect(desktop.relativeButton(2, true)).toBe(true);
    expect(uiCalls).toEqual([
      ['invokeExtension', { ext: 'relative_mouse_event', dx: 12, dy: -7 }],
      ['invokeExtension', { ext: 'relative_mouse_event', button: 2, pressed: true }],
    ]);
    // The session drops what the guest's flags leave out (patch server-input-flags), or it is gone.
    extensionAnswer = () => false;
    expect(desktop.moveMouseBy(1, 1)).toBe(false);
    extensionAnswer = () => {
      throw new Error('session closed');
    };
    expect(desktop.relativeButton(0, false)).toBe(false);
  });
});

describe("the shared folder's replies", () => {
  it('go to the running session; a reply IronRDP does not take is reported, not thrown', async () => {
    const { desktop } = await connected();
    // IronRDP's drive_reply answers nothing (or null) once it took the reply.
    expect(desktop.driveReply({ id: 7, status: 0 } as any)).toBe(true);
    expect(uiCalls).toEqual([['invokeExtension', { ext: 'drive_reply', reply: { id: 7, status: 0 } }]]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    extensionAnswer = () => {
      throw new Error('drive_reply: invalid reply');
    };
    expect(desktop.driveReply({ id: 8, status: 0 } as any)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('are not taken by a build without drives', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const backend = { ...ironrdp.backend };
    delete backend.driveReply;
    const desktop = await mountRemoteDesktop(host, { backend } as IronRdp);
    expect(desktop.driveReply({ id: 1, status: 0 } as any)).toBe(false);
    desktop.dispose();
  });
});

describe("how fast the video is shown (Hangar's IronRDP patch video-stats)", () => {
  it('measures the running session, and reads what it measured', async () => {
    const { desktop } = await connected();
    const asked: unknown[] = [];
    const report = { seconds: 1, received: 30 };
    extensionAnswer = ext => {
      asked.push(ext);
      return (ext as { on?: boolean }).on ? report : null;
    };
    expect(desktop.videoStats(true)).toEqual(report);
    expect(desktop.videoStats(false)).toBeNull();
    expect(asked).toEqual([
      { ext: 'video_stats', on: true },
      { ext: 'video_stats', on: false },
    ]);
  });

  it('knows nothing without a session or the patch', async () => {
    const { desktop } = await connected();
    extensionAnswer = () => {
      throw new Error('unknown extension: video_stats');
    };
    expect(desktop.videoStats(true)).toBeNull();
  });
});

describe("the graphics the guest confirmed (Hangar's IronRDP patch graphics-codecs)", () => {
  it('reads the confirmed set and the updates by codec from the running session', async () => {
    const { desktop } = await connected();
    const report = { version: '10.7', avc420: true, avc444: true, updates: { avc420: 5 } };
    extensionAnswer = ext => (ext.ext === 'graphics_codecs' ? report : undefined);
    expect(desktop.graphicsCodecs()).toEqual(report);
  });

  it('knows none before the guest confirms a set, without a session or without the patch', async () => {
    const { desktop } = await connected();
    extensionAnswer = () => null;
    expect(desktop.graphicsCodecs()).toBeNull();
    extensionAnswer = () => undefined;
    expect(desktop.graphicsCodecs()).toBeNull();
    extensionAnswer = () => {
      throw new Error('unknown extension: graphics_codecs');
    };
    expect(desktop.graphicsCodecs()).toBeNull();
  });
});

describe("the session's file transfer", () => {
  class Provider {
    constructor(readonly options: unknown) {}
  }
  const storage = { name: 'hangar', createWriteHandle: async () => ({}) as any, dispose: async () => undefined };

  it("with the setting on, IronRDP gets a provider writing to the console's storage before it connects", () => {
    const enabled: unknown[] = [];
    const p = enableFiles({ enableFileTransfer: x => enabled.push(x) }, { RdpFileTransferProvider: Provider }, true, { storage });
    expect(p).toBeInstanceOf(Provider);
    expect((p as unknown as Provider).options).toEqual({ storageBackend: storage });
    expect(enabled).toEqual([p]);
  });

  it('none with the setting off, or in a build without it', () => {
    const enabled: unknown[] = [];
    const ui = { enableFileTransfer: (x: unknown) => enabled.push(x) };
    expect(enableFiles(ui, { RdpFileTransferProvider: Provider }, false, { storage })).toBeNull();
    expect(enableFiles(ui, {}, true, { storage })).toBeNull();
    expect(enableFiles({}, { RdpFileTransferProvider: Provider }, true, { storage })).toBeNull();
    expect(enableFiles(ui, { RdpFileTransferProvider: Provider }, true, undefined)).toBeNull();
    expect(enabled).toEqual([]);
  });
});
