import { describe, expect, it } from 'vitest';
import { builtInRdpSettings } from '../../model/rdpOptions';
import { RDP_PROTOCOL, sessionConfig, SHARED_FOLDER_DEVICE_ID } from './client';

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
      expect(extensions(r.calls)).toEqual([
        { ext: 'gfx_h264', on: true },
        { ext: 'drives', list: [{ deviceId: SHARED_FOLDER_DEVICE_ID, name: 'Hangar' }] },
        { ext: 'drive_request_callback', cb: request },
      ]);
    });

    it('announces none with the setting off (the default), in a browser that cannot share one, or a build without drives', () => {
      const cases = [
        sessionConfig(recorder().builder as any, withDrives, { ...options, drive: { name: 'Hangar', request } }),
        sessionConfig(recorder().builder as any, withDrives, { ...options, settings: on }),
        sessionConfig(recorder().builder as any, backend, { ...options, settings: on, drive: { name: 'Hangar', request } }),
      ] as { built: [string, unknown][] }[];
      for (const c of cases) expect(extensions(c.built)).toEqual([{ ext: 'gfx_h264', on: true }]);
    });
  });

  it('the subprotocol is the one the guest bridge selects', () => {
    expect(RDP_PROTOCOL).toBe('rdcleanpath.hangar.magesgate.com');
  });
});
