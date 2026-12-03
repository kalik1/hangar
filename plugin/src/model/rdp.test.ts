import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { A_RDP, A_RDP_DEFAULTS, A_RDP_PORT, parseRdpMode, parseRdpPort, portFieldError, rdpPatch, rdpSettings } from './rdp';
import { VM, VMI } from './types';

// The guest bridge decides with the same rule (bridge/internal/rdp/settings.go):
// both read these cases.
interface Case {
  name: string;
  vm: { annotations?: Record<string, string>; labels?: Record<string, string>; preference?: string };
  noVM?: boolean;
  guestOSInfo?: Record<string, string>;
  want: { mode: string; windows: boolean; enabled: boolean; port: number };
}

const vectors = JSON.parse(fs.readFileSync(path.resolve('..', 'bridge', 'internal', 'rdp', 'testdata', 'settings.json'), 'utf8')) as {
  cases: Case[];
};

function objects(c: Case): [VM | null, VMI | null] {
  const vm: VM | null = c.noVM
    ? null
    : {
        metadata: { name: 'vm', namespace: 'vms', annotations: c.vm.annotations, labels: c.vm.labels },
        spec: c.vm.preference ? { preference: { name: c.vm.preference } } : {},
      };
  const vmi: VMI | null = c.guestOSInfo ? { metadata: { name: 'vm', namespace: 'vms' }, status: { guestOSInfo: c.guestOSInfo } } : null;
  return [vm, vmi];
}

describe("a VM's RDP settings, as the guest bridge reads them", () => {
  it('has cases', () => expect(vectors.cases.length).toBeGreaterThan(20));
  for (const c of vectors.cases) {
    it(c.name, () => {
      const [vm, vmi] = objects(c);
      expect(rdpSettings(vm, vmi)).toEqual(c.want);
    });
  }
});

describe('the RDP annotations', () => {
  it('reads the mode: auto, on, off; anything else is auto', () => {
    expect(parseRdpMode(undefined)).toBe('auto');
    expect(parseRdpMode('OFF')).toBe('off');
    expect(parseRdpMode('enabled')).toBe('auto');
  });

  it('reads the port: 1 to 65535, else 3389', () => {
    expect(parseRdpPort(undefined)).toBe(3389);
    expect(parseRdpPort('1')).toBe(1);
    expect(parseRdpPort('65535')).toBe(65535);
    expect(parseRdpPort('65536')).toBe(3389);
    expect(parseRdpPort('0')).toBe(3389);
    expect(parseRdpPort('3e3')).toBe(3389);
  });

  it('says what is wrong with a typed port', () => {
    expect(portFieldError('3390')).toBeUndefined();
    expect(portFieldError(' 3390 ')).toBeUndefined();
    expect(portFieldError('')).toBeUndefined(); // the default
    expect(portFieldError('0')).toBe('A port from 1 to 65535');
    expect(portFieldError('70000')).toBe('A port from 1 to 65535');
    expect(portFieldError('rdp')).toBe('A port from 1 to 65535');
  });

  it('writes the defaults as no annotation', () => {
    expect(rdpPatch('auto', 3389)).toEqual({ metadata: { annotations: { [A_RDP]: null, [A_RDP_PORT]: null } } });
    expect(rdpPatch('on', 3390)).toEqual({ metadata: { annotations: { [A_RDP]: 'on', [A_RDP_PORT]: '3390' } } });
    expect(rdpPatch('off', 3389)).toEqual({ metadata: { annotations: { [A_RDP]: 'off', [A_RDP_PORT]: null } } });
  });

  it("writes the console defaults only when given: null removes them, undefined leaves them", () => {
    expect(A_RDP_DEFAULTS).toBe('hangar.magesgate.com/rdp-defaults');
    expect(rdpPatch('on', 3389, '{"h264":false}')).toEqual({
      metadata: { annotations: { [A_RDP]: 'on', [A_RDP_PORT]: null, [A_RDP_DEFAULTS]: '{"h264":false}' } },
    });
    expect(rdpPatch('auto', 3389, null)).toEqual({ metadata: { annotations: { [A_RDP]: null, [A_RDP_PORT]: null, [A_RDP_DEFAULTS]: null } } });
    expect(rdpPatch('auto', 3389).metadata.annotations).not.toHaveProperty(A_RDP_DEFAULTS);
  });
});
