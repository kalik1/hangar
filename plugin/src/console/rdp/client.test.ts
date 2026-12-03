import { describe, expect, it } from 'vitest';
import { builtInRdpSettings } from '../../model/rdpOptions';
import { enableFiles, RDP_PROTOCOL, sessionConfig } from './client';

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

  it('the subprotocol is the one the guest bridge selects', () => {
    expect(RDP_PROTOCOL).toBe('rdcleanpath.hangar.magesgate.com');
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
