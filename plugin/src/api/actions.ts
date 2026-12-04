/*
 * Operations on VMs and hosts. Each one is a task in Recent tasks: the API
 * call, then (when there is something to wait for) the confirmation from
 * the live objects.
 */

import { alignedClipboardSidecars, clipboardOnVm, HOOK_ANNOTATION, sidecarImage } from '../model/clipboard';
import { diskMoveHold, diskSwitches } from '../model/move';
import { Task, tasks, TaskTarget, Until } from '../model/tasks';
import { Obj, VM } from '../model/types';
import { claimNames } from '../model/vm';
import { errorText, kdelete, kjsonpatch, kmerge, kpost, kput, kreq } from './client';
import { createWithCloudInit } from './cloudInit';
import { PATHS } from './resources';

export interface RunOptions {
  title: string;
  target?: TaskTarget;
  until?: Until;
  timeoutMs?: number;
}

/** Runs `fn` as a task. Resolves with its result, or rejects after marking the task failed. */
export async function runTask<T>(opts: RunOptions, fn: () => Promise<T>): Promise<T> {
  const task: Task = tasks.add({ title: opts.title, target: opts.target, until: opts.until, timeoutMs: opts.timeoutMs });
  try {
    const out = await fn();
    if (!opts.until) tasks.update(task.id, { status: 'done' });
    return out;
  } catch (e) {
    tasks.update(task.id, { status: 'failed', message: errorText(e) });
    throw e;
  }
}

const vmTarget = (vm: VM): TaskTarget => ({ kind: 'vm', namespace: vm.metadata.namespace, name: vm.metadata.name });
const ns = (vm: VM) => vm.metadata.namespace as string;
const nm = (vm: VM) => vm.metadata.name;

/**
 * Before a VM with clipboard sharing starts: its hook gets the sidecar-shim
 * image of the cluster's KubeVirt, when KubeVirt was updated since the
 * clipboard was turned on. Best effort: without it the VM starts with the
 * image it names.
 */
export async function alignClipboardSidecar(vm: VM): Promise<void> {
  const annotations = vm.spec?.template?.metadata?.annotations;
  if (!clipboardOnVm(vm)) return;
  try {
    const kv = (await kreq<{ items?: Obj[] }>(KUBEVIRTS)).items?.[0];
    if (!kv?.status?.observedKubeVirtVersion) return;
    const value = alignedClipboardSidecars(annotations, sidecarImage(kv));
    if (value) await kmerge(PATHS.vm(ns(vm), nm(vm)), { spec: { template: { metadata: { annotations: { [HOOK_ANNOTATION]: value } } } } });
  } catch {
    /* the VM starts with the image it has */
  }
}

const KUBEVIRTS = '/apis/kubevirt.io/v1/kubevirts';

/** Every start of a VM goes through here: it must stay off while a powered-off move copies its disks. */
async function refuseWhileMoving(vm: VM) {
  const held = diskMoveHold(vm, await listIn(PATHS.dv(ns(vm))).catch(() => []));
  if (held) throw new Error(held.reason);
}

export function powerOn(vm: VM, opts: { paused?: boolean } = {}) {
  return runTask(
    {
      title: 'Power on',
      target: vmTarget(vm),
      until: { type: 'vmPower', namespace: ns(vm), name: nm(vm), kinds: opts.paused ? ['paused'] : ['on'] },
    },
    async () => {
      await refuseWhileMoving(vm);
      await alignClipboardSidecar(vm);
      return kput(PATHS.vmSub(ns(vm), nm(vm), 'start'), opts.paused ? { paused: true } : {});
    }
  );
}

/** Guest shutdown (ACPI), or power off at once when `force`. */
export function shutDown(vm: VM, opts: { force?: boolean } = {}) {
  return runTask(
    {
      title: opts.force ? 'Power off' : 'Shut down guest',
      target: vmTarget(vm),
      until: { type: 'vmPower', namespace: ns(vm), name: nm(vm), kinds: ['off'] },
    },
    () => kput(PATHS.vmSub(ns(vm), nm(vm), 'stop'), opts.force ? { gracePeriod: 0 } : {})
  );
}

export function restart(vm: VM, opts: { force?: boolean } = {}) {
  return runTask(
    {
      title: opts.force ? 'Power cycle' : 'Restart guest',
      target: vmTarget(vm),
      until: { type: 'vmPower', namespace: ns(vm), name: nm(vm), kinds: ['on'] },
    },
    async () => {
      await alignClipboardSidecar(vm);
      return kput(PATHS.vmSub(ns(vm), nm(vm), 'restart'), opts.force ? { gracePeriodSeconds: 0 } : {});
    }
  );
}

/** Hard reset of the running instance, like the reset button. */
export function reset(vm: VM) {
  return runTask({ title: 'Reset', target: vmTarget(vm) }, () => kput(PATHS.vmiSub(ns(vm), nm(vm), 'reset')));
}

export function suspend(vm: VM) {
  return runTask(
    { title: 'Suspend', target: vmTarget(vm), until: { type: 'vmPower', namespace: ns(vm), name: nm(vm), kinds: ['paused'] } },
    () => kput(PATHS.vmiSub(ns(vm), nm(vm), 'pause'))
  );
}

export function resume(vm: VM) {
  return runTask(
    { title: 'Resume', target: vmTarget(vm), until: { type: 'vmPower', namespace: ns(vm), name: nm(vm), kinds: ['on'] } },
    () => kput(PATHS.vmiSub(ns(vm), nm(vm), 'unpause'))
  );
}

/** Live migration. With a target host it is pinned there (KubeVirt adds the node selector). */
export async function migrate(vm: VM, opts: { host?: string } = {}) {
  const name = `${nm(vm)}-move-${Date.now().toString(36)}`;
  return runTask(
    {
      title: opts.host ? `Migrate to ${opts.host}` : 'Migrate',
      target: vmTarget(vm),
      until: { type: 'migration', namespace: ns(vm), name },
      timeoutMs: 60 * 60 * 1000,
    },
    () =>
      kpost(PATHS.migrations(ns(vm)), {
        apiVersion: 'kubevirt.io/v1',
        kind: 'VirtualMachineInstanceMigration',
        metadata: { name, namespace: ns(vm), labels: { 'hangar.magesgate.com/initiated': 'true' } },
        spec: {
          vmiName: nm(vm),
          ...(opts.host ? { addedNodeSelector: { 'kubernetes.io/hostname': opts.host } } : {}),
        },
      })
  );
}

export function cancelMigration(namespace: string, name: string, vmName: string) {
  return runTask({ title: 'Cancel migration', target: { kind: 'vm', namespace, name: vmName } }, () =>
    kdelete(PATHS.migrations(namespace, name))
  );
}

export function setRunStrategy(vm: VM, runStrategy: string) {
  return runTask({ title: 'Change power policy', target: vmTarget(vm) }, async () => {
    if (runStrategy !== 'Halted' && runStrategy !== 'Manual') await refuseWhileMoving(vm);
    return kmerge(PATHS.vm(ns(vm), nm(vm)), { spec: { runStrategy, running: null } });
  });
}

/** Merge-patches the VM (metadata or spec). */
export function patchVm(vm: VM, title: string, patch: unknown) {
  return runTask({ title, target: vmTarget(vm) }, () => kmerge(PATHS.vm(ns(vm), nm(vm)), patch));
}

/** JSON-patches the VM, with a resourceVersion test so a concurrent edit is not overwritten. */
export function jsonPatchVm(vm: VM, title: string, ops: unknown[]) {
  const guarded = vm.metadata.resourceVersion
    ? [{ op: 'test', path: '/metadata/resourceVersion', value: vm.metadata.resourceVersion }, ...ops]
    : ops;
  return runTask({ title, target: vmTarget(vm) }, () => kjsonpatch(PATHS.vm(ns(vm), nm(vm)), guarded));
}

/**
 * Replaces the VM with an edited copy (PUT). The copy carries the
 * resourceVersion it was made from, so the API refuses it if someone
 * changed the VM meanwhile.
 */
export function updateVm(vm: VM, title: string, next: VM) {
  const body = { apiVersion: 'kubevirt.io/v1', kind: 'VirtualMachine', ...next, status: undefined };
  return runTask({ title, target: vmTarget(vm) }, () => kreq(PATHS.vm(ns(vm), nm(vm)), { method: 'PUT', body }));
}

/** Grows a disk (PVC). The guest sees the new size after a restart, or at once if the cluster can expand online. */
export function expandDisk(namespace: string, claim: string, bytes: number, vmName?: string) {
  return runTask(
    { title: 'Expand disk', target: vmName ? { kind: 'vm', namespace, name: vmName } : { kind: 'datastore', namespace, name: claim } },
    () => kmerge(PATHS.pvc(namespace, claim), { spec: { resources: { requests: { storage: `${Math.ceil(bytes / 2 ** 30)}Gi` } } } })
  );
}

/** Deletes a disk: its DataVolume first (else CDI would recreate the PVC), then the PVC. */
export function deleteClaim(namespace: string, claim: string) {
  const gone = (e: any) => (e?.status === 404 ? undefined : Promise.reject(e));
  return runTask({ title: 'Delete disk', target: { kind: 'datastore', namespace, name: claim } }, async () => {
    await kdelete(PATHS.dv(namespace, claim)).catch(gone);
    await kdelete(PATHS.pvc(namespace, claim)).catch(gone);
  });
}

/**
 * Lets a disk the VM created outlive it: drops the VM's ownership of the
 * DataVolume (KubeVirt keeps a disk removed from the VM owned by it, so the
 * disk would go when the VM is deleted).
 */
export function releaseClaim(namespace: string, claim: string) {
  return runTask({ title: 'Keep disk', target: { kind: 'datastore', namespace, name: claim } }, () =>
    kmerge(PATHS.dv(namespace, claim), { metadata: { ownerReferences: null } }).catch((e: any) => (e?.status === 404 ? undefined : Promise.reject(e)))
  );
}

/** A disk the VM owns, so it would go with the VM: a DataVolume, or a claim with no DataVolume. */
export interface OwnedDisk {
  kind: 'dv' | 'pvc';
  name: string;
  /** Where the VM's entry sits in the disk's ownerReferences. */
  index: number;
  /** The VM's uid there (what the JSON patch tests). */
  uid: string;
}

/**
 * The disks the VM owns: its DataVolumes (from dataVolumeTemplates, and
 * ones taken out of it, which KubeVirt keeps owned by the VM) and claims it
 * owns directly (CDI hands a DataVolume's owner to its claim when it
 * garbage-collects the DataVolume). KubeVirt's persistent state (TPM, EFI
 * variables) is not a disk: it goes with the VM.
 */
export function vmOwnedDisks(vm: VM, dvs: Obj[], pvcs: Obj[]): OwnedDisk[] {
  const uid = vm.metadata.uid;
  if (!uid) return [];
  const out: OwnedDisk[] = [];
  const add = (kind: OwnedDisk['kind'], o: Obj) => {
    const index = (o.metadata.ownerReferences ?? []).findIndex(r => r.uid === uid);
    if (index >= 0) out.push({ kind, name: o.metadata.name, index, uid });
  };
  dvs.forEach(o => add('dv', o));
  pvcs.filter(o => !o.metadata.labels?.['persistent-state-for']).forEach(o => add('pvc', o));
  return out;
}

async function listIn(path: string): Promise<Obj[]> {
  try {
    return (await kreq<{ items?: Obj[] }>(path)).items ?? [];
  } catch (e: any) {
    if (e?.status === 404) return []; // no CDI: no DataVolumes
    throw e;
  }
}

/**
 * Lets every disk the VM owns outlive it. First the VM's dataVolumeTemplates
 * go (else KubeVirt adopts a released DataVolume again when the template
 * still names it); then the VM's entry in each disk's ownerReferences (the
 * patch tests it is still there; other owners stay). A failure stops here,
 * before the VM is deleted. `only`: just these, which no template names.
 */
export async function releaseDisksOf(vm: VM, only?: string[]) {
  if (!only && vm.spec?.dataVolumeTemplates?.length)
    await kmerge(PATHS.vm(ns(vm), nm(vm)), { spec: { dataVolumeTemplates: null } }).catch(e => {
      throw new Error(`Could not keep the disks: ${errorText(e)}`);
    });
  const [dvs, pvcs] = await Promise.all([listIn(PATHS.dv(ns(vm))), listIn(PATHS.pvc(ns(vm)))]).catch(e => {
    throw new Error(`Could not list the disks to keep: ${errorText(e)}`);
  });
  for (const d of vmOwnedDisks(vm, dvs, pvcs)) {
    if (only && !only.includes(d.name)) continue;
    const path = d.kind === 'dv' ? PATHS.dv(ns(vm), d.name) : PATHS.pvc(ns(vm), d.name);
    const ref = `/metadata/ownerReferences/${d.index}`;
    await kjsonpatch(path, [
      { op: 'test', path: `${ref}/uid`, value: d.uid },
      { op: 'remove', path: ref },
    ]).catch((e: any) => {
      if (e?.status === 404) return; // gone meanwhile: nothing to keep
      throw new Error(`Could not keep disk ${d.name}: ${errorText(e)}`);
    });
  }
}

/**
 * Deletes the VM. Disks it owns (dataVolumeTemplates) go with it unless
 * `keepDisks`: then they are released first, and the VM is deleted with
 * the normal propagation, so what else it owns (KubeVirt's instancetype and
 * preference revisions, its persistent state) goes with it. Orphaning
 * everything instead never finishes: the garbage collector cannot update
 * those revisions, which are immutable.
 */
export function deleteVm(vm: VM, opts: { keepDisks?: boolean } = {}) {
  return runTask(
    {
      title: isTemplateVm(vm) ? 'Delete template' : 'Delete VM',
      target: vmTarget(vm),
      until: { type: 'vmGone', namespace: ns(vm), name: nm(vm) },
    },
    async () => {
      // The old disk of a move that was not seen to be complete may be the only good one.
      const old = diskSwitches(vm).filter(s => !s.complete && !claimNames(vm).includes(s.oldClaim));
      if (opts.keepDisks) await releaseDisksOf(vm);
      else if (old.length) await releaseDisksOf(vm, old.map(s => s.oldClaim));
      return kdelete(PATHS.vm(ns(vm), nm(vm)), {
        kind: 'DeleteOptions',
        apiVersion: 'v1',
        propagationPolicy: opts.keepDisks ? 'Background' : 'Foreground',
      });
    }
  );
}

/**
 * A deletion that waits on the garbage collector's orphan finalizer, as
 * Hangar 0.1.x's "keep disks" left it (it never finishes when the VM owns
 * instancetype or preference revisions). Deleting again replaces that
 * finalizer.
 */
export function deletionStuckOrphaning(vm: VM): boolean {
  return !!vm.metadata.deletionTimestamp && (vm.metadata.finalizers ?? []).includes('orphan');
}

function isTemplateVm(vm: VM) {
  return vm.metadata.labels?.['hangar.magesgate.com/template'] === 'true';
}

/**
 * Creates a VM. cloud-init user data over KubeVirt's inline limit, and the
 * user data `copied` from the source VM's Secrets, go into Secrets of its
 * own (api/cloudInit.ts).
 */
export function createVm(vm: VM, title = 'Create VM', copied?: Map<string, string>) {
  const namespace = vm.metadata.namespace as string;
  return runTask(
    {
      title,
      target: { kind: 'vm', namespace, name: vm.metadata.name },
      until: { type: 'vmExists', namespace, name: vm.metadata.name },
    },
    () => createWithCloudInit(vm, v => kpost(PATHS.vm(namespace), v), copied)
  );
}

/* ---------------------------------------------------------------- hosts */

/** Maintenance mode: no new VMs (cordon), then every running VM that can move is migrated away. */
export async function enterMaintenance(host: string, vmsOnHost: { namespace: string; name: string; migratable: boolean }[]) {
  await runTask({ title: 'Enter maintenance mode', target: { kind: 'host', name: host } }, () =>
    kmerge(PATHS.node(host), { spec: { unschedulable: true } })
  );
  for (const v of vmsOnHost.filter(x => x.migratable)) {
    const name = `${v.name}-evac-${Date.now().toString(36)}`;
    await runTask(
      {
        title: `Evacuate to another host`,
        target: { kind: 'vm', namespace: v.namespace, name: v.name },
        until: { type: 'migration', namespace: v.namespace, name },
        timeoutMs: 60 * 60 * 1000,
      },
      () =>
        kpost(PATHS.migrations(v.namespace), {
          apiVersion: 'kubevirt.io/v1',
          kind: 'VirtualMachineInstanceMigration',
          metadata: { name, namespace: v.namespace, labels: { 'hangar.magesgate.com/initiated': 'true' } },
          spec: { vmiName: v.name },
        })
    ).catch(() => undefined);
  }
}

export function exitMaintenance(host: string) {
  return runTask({ title: 'Exit maintenance mode', target: { kind: 'host', name: host } }, () =>
    kmerge(PATHS.node(host), { spec: { unschedulable: null } })
  );
}
