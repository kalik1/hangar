import { diskMoveHold, DiskMoveUntil, newDiskFromSpec, StuckDiskMove, stuckDiskMove, swapDisks } from '../model/move';
import { tasks, UntilWorld } from '../model/tasks';
import { Obj } from '../model/types';
import { deleteVm, powerOn, setRunStrategy } from './actions';
import { advanceDiskMove, keepNewDisks, moveDisks, putOldDisksBack } from './move';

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
      instance: 'i1',
      deleteOld: true,
      taken: new Set(['web-01-rootdisk']),
    });

  it('shuts the guest down first, and makes no copy of a disk in use', async () => {
    await start();
    expect(api.calls).toEqual([{ method: 'PUT', path: SUB('stop'), body: {} }]);
    expect(lastTask().until).toMatchObject({ stage: 'stop', restart: true, live: false });
  });

  it('can be cancelled while the guest shuts down, and ends if the VM was started again since', async () => {
    const stopping = (uid: string) => world({ vmPower: () => ({ kind: 'on', label: 'Powered on' }), vmi: () => ({ metadata: { uid } }) });
    api.fail.set(`GET ${DVS}/${COPY}`, Object.assign(new Error('gone'), { status: 404 }));
    await start();
    const id = lastTask().id;
    advanceDiskMove(lastTask(), stopping('i1'));
    tasks.cancel(id);
    await vi.waitFor(() => expect(task(id).status).toBe('warning'));
    expect(task(id).message).toBe('Cancelled: the guest may still shut down. The VM stays on its old disk.');

    // With Hangar closed, someone started it with kubectl: no copy at the next shutdown.
    await start();
    const id2 = lastTask().id;
    advanceDiskMove(lastTask(), stopping('i2'));
    expect(task(id2)).toMatchObject({ status: 'failed', message: 'The VM was started again before its disk was copied: move it again' });
    expect(did().filter(c => !c.startsWith('GET'))).toEqual([`PUT ${SUB('stop')}`, `PUT ${SUB('stop')}`]);
  });

  it('does nothing to a VM found off after Hangar was closed: it may have been started and stopped since', async () => {
    await start();
    const t = lastTask();
    tasks.update(t.id, { until: { ...(t.until as DiskMoveUntil), seen: Date.now() - 60 * 60 * 1000 } });
    api.calls = [];
    advanceDiskMove(lastTask(), world());
    expect(task(t.id).status).toBe('failed');
    expect(task(t.id).message).toContain('Hangar was closed before the disk was copied');
    expect(did()).toEqual([]);
  });

  it('notes that a page follows the shutdown', async () => {
    await start();
    const t = lastTask();
    tasks.update(t.id, { until: { ...(t.until as DiskMoveUntil), seen: 1 } });
    advanceDiskMove(lastTask(), world({ vmPower: () => ({ kind: 'stopping', label: 'Stopping' }), vmi: () => ({ metadata: { uid: 'i1' } }) }));
    expect((lastTask().until as DiskMoveUntil).seen).toBeGreaterThan(1);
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

describe('the old disk, after a powered-off move', () => {
  const NEW = 'web-01-rootdisk-nfs';
  /** The last stage, with the VM as the switch left it: what is in the cluster by now decides. */
  const last = async (restart: boolean, over: { claim?: string; note?: boolean; runsOn?: string; phase?: string; vm?: string } = {}) => {
    await moveDisks({ vm: stopped(), moves: [{ volume: 'rootdisk', claim: 'web-01-rootdisk', datastore: 'nfs', sizeBytes: 1 }], live: false, restart, deleteOld: true, taken: new Set() });
    const { id, until } = lastTask();
    tasks.update(id, { until: { ...(until as DiskMoveUntil), stage: 'cleanup' } });
    const now = swapDisks(stopped(), [{ move: { volume: 'rootdisk', claim: 'web-01-rootdisk', datastore: 'nfs', sizeBytes: 1 }, newName: NEW, spec: {}, disk: 'd1' }], false);
    if (over.claim) now.spec.template.spec.volumes = [{ name: 'rootdisk', dataVolume: { name: over.claim } }];
    if (over.note === false) delete now.metadata.annotations;
    api.objects.set(VM_PATH, now);
    api.objects.set(`${DVS}/${NEW}`, { metadata: { name: NEW, uid: 'd1' }, status: { phase: over.phase ?? 'Succeeded' } });
    if (over.runsOn) {
      api.objects.set(VMI_PATH, { metadata: { name: 'web-01', uid: 'i2' }, status: { phase: over.vm ?? 'Running', nodeName: 'a' } });
      const volumes = [{ persistentVolumeClaim: { claimName: over.runsOn } }];
      api.objects.set(`/api/v1/namespaces/${NS}/pods`, { items: [{ metadata: { name: 'l', ownerReferences: [{ uid: 'i2' }] }, spec: { nodeName: 'a', volumes }, status: { phase: 'Running' } }] } as any);
    }
    api.calls = [];
    advanceDiskMove(lastTask(), world());
    await new Promise(r => setTimeout(r));
    return { status: tasks.getSnapshot().find(t => t.id === id)?.status, deleted: api.calls.filter(c => c.method === 'DELETE').map(c => c.path)[0] };
  };
  const gone = { status: 'done', deleted: `${DVS}/web-01-rootdisk` };

  it('goes when the VM runs on the copy, or stays off with it', async () => {
    expect(await last(true, { runsOn: NEW })).toEqual(gone);
    expect(await last(false)).toEqual(gone);
  });

  it('stays until a VM that the move shut down runs again', async () => {
    expect(await last(true)).toEqual({ status: 'running' });
    expect(await last(true, { runsOn: 'web-01-rootdisk' })).toEqual({ status: 'running' });
    // Its pod runs already, the guest does not yet.
    expect(await last(true, { runsOn: NEW, vm: 'Scheduled' })).toEqual({ status: 'running' });
  });

  it.each([
    ['someone put it back in the VM', { claim: 'web-01-rootdisk' }],
    ['the VM was pointed at the copy by someone else, maybe after it wrote to the old disk', { note: false }],
    ['the copy is not there any more', { phase: 'Failed' }],
  ])('stays when %s', async (_, over) => {
    expect(await last(false, over)).toEqual({ status: 'failed' });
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

  const OLD = `${DVS}/web-01-rootdisk`;
  const PODS = `/api/v1/namespaces/${NS}/pods`;
  const task = (id: string) => tasks.getSnapshot().find(t => t.id === id)!;
  const did = (method: string) => api.calls.filter(c => c.method === method).map(c => c.path);

  /** KubeVirt was asked for the copy: from that moment the VM's status lists the disks and the instance's names the new one, whatever happens next. */
  const switched = async () => {
    const { id, w, blank } = await begin();
    blank.metadata.uid = 'd1';
    api.objects.set(VMI_PATH, instance('i1', { migrationState: { migrationUid: 'm0', completed: true } }));
    api.objects.set(DVS, { items: [{ metadata: { name: 'web-01-rootdisk', ownerReferences: [{ uid: 'u1' }] } }] } as any);
    advanceDiskMove(lastTask(), w);
    await vi.waitFor(() => expect((lastTask().until as DiskMoveUntil).stage).toBe('switch'));
    const now: Obj = JSON.parse(JSON.stringify(api.calls.find(c => c.method === 'PUT')?.body));
    now.status = { volumeUpdateState: { volumeMigrationState: { migratedVolumes: [{ volumeName: 'rootdisk', sourcePVCInfo: { claimName: 'web-01-rootdisk' }, destinationPVCInfo: { claimName: 'web-01-rootdisk-ceph' } }] } } };
    api.objects.set(VM_PATH, now);
    api.objects.set(NEW, { ...blank, status: { phase: 'Succeeded' } });
    return { id, now };
  };
  const instance = (uid: string, status: any = {}): Obj => ({
    metadata: { name: 'web-01', namespace: NS, uid },
    spec: { volumes: [{ name: 'rootdisk', dataVolume: { name: 'web-01-rootdisk-ceph' } }] },
    status: { phase: 'Running', nodeName: 'b', volumeStatus: [{ name: 'rootdisk', persistentVolumeClaimInfo: { claimName: 'web-01-rootdisk-ceph' } }], ...status },
  });
  const pod = (claim: string, of = 'i1', nodeName = 'b') => ({
    metadata: { name: `virt-launcher-${nodeName}`, uid: `pod-${nodeName}`, ownerReferences: [{ uid: of }] },
    spec: { nodeName, volumes: [{ name: 'rootdisk', persistentVolumeClaim: { claimName: claim } }] },
    status: { phase: 'Running' },
  });
  /** A pass of the task, with that instance and those pods in the cluster. */
  const look = async (vmi: Obj | null, pods: any[] = []) => {
    if (vmi) api.objects.set(VMI_PATH, vmi);
    else api.objects.delete(VMI_PATH);
    api.objects.set(PODS, { items: pods } as any);
    api.calls = [];
    advanceDiskMove(lastTask(), world({ vmi: () => vmi }));
    await new Promise(r => setTimeout(r));
  };
  const copied = { migrationState: { migrationUid: 'm1', completed: true } };
  const NOTE = 'move.hangar.magesgate.com/rootdisk';

  it('is complete, and the old disk goes, when the instance that was switched finished its migration and runs on the new disk', async () => {
    const { id } = await switched();
    await look(instance('i1', copied), [pod('web-01-rootdisk', 'i1', 'a'), pod('web-01-rootdisk-ceph')]);
    expect(task(id)).toMatchObject({ status: 'done', message: 'The VM uses the new disks; old disk deleted' });
    expect(did('DELETE')).toEqual([OLD, `/api/v1/namespaces/${NS}/persistentvolumeclaims/web-01-rootdisk`]);
    // The proof goes with the instance: noted on the VM before the deletion, which a closed page may leave for later.
    const changes = api.calls.filter(c => c.method !== 'GET');
    expect(JSON.parse(changes[0].body.metadata.annotations[NOTE])).toMatchObject({ complete: true });
  });

  it.each([
    ['KubeVirt still copies', instance('i1', { migratedVolumes: [{ volumeName: 'rootdisk' }], migrationState: { migrationUid: 'm1' } }), [pod('web-01-rootdisk')]],
    ['the copy failed, and KubeVirt tries again', instance('i1', { migratedVolumes: [{ volumeName: 'rootdisk' }], migrationState: { migrationUid: 'm1', completed: true, failed: true } }), [pod('web-01-rootdisk')]],
    ['the only finished migration is one from before', instance('i1', { migrationState: { migrationUid: 'm0', completed: true } }), [pod('web-01-rootdisk-ceph')]],
    ['a migration ended, but the VM still runs on the old disk', instance('i1', copied), [pod('web-01-rootdisk')]],
    ['the new disk is only in the pod the VM did not move to yet', instance('i1', { ...copied, nodeName: 'a' }), [pod('web-01-rootdisk', 'i1', 'a'), pod('web-01-rootdisk-ceph')]],
  ])('goes on while %s', async (_, vmi, pods) => {
    const { id } = await switched();
    await look(vmi, pods);
    expect(task(id).status).toBe('running');
    expect(did('DELETE')).toEqual([]);
  });

  it.each([
    ['restarted on the new disk', instance('i2'), [pod('web-01-rootdisk-ceph', 'i2')]],
    ['restarted, and moved to another host since', instance('i2', copied), [pod('web-01-rootdisk-ceph', 'i2')]],
    ['was powered off', null, []],
    ['was shut down in the guest, and keeps its finished instance', instance('i1', { ...copied, phase: 'Succeeded' }), []],
  ])('keeps both disks of a VM that %s before the copy was seen to be finished, and says what to do', async (_, vmi, pods) => {
    const { id, now } = await switched();
    await look(vmi, pods);
    expect(did('DELETE')).toEqual([]);
    expect(task(id).status).toBe('failed');
    expect(task(id).message).toMatch(/new disk may be empty\. Both disks are kept.*put the old disk back from its page$/);
    expect(stuckDiskMove(now, vmi, [])).toEqual({ volumes: [{ volume: 'rootdisk', oldClaim: 'web-01-rootdisk', newClaim: 'web-01-rootdisk-ceph' }], migrations: [], lost: true });
  });

  it('the old disk outlives the VM from the switch on', async () => {
    const { now } = await switched();
    const release = [{ method: 'PATCH', path: OLD, body: [{ op: 'test', path: '/metadata/ownerReferences/0/uid', value: 'u1' }, { op: 'remove', path: '/metadata/ownerReferences/0' }] }];
    const released = () => api.calls.filter(c => c.path === OLD);
    expect(released()).toEqual(release);
    // The page closed before that: deleting the VM does it.
    api.calls = [];
    await deleteVm(now);
    expect(released()).toEqual(release);
    expect(did('DELETE')).toEqual([VM_PATH]);
  });

  it('a move that Hangar 0.2 left half-way keeps both disks, and the VM page offers the old one', async () => {
    const { id, now } = await switched();
    delete now.metadata.annotations;
    await look(instance('i1', copied), [pod('web-01-rootdisk-ceph')]);
    expect(task(id).status).toBe('failed');
    expect(did('DELETE')).toEqual([]);
    const noted = { ...now, metadata: { ...now.metadata, annotations: api.calls.find(c => c.method === 'PATCH')?.body.metadata.annotations } };
    expect(stuckDiskMove(noted, instance('i1', copied), [])?.lost).toBe(true);
  });

  it('leaves the old disk to another VM that uses it by now', async () => {
    const { id } = await switched();
    api.objects.set(VM_PATH.replace('/web-01', ''), { items: [{ ...vm(), metadata: { name: 'web-02' } }] } as any);
    await look(instance('i1', copied), [pod('web-01-rootdisk-ceph')]);
    expect(task(id)).toMatchObject({ status: 'done', message: 'The VM uses the new disks; the old one stays, web-02 uses it' });
    expect(did('DELETE')).toEqual([]);
  });

  it('does not give up after the time of a task: the cluster still shows how it ended', async () => {
    const { id } = await switched();
    tasks.update(id, { started: Date.now() - 7 * 24 * 3600 * 1000 });
    await look(instance('i1', copied), [pod('web-01-rootdisk-ceph')]);
    expect(task(id).status).toBe('done');
  });

  it('keeps the old disk when the user may not see what the VM runs on', async () => {
    const { id } = await switched();
    api.fail.set(`GET ${PODS}`, Object.assign(new Error('pods is forbidden'), { status: 403 }));
    await look(instance('i1', copied));
    expect(task(id)).toMatchObject({ status: 'failed', message: 'Hangar cannot see which disk the VM runs on, so both are kept: pods is forbidden' });
    expect(did('DELETE')).toEqual([]);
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
  const NEW = 'web-01-rootdisk-ceph';
  const MIGRATION = '/apis/kubevirt.io/v1/namespaces/production/virtualmachineinstancemigrations/kubevirt-workload-update-abcde';
  const oldDv: Obj = { metadata: { name: 'web-01-rootdisk', namespace: NS }, spec: { source: { blank: {} }, storage: { resources: { requests: { storage: '10Gi' } } } } };
  /** Switched for a live copy; KubeVirt said VolumesChange hours ago. `uid`: the instance there is now. */
  const cluster = (uid: string | null, runsOn: string) => {
    const moved = swapDisks(vm(), [{ move: { volume: 'rootdisk', claim: 'web-01-rootdisk', datastore: 'ceph', sizeBytes: 1 }, newName: NEW, spec: { source: { blank: {} } }, disk: 'd1' }], true, { metadata: { name: 'web-01', uid: 'i1' } });
    const copy = [{ volumeName: 'rootdisk', sourcePVCInfo: { claimName: 'web-01-rootdisk' }, destinationPVCInfo: { claimName: NEW } }];
    if (uid === 'i1') moved.status = { conditions: [{ type: 'VolumesChange', status: 'True', lastTransitionTime: '2026-01-01T10:00:00Z' }], volumeUpdateState: { volumeMigrationState: { migratedVolumes: copy } } };
    const vmi = uid ? { metadata: { name: 'web-01', uid }, status: { phase: 'Running', nodeName: 'a' } } : null;
    api.objects.set(VM_PATH, moved);
    if (vmi) api.objects.set(VMI_PATH, vmi);
    const item = { metadata: { name: 'l', ownerReferences: [{ uid }] }, spec: { nodeName: 'a', volumes: [{ persistentVolumeClaim: { claimName: runsOn } }] }, status: { phase: 'Running' } };
    api.objects.set(`/api/v1/namespaces/${NS}/pods`, { items: [item] } as any);
    return { moved, stuck: stuckDiskMove(moved, vmi, []) as StuckDiskMove };
  };
  const back = (moved: Obj, stuck: StuckDiskMove, deleteNew: boolean) => putOldDisksBack(moved, stuck, new Map([[`${NS}/web-01-rootdisk`, oldDv]]), { deleteNew });
  const did = () => api.calls.filter(c => c.method !== 'GET').map(c => `${c.method} ${c.path}`);

  it('reverts a VM that still runs on it, deletes the waiting migration and, if asked, the blank disk', async () => {
    const { moved, stuck } = cluster('i1', 'web-01-rootdisk');
    stuck.migrations = ['kubevirt-workload-update-abcde'];
    await back(moved, stuck, true);
    expect(did()).toEqual([`PUT ${VM_PATH}`, `DELETE ${MIGRATION}`, `DELETE ${DVS}/${NEW}`, `DELETE /api/v1/namespaces/${NS}/persistentvolumeclaims/${NEW}`]);
    const put = api.calls.find(c => c.method === 'PUT')?.body;
    expect(put.spec.template.spec.volumes).toEqual([{ name: 'rootdisk', dataVolume: { name: 'web-01-rootdisk' } }]);
    // Its own disk again, also after the switch let go of it.
    expect(put.spec.dataVolumeTemplates).toEqual([{ metadata: { name: 'web-01-rootdisk' }, spec: oldDv.spec }]);
    expect(put.metadata).toMatchObject({ resourceVersion: '9', annotations: {} });
    expect(put.status).toBeUndefined();
    cluster('i1', 'web-01-rootdisk');
    api.calls = [];
    await back(moved, stuck, false);
    expect(did()).toEqual([`PUT ${VM_PATH}`, `DELETE ${MIGRATION}`]);
  });

  it('never deletes a new disk that the VM may run on', async () => {
    const { moved, stuck } = cluster('i1', NEW);
    await expect(back(moved, stuck, true)).rejects.toThrow(/^The old disk is back\. The new one stays/);
    expect(did()).toEqual([`PUT ${VM_PATH}`]);
  });

  it('a VM that started on the new disk is powered off and on, and KubeVirt copies nothing over the old disk', async () => {
    const { moved, stuck } = cluster('i2', NEW);
    expect(stuck.lost).toBe(true);
    api.objects.set(DVS, { items: [{ metadata: { name: NEW, ownerReferences: [{ uid: 'u1' }] } }] } as any);
    await back(moved, stuck, true);
    expect(did()).toEqual([`PUT ${VM_PATH}`, `PATCH ${DVS}/${NEW}`, `PUT ${SUB('restart')}`]);
    const put = api.calls.find(c => c.method === 'PUT')?.body;
    expect(put.spec.template.spec.volumes).toEqual([{ name: 'rootdisk', dataVolume: { name: 'web-01-rootdisk' } }]);
    expect(put.spec.updateVolumesStrategy).toBeUndefined();
  });

  it('a powered-off one stays off; one that restarted since the page showed it is looked at again', async () => {
    const off = cluster(null, '');
    await back(off.moved, off.stuck, true);
    expect(did()).toEqual([`PUT ${VM_PATH}`]);
    const { moved, stuck } = cluster('i1', 'web-01-rootdisk');
    cluster('i2', NEW);
    api.calls = [];
    await expect(back(moved, stuck, true)).rejects.toThrow('The VM changed meanwhile');
    expect(did()).toEqual([]);
  });

  it('leaves the VM as it is when the old disk is not there any more', async () => {
    const { moved, stuck } = cluster('i2', NEW);
    api.fail.set(`GET /api/v1/namespaces/${NS}/persistentvolumeclaims/web-01-rootdisk`, Object.assign(new Error('gone'), { status: 404 }));
    await expect(back(moved, stuck, false)).rejects.toThrow('The old disk web-01-rootdisk is not there any more');
    expect(did()).toEqual([]);
  });

  it('or the new disk stays, if it has the data', async () => {
    const { moved, stuck } = cluster('i2', NEW);
    await keepNewDisks(moved, stuck);
    expect(api.calls).toEqual([{ method: 'PATCH', path: VM_PATH, body: { metadata: { annotations: { 'move.hangar.magesgate.com/rootdisk': null } }, spec: { updateVolumesStrategy: null } } }]);
  });
});
