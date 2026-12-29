import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { HangarData, useHangar } from '../../api/data';
import { cancelDiskMove, keepNewDisks } from '../../api/move';
import { PoolReading, useTopolvmPools } from '../../api/storage';
import { newDiskFromSpec, swapDisks } from '../../model/move';
import { Obj } from '../../model/types';
import { DiskMoveNotice, MoveDiskDialog, StuckMoveNotice,stuckMoveOf } from './MoveDiskDialog';

vi.mock('../../api/data', () => ({ useHangar: vi.fn() }));
vi.mock('../../api/move', () => ({ cancelDiskMove: vi.fn(), diskNames: vi.fn(), keepNewDisks: vi.fn(), moveDisks: vi.fn(), putOldDisksBack: vi.fn() }));
vi.mock('../../api/storage', () => ({ useTopolvmPools: vi.fn() }));
const placed = { hosts: [] as { host: string; rules: string[] }[] };
vi.mock('./useVmPlacement', () => ({ useVmPlacement: () => placed }));

const GiB = 2 ** 30;
const vm: Obj = {
  metadata: { name: 'win11', namespace: 'demo', uid: 'u1' },
  spec: { template: { spec: { domain: { devices: { disks: [{ name: 'disk' }] } }, volumes: [{ name: 'disk', dataVolume: { name: 'win11-disk' } }] } } },
  status: { printableStatus: 'Stopped' },
};
const pvc: Obj = {
  metadata: { name: 'win11-disk', namespace: 'demo' },
  spec: { storageClassName: 'ceph-cephfs', accessModes: ['ReadWriteMany'], resources: { requests: { storage: '32Gi' } } },
};
// What TopoLVM says it takes: ten times the pool.
const node: Obj = { metadata: { name: 'a', annotations: { 'capacity.topolvm.io/00default': String(119 * GiB), 'capacity.topolvm.io/default': String(119 * GiB) } } };

function cluster(dvs: Obj[], of: Obj = vm, nodes: Obj[] = [node]) {
  const d = {
    vms: [of],
    nodes,
    pvcs: [pvc],
    dvs,
    storageClasses: [
      { metadata: { name: 'ceph-cephfs' }, provisioner: 'cephfs' },
      { metadata: { name: 'topolvm' }, provisioner: 'topolvm.io' },
    ],
    storageProfiles: [],
    snapshotClasses: [],
    kubevirt: null,
    idx: { vm: new Map([['demo/win11', of]]), vmi: new Map(), pvc: new Map([['demo/win11-disk', pvc]]), dv: new Map(), pv: new Map() },
  };
  vi.mocked(useHangar).mockReturnValue(d as unknown as HangarData);
}
const copy: Obj = { ...newDiskFromSpec(vm, 'win11-disk', 'win11-disk-nfs', { source: { pvc: {} }, storage: { storageClassName: 'nfs' } }, '2026-12-03T10:00:00Z'), status: { progress: '7%' } };

/** The dialog for the powered-off VM, its disk going to TopoLVM. */
function open(pools: Partial<PoolReading>, dvs: Obj[] = []) {
  vi.mocked(useTopolvmPools).mockReturnValue({ samples: [], loaded: true, ...pools });
  cluster(dvs);
  render(<MoveDiskDialog vm={vm} only="disk" onClose={() => undefined} />);
  return { text: screen.getByRole('dialog').textContent, disabled: (screen.getByRole('button', { name: 'Move disks' }) as HTMLButtonElement).disabled };
}

describe('moving the disk of a powered-off VM to a thin datastore', () => {
  it('refuses a copy larger than what the pool really has free', () => {
    const r = open({ samples: [{ node: 'a', deviceClass: 'default', thinSize: 11.9 * GiB, thinDataPercent: 0 }] });
    expect(r.text).toContain('The copy takes the full 32 GiB, and no host that accepts it has that much free: a has the most, 11.9 GiB.');
    expect(r.disabled).toBe(true);
  });

  it('says that the datastore is thin-provisioned when its pool cannot be read, and goes ahead', () => {
    const r = open({ unavailable: 'You may not read the TopoLVM metrics (pods/proxy).' });
    expect(r.text).toContain('topolvm is thin-provisioned: it accepts disks that do not fit. The copy takes the full 32 GiB');
    expect(r.text).not.toContain('pods/proxy');
    expect(r.disabled).toBe(false);
  });

  it('says that the VM cannot be powered on meanwhile, and starts no second move', () => {
    const r = open({ samples: [{ node: 'a', deviceClass: 'default', thinSize: 500 * GiB, thinDataPercent: 0 }] }, [copy]);
    expect(r.text).toContain('and cannot be powered on before');
    expect(r.text).toContain('Its disk is being copied to nfs (7%).');
    expect(r.disabled).toBe(true);
  });
});

describe('a datastore that only some hosts offer', () => {
  const other: Obj = { metadata: { name: 'b' } };
  const third: Obj = { metadata: { name: 'c', annotations: node.metadata.annotations } };
  const NO = ['Its placement rules (affinity) exclude this host'];
  const pool = (n: string, size: number) => ({ node: n, deviceClass: 'default', thinSize: size * GiB, thinDataPercent: 0 });
  const show = (nodes: Obj[], rules: Record<string, string[]>, samples: PoolReading['samples'] = []) => {
    placed.hosts = Object.entries(rules).map(([host, r]) => ({ host, rules: r }));
    vi.mocked(useTopolvmPools).mockReturnValue({ samples, loaded: true });
    cluster([], vm, nodes);
    render(<MoveDiskDialog vm={vm} only="disk" onClose={() => undefined} />);
    const text = screen.getByRole('dialog').textContent;
    const button = screen.getByRole('button', { name: 'Move disks' }) as HTMLButtonElement;
    fireEvent.mouseDown(screen.getByRole('combobox'));
    return { text, button, option: screen.getByRole('option', { name: /^topolvm/ }) };
  };
  afterEach(() => {
    placed.hosts = [];
  });

  it('is disabled with the reason, and not picked, when the VM may run on none of them', () => {
    const r = show([node, other], { a: NO, b: [] });
    expect(r.option.getAttribute('aria-disabled')).toBe('true');
    expect(r.option.textContent).toContain('No host that this VM may run on offers it');
    expect(r.button.disabled).toBe(true);
    expect(screen.getByRole('option', { name: /^ceph-cephfs/ }).getAttribute('aria-disabled')).toBeNull();
  });

  it('stays, and says which hosts, when the VM may run on some of them', () => {
    const r = show([node, other], { a: [], b: [] }, [pool('a', 500)]);
    expect(r.option.getAttribute('aria-disabled')).toBeNull();
    expect(r.option.textContent).toContain('Of the hosts that this VM may run on, only a offers it');
    expect(r.text).toContain('topolvm: of the hosts that this VM may run on, only a offers it.');
    expect(r.button.disabled).toBe(false);
  });

  it('counts only the room of the hosts that the VM may run on', () => {
    const r = show([node, other, third], { a: [], b: [], c: NO }, [pool('a', 11.9), pool('c', 500)]);
    expect(r.text).toContain('no host that accepts it has that much free: a has the most, 11.9 GiB.');
    expect(r.button.disabled).toBe(true);
  });

  it('is not disabled while the hosts are not known', () => {
    expect(show([node, other], {}).option.getAttribute('aria-disabled')).toBeNull();
  });
});

describe('the page of a VM whose disk is being copied', () => {
  const notice = (dvs: Obj[], printableStatus = 'Stopped') => {
    const of = { ...vm, status: { printableStatus } };
    cluster(dvs, of);
    return render(<DiskMoveNotice vm={of} />).container.textContent;
  };

  it('says so, and cancels the move whoever started it', () => {
    expect(notice([])).toBe('');
    expect(notice([copy])).toContain('Its disk is being copied to nfs (7%). The VM can be powered on once the move is over or cancelled.');
    vi.mocked(cancelDiskMove).mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the move' }));
    expect(cancelDiskMove).toHaveBeenCalledWith(expect.objectContaining({ metadata: vm.metadata }), [copy]);
  });

  it('says what goes on when the VM was started outside Hangar', () => {
    expect(notice([copy], 'Paused')).toContain('The VM was started during a disk move.');
  });
});

describe('the page of a VM that restarted during a live disk move', () => {
  it('offers the old disk, and to keep the new one', () => {
    const on = { metadata: { name: 'win11', uid: 'i1' } };
    const switched = swapDisks(vm, [{ move: { volume: 'disk', claim: 'win11-disk', datastore: 'nfs', sizeBytes: 1 }, newName: 'win11-disk-nfs', spec: {} }], true, on);
    const d = { idx: { vmi: new Map([['demo/win11', { metadata: { name: 'win11', uid: 'i2' }, status: { phase: 'Running' } }]]), migrations: new Map() } } as unknown as HangarData;
    const stuck = stuckMoveOf(switched, d)!;
    vi.mocked(useHangar).mockReturnValue(d);
    vi.mocked(keepNewDisks).mockResolvedValue(undefined);
    const text = render(<StuckMoveNotice vm={switched} stuck={stuck} />).container.textContent;
    expect(text).toContain('The new disk may be empty.');
    expect(text).toContain('The old disk is kept (win11-disk): if the VM does not start or misses data, put it back.');
    screen.getByRole('button', { name: 'Put the old disk back…' });
    fireEvent.click(screen.getByRole('button', { name: 'Keep the new disk' }));
    expect(keepNewDisks).toHaveBeenCalledWith(switched, stuck);
  });
});
