import { describe, expect, it } from 'vitest';
import { builtInRdpSettings } from '../../model/rdpOptions';
import type { IronRdp } from '../ironrdp';
import { mountRemoteDesktop, RDP_PROTOCOL, sessionConfig, SHARED_FOLDER_DEVICE_ID } from './client';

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
      sessionConfig(r.builder as any, withDrives, { ...options, settings: on, drive: { name: 'Hangar', request } });
      expect(extensions(r.calls)).toContainEqual({ ext: 'drives', list: [{ deviceId: SHARED_FOLDER_DEVICE_ID, name: 'Hangar' }] });
      expect(extensions(r.calls)).toContainEqual({ ext: 'drive_request_callback', cb: request });
    });

    it('announces none with the setting off (the default), in a browser that cannot share one, or a build without drives', () => {
      const cases = [
        sessionConfig(recorder().builder as any, withDrives, { ...options, drive: { name: 'Hangar', request } }),
        sessionConfig(recorder().builder as any, withDrives, { ...options, settings: on }),
        sessionConfig(recorder().builder as any, backend, { ...options, settings: on, drive: { name: 'Hangar', request } }),
      ] as { built: [string, unknown][] }[];
      for (const c of cases) {
        expect(extensions(c.built)).not.toContainEqual(expect.objectContaining({ ext: 'drives' }));
        expect(extensions(c.built)).not.toContainEqual(expect.objectContaining({ ext: 'drive_request_callback' }));
      }
    });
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
        };
        setTimeout(() => this.dispatchEvent(new CustomEvent('ready', { detail: { irgUserInteraction: ui } })));
      }
    }
  );
}

const ironrdp: IronRdp = { backend: { init: async () => undefined, Backend: {} } };
/** Mutation observers report after the current task's microtasks. */
const settle = () => new Promise(r => setTimeout(r));

async function connected() {
  uiCalls = [];
  resizeThrows = false;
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
