import { describe, expect, it } from 'vitest';
import { Obj } from '../../model/types';
import { probeFailure, rdpAvailability, RdpCheck, rdpOffered,RdpProbe } from './availability';

const vm = (annotations: Record<string, string> = {}): Obj => ({ metadata: { name: 'win-01', namespace: 'vms', uid: 'u1', annotations } });
const windows = (): Obj => vm({ 'hangar.magesgate.com/os': 'windows' });
const linuxOn = (): Obj => vm({ 'hangar.magesgate.com/rdp': 'on', 'hangar.magesgate.com/os': 'fedora' });
const running: Obj = { metadata: { name: 'win-01', namespace: 'vms', uid: 'i1' }, status: { phase: 'Running' } };

const probe = (p: Partial<RdpProbe>): RdpCheck => ({
  kind: 'answer',
  probe: { available: false, reason: 'ok', port: 3389, protocols: [], nla: false, checkedAt: '2026-12-03T10:00:00Z', ...p },
});

describe('remote desktop availability', () => {
  it('is off for a VM whose settings switch it off, with a link to them, before any check', () => {
    const a = rdpAvailability(vm({ 'hangar.magesgate.com/rdp': 'off', 'hangar.magesgate.com/os': 'windows' }), running, undefined);
    expect(a).toMatchObject({
      state: 'unavailable',
      title: 'Remote desktop is off for win-01',
      detail: expect.stringContaining('switched off in the VM’s settings'),
      action: { label: 'Open the RDP settings', configure: 'rdp' },
    });
  });

  it('is off for a guest that is not Windows until it is switched on', () => {
    const a = rdpAvailability(vm({ 'hangar.magesgate.com/os': 'fedora' }), running, undefined);
    expect(a).toMatchObject({ state: 'unavailable', detail: expect.stringContaining('for Windows guests only'), action: { configure: 'rdp' } });
  });

  it('is being checked until the first answer', () => {
    expect(rdpAvailability(windows(), running, undefined)).toMatchObject({ state: 'checking', title: 'Checking whether win-01 answers remote desktop' });
  });

  it('is available when the VM answers, saying where and how', () => {
    expect(rdpAvailability(windows(), running, probe({ available: true, reason: 'ok', address: '10.0.0.5', nla: true }))).toEqual({
      state: 'available',
      verified: true,
      note: 'Answers at 10.0.0.5:3389, with Network Level Authentication',
    });
    expect(rdpAvailability(linuxOn(), running, probe({ available: true, reason: 'ok', address: '10.0.0.6', port: 3390 }))).toEqual({
      state: 'available',
      verified: true,
      note: 'Answers at 10.0.0.6:3390',
    });
  });

  it('leaves a VM that does not run to the console, which offers to power it on', () => {
    expect(rdpAvailability(windows(), null, probe({ reason: 'not-running' }))).toEqual({ state: 'available', note: 'The VM is not running' });
  });

  it('explains each reason the VM does not answer, with a link to the settings', () => {
    const cases: [Partial<RdpProbe>, string, string][] = [
      [{ reason: 'no-address' }, 'win-01 has no network address yet', 'Wait until the guest has started'],
      [{ reason: 'refused', address: '10.0.0.5' }, 'Nothing answers on port 3389 of win-01', 'Remote Desktop may be off in Windows'],
      [{ reason: 'timeout', address: '10.0.0.5', port: 3390 }, 'win-01 does not answer on port 3390', 'firewall'],
      [{ reason: 'not-rdp', address: '10.0.0.5' }, 'Port 3389 of win-01 is not a remote desktop', 'not an RDP server Hangar can use'],
    ];
    for (const [p, title, detail] of cases) {
      expect(rdpAvailability(windows(), running, probe(p))).toMatchObject({
        state: 'unavailable',
        title,
        detail: expect.stringContaining(detail),
        action: { label: 'Open the RDP settings', configure: 'rdp' },
      });
    }
  });

  it('offers to turn on Remote Desktop where a Windows guest does not answer, and only there', () => {
    for (const reason of ['refused', 'timeout'] as const) {
      expect(rdpAvailability(windows(), running, probe({ reason }))).toMatchObject({ turnOnRemoteDesktop: true });
      expect(rdpAvailability(linuxOn(), running, probe({ reason }))).not.toHaveProperty('turnOnRemoteDesktop', true);
      expect(rdpAvailability(linuxOn(), running, probe({ reason }))).toMatchObject({ detail: expect.stringContaining('in the guest') });
    }
    for (const reason of ['no-address', 'not-rdp', 'disabled'] as const)
      expect(rdpAvailability(windows(), running, probe({ reason }))).not.toHaveProperty('turnOnRemoteDesktop', true);
  });

  it("follows the bridge when it has RDP off although the console's copy of the VM does not yet", () => {
    expect(rdpAvailability(windows(), running, probe({ reason: 'disabled' }))).toMatchObject({ state: 'unavailable', title: 'Remote desktop is off for win-01' });
  });

  it('needs the guest bridge', () => {
    expect(rdpAvailability(windows(), running, { kind: 'absent' })).toMatchObject({
      state: 'unavailable',
      title: 'Remote desktop needs Hangar’s guest bridge',
    });
    expect(rdpAvailability(windows(), running, { kind: 'absent' })).not.toHaveProperty('action');
    expect(rdpAvailability(windows(), running, { kind: 'unavailable' })).toMatchObject({ state: 'unavailable', title: 'The guest bridge does not answer' });
  });

  it("speaks a virtualizer's language: no Kubernetes words outside the Kubernetes switch", () => {
    const reasons: RdpProbe['reason'][] = ['ok', 'disabled', 'not-running', 'no-address', 'refused', 'timeout', 'not-rdp'];
    const checks: RdpCheck[] = [
      ...reasons.map(reason => probe({ reason, address: '10.0.0.5' })),
      { kind: 'absent' },
      { kind: 'unavailable' },
      { kind: 'forbidden' },
    ];
    for (const check of [undefined, ...checks]) {
      for (const v of [windows(), linuxOn(), vm({ 'hangar.magesgate.com/rdp': 'off', 'hangar.magesgate.com/os': 'windows' })]) {
        expect(JSON.stringify(rdpAvailability(v, running, check))).not.toMatch(/\bpods?\b|annotation|distribution\/|namespace|kubernetes|kubevirt/i);
      }
    }
  });

  it('does not stand in the way when it cannot check', () => {
    expect(rdpAvailability(windows(), running, { kind: 'forbidden' })).toEqual({
      state: 'available',
      note: 'Your role does not let Hangar check whether the VM answers remote desktop',
    });
    expect(rdpAvailability(windows(), running, { kind: 'error', message: 'boom' })).toEqual({
      state: 'available',
      note: 'Hangar could not check whether the VM answers remote desktop: boom',
    });
  });
});

describe("a failed rdpprobe call", () => {
  it('is the bridge missing, not answering, a role without it, or an error', () => {
    expect(probeFailure(404, 'the server could not find the requested resource')).toEqual({ kind: 'absent' });
    expect(probeFailure(503, 'service unavailable')).toEqual({ kind: 'unavailable' });
    expect(probeFailure(403, 'forbidden')).toEqual({ kind: 'forbidden' });
    expect(probeFailure(404, 'virtualmachines.kubevirt.io "win-01" not found')).toEqual({
      kind: 'error',
      message: 'virtualmachines.kubevirt.io "win-01" not found',
    });
    expect(probeFailure(undefined, 'network down')).toEqual({ kind: 'error', message: 'network down' });
  });
});

describe('the Actions menu', () => {
  it('offers the remote desktop of VMs that have it on', () => {
    expect(rdpOffered(windows(), null)).toBe(true);
    expect(rdpOffered(linuxOn(), null)).toBe(true);
    expect(rdpOffered(vm({ 'hangar.magesgate.com/os': 'fedora' }), null)).toBe(false);
  });
});
