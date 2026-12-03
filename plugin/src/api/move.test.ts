import { diskMoveHold, DiskMoveUntil, newDiskFromSpec, StuckDiskMove } from '../model/move';
import { tasks, UntilWorld } from '../model/tasks';
import { Obj } from '../model/types';
import { powerOn, setRunStrategy } from './actions';
import { advanceDiskMove, moveDisks, putOldDisksBack } from './move';

/** Every API call, in order; GETs answer from `objects`. */
const api: { calls: { method: string; path: string; body?: any }[]; objects: Map<string, Obj>; fail: Map<string, any> } = {
  calls: [],
  objects: new Map(),
  fail: new Map(),
};
const call = (method: string, path: string, body?: unknown) => {
  api.calls.push({ method, path, body });
  const f = api.fail.get(`${method} ${path}`);
  if (f) throw f;
};

// resources.ts needs Headlamp's runtime: the paths the calls use, as it writes them.
vi.mock('./resources', () => ({
  PATHS: {
    vm: (ns: string, name = '') => `/apis/kubevirt.io/v1/namespaces/${ns}/virtualmachines${name ? '/' + name : ''}`,
    vmSub: (ns: string, name: string, sub: string) => `/apis/subresources.kubevirt.io/v1/namespaces/${ns}/virtualmachines/${name}/${sub}`,
    vmi: (ns: string, name = '') => `/apis/kubevirt.io/v1/namespaces/${ns}/virtualmachineinstances${name ? '/' + name : ''}`,
    migrations: (ns: string, name = '') => `/apis/kubevirt.io/v1/namespaces/${ns}/virtualmachineinstancemigrations${name ? '/' + name : ''}`,
    dv: (ns: string, name = '') => `/apis/cdi.kubevirt.io/v1beta1/namespaces/${ns}/datavolumes${name ? '/' + name : ''}`,
    pvc: (ns: string, name = '') => `/api/v1/namespaces/${ns}/persistentvolumeclaims${name ? '/' + name : ''}`,
  },
}));
vi.mock('./client', () => ({
  errorText: (e: any) => e?.message ?? String(e),
  kreq: async (path: string, init: any = {}) => {
    call(init.method ?? 'GET', path, init.body);
    if (path === VMI_PATH && !api.objects.has(path)) throw Object.assign(new Error('no instance'), { status: 404 });
    return JSON.parse(JSON.stringify(api.objects.get(path) ?? {}));
  },
  kput: async (path: string, body: unknown) => call('PUT', path, body),
  kpost: async (path: string, body: unknown) => call('POST', path, body),
  kdelete: async (path: string) => call('DELETE', path),
  kmerge: async (path: string, body: unknown) => call('PATCH', path, body),
  kjsonpatch: async (path: string, body: unknown) => call('PATCH', path, body),
}));
vi.mock('./protection', () => ({ labelDisks: async () => undefined }));

const NS = 'production';
const VM_PATH = `/apis/kubevirt.io/v1/namespaces/${NS}/virtualmachines/web-01`;
const VMI_PATH = `/apis/kubevirt.io/v1/namespaces/${NS}/virtualmachineinstances/web-01`;
const SUB = (s: string) => `/apis/subresources.kubevirt.io/v1/namespaces/${NS}/virtualmachines/web-01/${s}`;
const DVS = `/apis/cdi.kubevirt.io/v1beta1/namespaces/${NS}/datavolumes`;

const vm = (): Obj => ({
  apiVersion: 'kubevirt.io/v1',
  kind: 'VirtualMachine',
  metadata: { name: 'web-01', namespace: NS, uid: 'u1', resourceVersion: '9' },
  spec: {
    runStrategy: 'Always',
    dataVolumeTemplates: [{ metadata: { name: 'web-01-rootdisk' }, spec: { source: { blank: {} } } }],
    template: { spec: { domain: { devices: { disks: [{ name: 'rootdisk', bootOrder: 1 }] } }, volumes: [{ name: 'rootdisk', dataVolume: { name: 'web-01-rootdisk' } }] } },
  },
});

/** The VM as KubeVirt leaves it when its instance went at that time. */
const stopped = (since = '2026-12-03T10:00:00Z'): Obj => {
  const v = vm();
  v.spec.runStrategy = 'Halted';
  v.status = { conditions: [{ type: 'Ready', status: 'False', reason: 'VMINotExists', lastTransitionTime: since }] };
  return v;
};

const world = (over: Partial<UntilWorld> = {}): UntilWorld => ({
  vmPower: () => ({ kind: 'off', label: 'Powered off' }),
  migration: () => null,
  dataVolume: () => null,
  snapshot: () => null,
  restore: () => null,
  hostVmCount: () => 0,
  ...over,
});

/** The task of the last moveDisks, and its stage. */
const lastTask = () => tasks.running().find(t => t.until?.type === 'diskMove')!;

beforeEach(() => {
  api.calls = [];
  api.objects = new Map([[VM_PATH, stopped()]]);
  api.fail = new Map();
  tasks.clearFinished();
  for (const t of tasks.running()) tasks.update(t.id, { status: 'done' });
  tasks.clearFinished();
});

describe('a disk move of a running VM that cannot move live', () => {
  const start = () =>
    moveDisks({
      vm: vm(),
      moves: [{ volume: 'rootdisk', claim: 'web-01-rootdisk', datastore: 'nfs', sizeBytes: 10 * 2 ** 30 }],
      live: false,
      restart: true,
      deleteOld: true,
      taken: new Set(['web-01-rootdisk']),
    });

  it('shuts the guest down first, and makes no copy of a disk in use', async () => {
    await start();
    expect(api.calls).toEqual([{ method: 'PUT', path: SUB('stop'), body: {} }]);
    expect(lastTask().until).toMatchObject({ stage: 'stop', restart: true, live: false });
  });

  const T0 = '2026-12-03T10:00:00Z';
  const T1 = '2026-12-03T11:00:00Z';
  /** The finished copy, with how the VM was off when it was made. */
  const ready = (mark: string | undefined = T0) => () => ({ metadata: { name: COPY, uid: 'd1', annotations: mark ? { 'hangar.magesgate.com/moving': mark } : {} }, status: { phase: 'Succeeded' } });

  it('copies once it is off, then swaps and starts it again on the copy', async () => {
    await start();
    const t = lastTask();
    api.calls = [];
    advanceDiskMove(t, world());
    await vi.waitFor(() => expect((lastTask().until as DiskMoveUntil).stage).toBe('copy'));
    expect(did()).toEqual([`GET ${VM_PATH}`, `GET ${VMI_PATH}`, `POST ${DVS}`]);
    expect(api.calls[2].body).toMatchObject({
      metadata: { name: COPY, annotations: { 'hangar.magesgate.com/moved-from': 'web-01-rootdisk', 'hangar.magesgate.com/moving': T0 }, ownerReferences: [{ uid: 'u1' }] },
      spec: { source: { pvc: { namespace: NS, name: 'web-01-rootdisk' } } },
    });

    api.calls = [];
    advanceDiskMove(lastTask(), world({ dataVolume: ready() }));
    await vi.waitFor(() => expect((lastTask().until as DiskMoveUntil).stage).toBe('cleanup'));
    expect(did()).toEqual([`GET ${VM_PATH}`, `GET ${VMI_PATH}`, `PUT ${VM_PATH}`, `PUT ${SUB('start')}`, `PATCH ${DVS}/${COPY}`]);
    const put = api.calls[2].body;
    expect(put.spec.template.spec.volumes).toEqual([{ name: 'rootdisk', dataVolume: { name: COPY } }]);
    expect(put.spec.updateVolumesStrategy).toBeUndefined();
    // A VM started between the check and the change refuses it.
    expect(put.metadata.resourceVersion).toBe('9');
    expect(api.calls[4].body).toEqual({ metadata: { annotations: { 'hangar.magesgate.com/moving': null } } });
  });

  it('waits for KubeVirt to say that the VM is off before it makes the copies', async () => {
    vi.useFakeTimers();
    try {
      await start();
      const stopping = stopped();
      stopping.status.conditions[0].reason = 'PodTerminating';
      api.objects.set(VM_PATH, stopping);
      api.calls = [];
      advanceDiskMove(lastTask(), world());
      await vi.advanceTimersByTimeAsync(1000);
      expect(did()).not.toContain(`POST ${DVS}`);
      api.objects.set(VM_PATH, stopped(T1));
      await vi.advanceTimersByTimeAsync(4000);
      expect(api.calls.find(c => c.method === 'POST')?.body.metadata.annotations['hangar.magesgate.com/moving']).toBe(T1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('copies that cannot be made leave the VM as it was', async () => {
    await start();
    const id = lastTask().id;
    api.calls = [];
    api.fail.set(`POST ${DVS}`, Object.assign(new Error('quota'), { status: 403 }));
    api.fail.set(`GET ${DVS}/${COPY}`, Object.assign(new Error('gone'), { status: 404 }));
    advanceDiskMove(lastTask(), world());
    await vi.waitFor(() => expect(task(id).message).toBe('The copy could not be made: quota. The VM starts again on its old disk.'));
    expect(did()).toContain(`PUT ${SUB('start')}`);
  });

  it.each([
    ['ran and stopped again, with no Hangar page open', () => stopped(T1), ready()],
    ['may have run: the copy does not say how it was off', () => stopped(T0), ready('')],
  ])('keeps its old disk when it %s', async (_, now, dataVolume) => {
    const id = await copying();
    api.objects.set(VM_PATH, now());
    advanceDiskMove(lastTask(), world({ dataVolume }));
    await vi.waitFor(() => expect(task(id).status).toBe('failed'));
    expect(did()).toEqual([`GET ${VM_PATH}`, `GET ${VMI_PATH}`, ...DELETED]);
    expect(task(id).message).toBe('The VM may have run since the copy started, and what it wrote then is not in the copy: move the disk again. The VM stays on its old disk.');
  });

  it('looks again when the VM changed while it was switching', async () => {
    const id = await copying();
    api.fail.set(`PUT ${VM_PATH}`, Object.assign(new Error('changed'), { status: 409 }));
    advanceDiskMove(lastTask(), world({ dataVolume: ready() }));
    await vi.waitFor(() => expect(did()).toContain(`PUT ${VM_PATH}`));
    await new Promise(r => setTimeout(r));
    expect(task(id).status).toBe('running');
    // It was started: the copy is out of date.
    api.objects.set(VMI_PATH, { metadata: { name: 'web-01', uid: 'i2' }, status: { phase: 'Scheduling' } });
    advanceDiskMove(lastTask(), world({ dataVolume: ready() }));
    await vi.waitFor(() => expect(task(id).status).toBe('failed'));
    expect(did().filter(c => c === `PUT ${VM_PATH}`)).toHaveLength(1);
  });

  const COPY = 'web-01-rootdisk-nfs';
  const PODS = `/api/v1/namespaces/${NS}/pods`;
  const copying = async () => {
    await start();
    const t = lastTask();
    tasks.update(t.id, { until: { ...(t.until as DiskMoveUntil), stage: 'copy' } });
    api.objects.set(`${DVS}/${COPY}`, { metadata: { name: COPY, uid: 'd1', annotations: { 'hangar.magesgate.com/moving': T0 } } });
    api.calls = [];
    return t.id;
  };
  const did = () => api.calls.map(c => `${c.method} ${c.path}`);
  const task = (id: string) => tasks.getSnapshot().find(t => t.id === id)!;
  const failing = () => ({ metadata: { name: COPY }, status: { phase: 'CloneInProgress', restartCount: 4 } });
  const DELETED = [`GET ${VM_PATH}`, `GET ${DVS}/${COPY}`, `PATCH ${VM_PATH}`, `DELETE ${DVS}/${COPY}`, `DELETE /api/v1/namespaces/${NS}/persistentvolumeclaims/${COPY}`];

  it('a copy that keeps failing is deleted, then the VM starts again on its old disk', async () => {
    const id = await copying();
    advanceDiskMove(lastTask(), world({ dataVolume: failing }));
    await vi.waitFor(() => expect(task(id).status).toBe('failed'));
    expect(did()).toEqual([...DELETED, `GET ${PODS}`, `PUT ${SUB('start')}`]);
    expect(task(id).message).toBe('The copy failed 4 times: check the free space there. The VM starts again on its old disk.');
  });

  it('starts it only when the copy has let go of the old disk', async () => {
    vi.useFakeTimers();
    try {
      const id = await copying();
      const source = { metadata: { name: 'src' }, spec: { volumes: [{ persistentVolumeClaim: { claimName: 'web-01-rootdisk' } }] }, status: { phase: 'Running' } };
      api.objects.set(PODS, { items: [source] } as any);
      advanceDiskMove(lastTask(), world({ dataVolume: failing }));
      await vi.advanceTimersByTimeAsync(4000);
      expect(did()).not.toContain(`PUT ${SUB('start')}`);
      api.objects.set(PODS, { items: [{ ...source, status: { phase: 'Succeeded' } }] } as any);
      await vi.advanceTimersByTimeAsync(4000);
      expect(did()).toContain(`PUT ${SUB('start')}`);
      expect(task(id).status).toBe('failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a copy that cannot be deleted leaves the VM off, and says so', async () => {
    const id = await copying();
    api.fail.set(`DELETE ${DVS}/${COPY}`, Object.assign(new Error('no'), { status: 403 }));
    advanceDiskMove(lastTask(), world({ dataVolume: failing }));
    await vi.waitFor(() => expect(task(id).status).toBe('failed'));
    expect(did()).not.toContain(`PUT ${SUB('start')}`);
    expect(task(id).message).toMatch(/Deleting the copy failed: no$/);
  });

  it('a VM started elsewhere meanwhile keeps running on its old disk, without the copy', async () => {
    const id = await copying();
    advanceDiskMove(lastTask(), world({ vmPower: () => ({ kind: 'paused', label: 'Suspended' }), vm, dataVolume: failing }));
    await vi.waitFor(() => expect(task(id).status).toBe('failed'));
    expect(did()).toEqual(DELETED);
    expect(task(id).message).toMatch(/^The VM was started while its disk was being copied.*The VM stays on its old disk\.$/);
  });

  it('can be cancelled while it copies, also after a reload', async () => {
    const id = await copying();
    expect(tasks.canCancel(id)).toBe(false);
    advanceDiskMove(lastTask(), world({ dataVolume: () => ({ metadata: { name: COPY }, status: { phase: 'CloneInProgress' } }) }));
    expect(tasks.canCancel(id)).toBe(true);
    tasks.cancel(id);
    await vi.waitFor(() => expect(task(id).status).toBe('warning'));
    expect(did()).toEqual([...DELETED, `GET ${PODS}`, `PUT ${SUB('start')}`]);
  });

  it('never deletes a copy the VM uses by now', async () => {
    const id = await copying();
    advanceDiskMove(lastTask(), world({ dataVolume: () => ({ metadata: { name: COPY }, status: { phase: 'CloneInProgress' } }) }));
    const moved = stopped();
    moved.spec.template.spec.volumes = [{ name: 'rootdisk', dataVolume: { name: COPY } }];
    api.objects.set(VM_PATH, moved);
    tasks.cancel(id);
    await vi.waitFor(() => expect(task(id).status).toBe('failed'));
    expect(did()).toEqual([`GET ${VM_PATH}`]);
  });

  it('a cancel and the switch at the same moment: one of them gives way', async () => {
    // The cancel is said on the VM, with the version just read, before anything is deleted…
    const id = await copying();
    advanceDiskMove(lastTask(), world({ dataVolume: () => ({ metadata: { name: COPY }, status: { phase: 'CloneInProgress' } }) }));
    api.fail.set(`PATCH ${VM_PATH}`, Object.assign(new Error('changed'), { status: 409 }));
    tasks.cancel(id);
    await vi.waitFor(() => expect(task(id).status).toBe('failed'));
    expect(api.calls.find(c => c.method === 'PATCH')?.body).toEqual({ metadata: { resourceVersion: '9', annotations: { 'hangar.magesgate.com/cancelled-copies': 'd1' } } });
    expect(did().filter(c => c.startsWith('DELETE'))).toEqual([]);
    // …and the switch leaves such a copy alone.
    const id2 = await copying();
    const cancelled = stopped();
    cancelled.metadata.annotations = { 'hangar.magesgate.com/cancelled-copies': 'd1' };
    api.objects.set(VM_PATH, cancelled);
    advanceDiskMove(lastTask(), world({ dataVolume: ready() }));
    await vi.waitFor(() => expect(did()).toContain(`GET ${VMI_PATH}`));
    await new Promise(r => setTimeout(r));
    expect(did()).not.toContain(`PUT ${VM_PATH}`);
    expect(task(id2).status).toBe('running');
  });

  it('a copy deleted elsewhere ends the move; one the list does not show yet does not', async () => {
    const id = await copying();
    advanceDiskMove(lastTask(), world());
    await vi.waitFor(() => expect(did()).toEqual([`GET ${DVS}/${COPY}`]));
    await new Promise(r => setTimeout(r));
    expect(task(id).status).toBe('running');
    api.fail.set(`GET ${DVS}/${COPY}`, Object.assign(new Error('gone'), { status: 404 }));
    advanceDiskMove(lastTask(), world());
    await vi.waitFor(() => expect(task(id).message).toBe('The copy was cancelled. The VM starts again on its old disk.'));
    expect(did()).toContain(`PUT ${SUB('start')}`);
  });
});

describe('a disk move of a powered-off VM', () => {
  it('makes the copies the same way, and shuts nothing down', async () => {
    const move = { volume: 'rootdisk', claim: 'web-01-rootdisk', datastore: 'nfs', sizeBytes: 10 * 2 ** 30 };
    await moveDisks({ vm: stopped(), moves: [move], live: false, deleteOld: true, taken: new Set() });
    expect(api.calls).toEqual([]);
    advanceDiskMove(lastTask(), world());
    await vi.waitFor(() => expect((lastTask().until as DiskMoveUntil).stage).toBe('copy'));
    expect(api.calls.map(c => c.method)).toEqual(['GET', 'GET', 'POST']);
  });
});

describe('the old disk, after the move', () => {
  const cleanup = async (claim: string) => {
    await moveDisks({ vm: stopped(), moves: [{ volume: 'rootdisk', claim: 'web-01-rootdisk', datastore: 'nfs', sizeBytes: 1 }], live: false, deleteOld: true, taken: new Set() });
    const { id, until } = lastTask();
    tasks.update(id, { until: { ...(until as DiskMoveUntil), stage: 'cleanup' } });
    const now = stopped();
    now.spec.template.spec.volumes = [{ name: 'rootdisk', dataVolume: { name: claim } }];
    api.objects.set(VM_PATH, now);
    advanceDiskMove(lastTask(), world());
    await vi.waitFor(() => expect(tasks.getSnapshot().find(t => t.id === id)?.status).not.toBe('running'));
    return api.calls.filter(c => c.method === 'DELETE').map(c => c.path);
  };

  it('goes, unless someone put it back in the VM meanwhile', async () => {
    expect(await cleanup('web-01-rootdisk')).toEqual([]);
    expect(await cleanup('web-01-rootdisk-nfs')).toContain(`${DVS}/web-01-rootdisk`);
  });
});

describe('a live disk move', () => {
  const NEW = `${DVS}/web-01-rootdisk-ceph`;
  const begin = async () => {
    const move = { volume: 'rootdisk', claim: 'web-01-rootdisk', datastore: 'ceph', sizeBytes: 10 * 2 ** 30 };
    await moveDisks({ vm: vm(), moves: [move], live: true, deleteOld: true, taken: new Set() });
    const blank = api.calls[0].body;
    expect(blank.spec.source).toEqual({ blank: {} });
    api.objects.set(VM_PATH, vm());
    api.objects.set(NEW, blank);
    api.calls = [];
    const w = world({ vmPower: () => ({ kind: 'on', label: 'Powered on' }), dataVolume: () => ({ ...blank, status: { phase: 'Succeeded' } }) });
    return { id: lastTask().id, w, blank };
  };

  it('points a running VM at the empty disk for KubeVirt to copy', async () => {
    const { w, blank } = await begin();
    expect(diskMoveHold(vm(), [blank])).toBeNull();
    api.objects.set(VMI_PATH, { metadata: { name: 'web-01', uid: 'i1' }, status: { phase: 'Running' } });
    advanceDiskMove(lastTask(), w);
    await vi.waitFor(() => expect((lastTask().until as DiskMoveUntil).stage).toBe('switch'));
    expect(api.calls.find(c => c.method === 'PUT')?.body.spec.updateVolumesStrategy).toBe('Migration');
  });

  it('never points a VM that stopped meanwhile at it: it would start from an empty disk', async () => {
    const { id, w } = await begin();
    advanceDiskMove(lastTask(), w);
    await vi.waitFor(() => expect(tasks.getSnapshot().find(t => t.id === id)?.status).toBe('failed'));
    expect(api.calls.filter(c => c.method === 'PUT')).toEqual([]);
    expect(api.calls.map(c => `${c.method} ${c.path}`)).toContain(`DELETE ${NEW}`);
  });
});

describe('powering on a VM whose disk is being copied', () => {
  const copy = { ...newDiskFromSpec(vm(), 'web-01-rootdisk', 'web-01-rootdisk-nfs', { source: { pvc: {} }, storage: { storageClassName: 'nfs' } }, '2026-12-03T10:00:00Z'), status: { phase: 'CloneInProgress', progress: '40%' } };
  const puts = () => api.calls.filter(c => c.method !== 'GET').map(c => `${c.method} ${c.path}`);
  const REFUSED = 'Its disk is being copied to nfs (40%). The VM can be powered on once the move is over or cancelled.';

  it('is refused whoever moves it, and from wherever it is asked', async () => {
    api.objects.set(DVS, { items: [copy] } as any);
    await expect(powerOn(vm())).rejects.toThrow(REFUSED);
    // A power policy that starts the VM is the same thing.
    await expect(setRunStrategy(vm(), 'Always')).rejects.toThrow(REFUSED);
    expect(puts()).toEqual([]);
    await setRunStrategy(vm(), 'Manual');
    expect(puts()).toEqual([`PATCH ${VM_PATH}`]);
  });

  it('goes ahead without a copy, or when the copies cannot be read', async () => {
    api.objects.set(DVS, { items: [{ ...copy, metadata: { ...copy.metadata, annotations: {} } }] } as any);
    await powerOn(vm());
    api.fail.set(`GET ${DVS}`, Object.assign(new Error('no'), { status: 403 }));
    await powerOn(vm());
    expect(puts()).toEqual([`PUT ${SUB('start')}`, `PUT ${SUB('start')}`]);
  });
});

describe('putting the old disk back', () => {
  const stuck: StuckDiskMove = {
    volumes: [{ volume: 'rootdisk', oldClaim: 'web-01-rootdisk', newClaim: 'web-01-rootdisk-ceph' }],
    migrations: ['kubevirt-workload-update-abcde'],
  };
  const moved = (): Obj => {
    const v = vm();
    v.spec.updateVolumesStrategy = 'Migration';
    v.spec.dataVolumeTemplates = [{ metadata: { name: 'web-01-rootdisk-ceph' }, spec: { source: { blank: {} } } }];
    v.spec.template.spec.volumes = [{ name: 'rootdisk', dataVolume: { name: 'web-01-rootdisk-ceph' } }];
    return v;
  };
  const oldDv: Obj = {
    metadata: { name: 'web-01-rootdisk', namespace: NS, ownerReferences: [{ kind: 'VirtualMachine', name: 'web-01', uid: 'u1' }] },
    spec: { source: { blank: {} }, storage: { resources: { requests: { storage: '10Gi' } } } },
  };

  it('reverts the VM, deletes the waiting migration and, if asked, the blank disk', async () => {
    api.objects.set(VM_PATH, moved());
    await putOldDisksBack(moved(), stuck, new Map([[`${NS}/web-01-rootdisk`, oldDv]]), { deleteNew: true });
    expect(api.calls.map(c => `${c.method} ${c.path}`)).toEqual([
      `GET ${VM_PATH}`,
      `PUT ${VM_PATH}`,
      `DELETE /apis/kubevirt.io/v1/namespaces/${NS}/virtualmachineinstancemigrations/kubevirt-workload-update-abcde`,
      `DELETE ${DVS}/web-01-rootdisk-ceph`,
      `DELETE /api/v1/namespaces/${NS}/persistentvolumeclaims/web-01-rootdisk-ceph`,
    ]);
    const put = api.calls[1].body;
    expect(put.spec.template.spec.volumes).toEqual([{ name: 'rootdisk', dataVolume: { name: 'web-01-rootdisk' } }]);
    expect(put.spec.dataVolumeTemplates).toEqual([{ metadata: { name: 'web-01-rootdisk' }, spec: oldDv.spec }]);
    expect(put.metadata.resourceVersion).toBe('9');
    expect(put.status).toBeUndefined();
  });

  it('keeps the blank disk when asked', async () => {
    api.objects.set(VM_PATH, moved());
    await putOldDisksBack(moved(), stuck, new Map([[`${NS}/web-01-rootdisk`, oldDv]]), { deleteNew: false });
    expect(api.calls.filter(c => c.method === 'DELETE').map(c => c.path)).toEqual([
      `/apis/kubevirt.io/v1/namespaces/${NS}/virtualmachineinstancemigrations/kubevirt-workload-update-abcde`,
    ]);
  });
});
