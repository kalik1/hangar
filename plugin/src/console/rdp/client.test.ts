import { describe, expect, it } from 'vitest';
import { builtInRdpSettings } from '../../model/rdpOptions';
import type { IronRdp } from '../ironrdp';
import { mountRemoteDesktop, RDP_PROTOCOL, sessionConfig } from './client';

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
};

const options = {
  url: 'wss://headlamp.example/clusters/main/apis/subresources.hangar.magesgate.com/v1alpha1/namespaces/demo/virtualmachineinstances/win11/rdp',
  protocols: ['base64.binary.k8s.io', RDP_PROTOCOL],
  destination: 'win11',
  username: 'CORP\\alice',
  password: 's3cret',
  desktopSize: { width: 1280, height: 800 },
  settings: builtInRdpSettings(),
};

const extensions = (calls: [string, unknown][]) => calls.filter(([m]) => m === 'withExtension').map(([, v]) => v);

describe('the IronRDP session configuration', () => {
  it("goes to the guest bridge through Headlamp, as the user, at a fixed size, asking for H.264", () => {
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
    expect(extensions(r.calls)).toEqual([{ ext: 'gfx_h264', on: true }]);
  });

  it('with the H.264 setting off, asks for the other codecs only', () => {
    const r = recorder();
    sessionConfig(r.builder as any, backend, { ...options, settings: { ...builtInRdpSettings(), h264: false } });
    expect(extensions(r.calls)).toEqual([{ ext: 'gfx_h264', on: false }]);
  });

  it('works without H.264 in the build: IronRDP uses its other codecs', () => {
    const r = recorder();
    sessionConfig(r.builder as any, {}, options);
    expect(r.calls.some(([m]) => m === 'withExtension')).toBe(false);
  });

  it("tells the console where the VM moves its pointer, where the build has Hangar's pointer-position patch", () => {
    const moves: [number, number][] = [];
    const withPointer = { ...backend, pointerPosition: (cb: (x: number, y: number) => void) => ({ ext: 'pointer_position', cb }) };
    const r = recorder();
    sessionConfig(r.builder as any, withPointer, { ...options, onPointerPosition: (x, y) => moves.push([x, y]) });
    const ext = extensions(r.calls).find(e => (e as { ext: string }).ext === 'pointer_position') as { cb: (x: number, y: number) => void };
    ext.cb(960, 540);
    expect(moves).toEqual([[960, 540]]);
    // Without the patch, or without a listener, the configuration does not change.
    const plain = recorder();
    sessionConfig(plain.builder as any, backend, { ...options, onPointerPosition: () => undefined });
    expect(extensions(plain.calls)).toEqual([{ ext: 'gfx_h264', on: true }]);
    const none = recorder();
    sessionConfig(none.builder as any, withPointer, options);
    expect(extensions(none.calls)).toEqual([{ ext: 'gfx_h264', on: true }]);
  });

  it('the subprotocol is the one the guest bridge selects', () => {
    expect(RDP_PROTOCOL).toBe('rdcleanpath.hangar.magesgate.com');
  });
});

/**
 * IronRDP's element as far as the pointer goes: a 1920×1080 canvas in an
 * open shadow root, shown at 960×540 from (100, 50), whose mousemove
 * handler maps the point the way IronRDP's does.
 */
class FakeIronRemoteDesktop extends HTMLElement {
  moves: [number, number][] = [];
  connectedCallback() {
    const root = this.attachShadow({ mode: 'open' });
    const canvas = document.createElement('canvas');
    canvas.width = 1920;
    canvas.height = 1080;
    canvas.getBoundingClientRect = () => ({ left: 100, top: 50, width: 960, height: 540, right: 1060, bottom: 590, x: 100, y: 50, toJSON: () => '' });
    // IronRDP's getMousePos (web-client/iron-remote-desktop/src/iron-remote-desktop.svelte).
    canvas.addEventListener('mousemove', e => {
      const r = canvas.getBoundingClientRect();
      this.moves.push([Math.round((e.clientX - r.left) * (canvas.width / r.width)), Math.round((e.clientY - r.top) * (canvas.height / r.height))]);
    });
    root.appendChild(canvas);
    setTimeout(() => this.dispatchEvent(new CustomEvent('ready', { detail: { irgUserInteraction: {} } })));
  }
}
customElements.define('iron-remote-desktop', FakeIronRemoteDesktop);

const ironrdp: IronRdp = { backend: { init: async () => undefined, Backend: {} } };

async function mounted() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const desktop = await mountRemoteDesktop(host, ironrdp);
  const el = host.querySelector('iron-remote-desktop') as FakeIronRemoteDesktop;
  return { desktop, el, canvas: el.shadowRoot!.querySelector('canvas')!, done: () => host.remove() };
}

describe("the remote desktop's picture and pointer", () => {
  it('knows its pixels and where it is shown, and moves the VM pointer to a desktop pixel through IronRDP', async () => {
    const { desktop, el, done } = await mounted();
    expect(desktop.geometry()).toEqual({ desktop: { width: 1920, height: 1080 }, shown: { left: 100, top: 50, width: 960, height: 540 } });
    desktop.moveMouse(0, 0);
    desktop.moveMouse(1919, 1079);
    desktop.moveMouse(961, 3);
    expect(el.moves).toEqual([
      [0, 0],
      [1919, 1079],
      [961, 3],
    ]);
    done();
  });

  it('captures the mouse with Pointer Lock on the picture, the raw movement where the browser has it', async () => {
    const { desktop, el, canvas, done } = await mounted();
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
    done();
  });

  it("reports the VM pointer's CSS cursor now and when IronRDP changes it", async () => {
    const { desktop, canvas, done } = await mounted();
    canvas.style.cursor = 'default';
    const seen: string[] = [];
    const stop = desktop.watchPointer(css => seen.push(css));
    canvas.style.cursor = 'none';
    await new Promise(r => setTimeout(r));
    stop();
    canvas.style.cursor = 'default';
    await new Promise(r => setTimeout(r));
    expect(seen).toEqual(['default', 'none']);
    done();
  });
});
