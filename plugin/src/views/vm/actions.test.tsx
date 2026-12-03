import { describe, expect, it, vi } from 'vitest';
import { HangarData } from '../../api/data';
import { linuxVm, linuxVmi } from '../../model/guestinfo.fixture';
import { newDiskFromSpec } from '../../model/move';
import { Obj } from '../../model/types';
import { vmActions } from './actions';

vi.mock('../../api/actions', () => ({ deletionStuckOrphaning: () => false }));
vi.mock('../../api/data', () => ({ useHangar: vi.fn() }));
vi.mock('../../api/permissions', () => ({ ALL_PERMS: { power: true, edit: true, remove: true, migrate: true }, NOT_ALLOWED: 'Your role does not allow this', useVmPerms: vi.fn() }));
vi.mock('./CloneDialog', () => ({ CloneDialog: () => null }));
vi.mock('./MigrateDialog', () => ({ MigrateDialog: () => null }));
vi.mock('./MoveDiskDialog', () => ({ confirmPutOldDisksBack: vi.fn(), MoveDiskDialog: () => null, stuckMoveOf: () => null }));
vi.mock('./hooks', () => ({ useOpenConsole: vi.fn(), useTakeSnapshot: vi.fn() }));
// The real kinds, without the console components (they watch the cluster).
vi.mock('../../console', async () => ({ ...(await import('../../console/kinds')), useConsoleAccess: vi.fn() }));

const vm = linuxVm() as Obj;
// RDP: automatic, so off for this Linux guest; on when switched on.
const rdpOn = { ...vm, metadata: { ...vm.metadata, annotations: { ...vm.metadata.annotations, 'hangar.magesgate.com/rdp': 'on' } } } as Obj;
const data = (vmi?: Obj, dvs: Obj[] = []) =>
  ({
    dvs,
    idx: { vmi: new Map(vmi ? [[`${vm.metadata.namespace}/${vm.metadata.name}`, vmi]] : []), migrations: new Map() },
    nodes: [],
    has: { snapshots: true },
  }) as unknown as HangarData;

const consoles = (acts: ReturnType<typeof vmActions>) =>
  acts.filter(a => a.group === 'console').map(a => ({ id: a.id, label: a.label, icon: a.icon, enabled: a.enabled, why: a.why }));

describe('VM actions: consoles', () => {
  it('opens each console kind of a running VM', () => {
    const openConsole = vi.fn();
    const acts = vmActions(rdpOn, data(linuxVmi() as Obj), () => undefined, { openConsole });
    expect(consoles(acts)).toEqual([
      { id: 'console', label: 'Open console', icon: 'mdi:monitor', enabled: true, why: 'The VM is not running' },
      { id: 'serial', label: 'Open serial console', icon: 'mdi:console-line', enabled: true, why: 'The VM is not running' },
      { id: 'rdp', label: 'Open remote desktop', icon: 'mdi:remote-desktop', enabled: true, why: 'The VM is not running' },
    ]);
    acts.find(a => a.id === 'serial')?.run();
    expect(openConsole).toHaveBeenCalledWith(rdpOn, 'serial');
    acts.find(a => a.id === 'rdp')?.run();
    expect(openConsole).toHaveBeenCalledWith(rdpOn, 'rdp');
  });

  it('offers no remote desktop for a VM that has RDP off (a Linux guest, until it is switched on)', () => {
    const acts = vmActions(vm, data(linuxVmi() as Obj), () => undefined, { openConsole: vi.fn() });
    expect(consoles(acts).map(a => a.id)).toEqual(['console', 'serial']);
  });

  it('offers no remote desktop in a cluster that does not serve it (no guest bridge)', async () => {
    const { CONSOLE_KINDS } = await import('../../console/kinds');
    const acts = vmActions(rdpOn, data(linuxVmi() as Obj), () => undefined, { openConsole: vi.fn(), kinds: CONSOLE_KINDS.filter(k => k.id !== 'rdp') });
    expect(consoles(acts).map(a => a.id)).toEqual(['console', 'serial']);
  });

  it('disables the consoles of a VM that is not running', () => {
    const acts = vmActions(rdpOn, data(), () => undefined, { openConsole: vi.fn() });
    expect(consoles(acts).map(a => a.enabled)).toEqual([false, false, false]);
  });

  it('disables each console kind the role does not allow, and says why', () => {
    const acts = vmActions(rdpOn, data(linuxVmi() as Obj), () => undefined, { openConsole: vi.fn(), consoles: { vnc: true, serial: false, rdp: false } });
    expect(consoles(acts).map(a => [a.id, a.enabled, a.enabled ? undefined : a.why])).toEqual([
      ['console', true, undefined],
      ['serial', false, 'Your role does not allow this'],
      ['rdp', false, 'Your role does not allow this'],
    ]);
  });
});

describe('VM actions: power', () => {
  const start = (...dvs: Obj[]) => {
    const a = vmActions({ ...vm, status: { printableStatus: 'Stopped' } } as Obj, data(undefined, dvs), () => undefined).find(x => x.id === 'start');
    return { enabled: a?.enabled, why: a?.why };
  };

  it('a VM whose disk is being copied cannot be powered on, with the progress', () => {
    expect(start()).toEqual({ enabled: true, why: undefined });
    const copy = newDiskFromSpec(vm, 'root', 'root-nfs', { source: { pvc: { name: 'root' } }, storage: { storageClassName: 'nfs' } }, '2026-12-03T10:00:00Z');
    expect(start({ ...copy, status: { phase: 'CloneInProgress', progress: '40.2%' } })).toEqual({
      enabled: false,
      why: 'Its disk is being copied to nfs (40%). The VM can be powered on once the move is over or cancelled.',
    });
  });
});
