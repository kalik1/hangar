/*
 * Moving VMs and their disks: a powered-off move to another host (cold
 * migration), and moving disks to another datastore, live or powered off.
 * Live migration itself is A.migrate in actions.ts.
 */

import React from 'react';
import { setPolicies } from '../model/edit';
import {
  A_MOVED_FROM,
  A_MOVING,
  DiskMove,
  diskMoveStep,
  DiskMoveUntil,
  newDiskFromSpec,
  newDiskName,
  newDiskObject,
  newDiskSpec,
  revertDiskMove,
  StuckDiskMove,
  swapDisks,
} from '../model/move';
import { pinnedHost, podSum } from '../model/placement';
import { Task, tasks, UntilWorld } from '../model/tasks';
import { Obj, VM } from '../model/types';
import { runTask } from './actions';
import { errorText, kdelete, kmerge, kpost, kput, kreq } from './client';
import { labelDisks } from './protection';
import { PATHS } from './resources';

/**
 * Cold migration: the VM is pinned to the target host, then (when it is
 * running) the guest shuts down and starts again there. Unless `keepPin`,
 * the pin is lifted once it runs there (KubeVirt applies that live), so
 * the VM is not tied to the host afterwards. A powered-off VM keeps the pin
 * until it starts: that is how it gets there.
 */
export function coldMove(vm: VM, host: string, opts: { running: boolean; keepPin?: boolean }) {
  const ns = vm.metadata.namespace as string;
  const name = vm.metadata.name;
  return runTask(
    {
      title: opts.running ? `Move powered off to ${host}` : `Place on ${host}`,
      target: { kind: 'vm', namespace: ns, name },
      until: opts.running ? { type: 'vmOnHost', namespace: ns, name, host } : undefined,
      timeoutMs: 20 * 60 * 1000,
    },
    async () => {
      const latest = await kreq<VM>(PATHS.vm(ns, name));
      const next = setPolicies(latest, { hostAffinity: { host, required: true } });
      const body = { apiVersion: 'kubevirt.io/v1', kind: 'VirtualMachine', ...next, status: undefined };
      await kreq(PATHS.vm(ns, name), { method: 'PUT', body });
      if (opts.running) {
        await kput(PATHS.vmSub(ns, name, 'restart'), {});
        if (!opts.keepPin) void unpinWhenThere(ns, name, host);
      }
    }
  );
}

/** Lifts the host pin once the VM runs on that host (while this page stays open; else the pin stays). */
async function unpinWhenThere(ns: string, name: string, host: string) {
  const start = Date.now();
  while (Date.now() - start < 15 * 60 * 1000) {
    await new Promise(r => window.setTimeout(r, 4000));
    const vmi = await kreq<Obj>(PATHS.vmi(ns, name)).catch(() => null);
    if (vmi?.status?.phase !== 'Running' || vmi.status?.nodeName !== host) continue;
    const latest = await kreq<VM>(PATHS.vm(ns, name)).catch(() => null);
    if (!latest || pinnedHost(latest.spec?.template?.spec) !== host) return;
    const next = setPolicies(latest, { hostAffinity: null });
    await kreq(PATHS.vm(ns, name), { method: 'PUT', body: { apiVersion: 'kubevirt.io/v1', kind: 'VirtualMachine', ...next, status: undefined } }).catch(() => undefined);
    return;
  }
}

export interface MoveDisksInput {
  vm: VM;
  moves: DiskMove[];
  /** Live (the VM runs and KubeVirt can copy while it runs) or powered off. */
  live: boolean;
  /** Powered off, but it runs now: shut it down first, start it again once it uses the copies. */
  restart?: boolean;
  /** Delete the old disks once the VM uses the new ones. */
  deleteOld: boolean;
  /** Names already used by claims and DataVolumes in the folder. */
  taken: Set<string>;
  /** Old claim → the name it was first (moved disks keep it). */
  roots?: Map<string, string>;
}

/**
 * Moves disks to another datastore: the new DataVolumes are created here,
 * the rest is a staged task ("diskMove") the resolver advances, so it goes
 * on after a reload. Live: blank disks, then the VM points at them with
 * updateVolumesStrategy Migration and KubeVirt copies while the guest runs.
 * Powered off: copies (CDI clones), and the VM is changed only when they
 * are complete. With `restart` the guest shuts down here, the copies are
 * made once it is off, and the VM starts again on them.
 */
export function moveDisks(i: MoveDisksInput) {
  const vm = i.vm;
  const ns = vm.metadata.namespace as string;
  const name = vm.metadata.name;
  const taken = new Set(i.taken);
  const plan = i.moves.map(m => {
    const newName = newDiskName(i.roots?.get(m.claim) ?? m.claim, m.claim, m.datastore, taken);
    taken.add(newName);
    return { move: { ...m, root: i.roots?.get(m.claim) ?? m.claim }, newName, spec: newDiskSpec(m, ns, i.live) };
  });
  const what = i.moves.length === 1 ? `disk ${i.moves[0].volume}` : `${i.moves.length} disks`;
  const restart = !i.live && !!i.restart;
  return runTask(
    {
      title: `Move ${what} to ${[...new Set(i.moves.map(m => m.datastore))].join(', ')}${restart ? ', powered off' : ''}`,
      target: { kind: 'vm', namespace: ns, name },
      until: {
        type: 'diskMove',
        namespace: ns,
        name,
        live: i.live,
        deleteOld: i.deleteOld,
        stage: restart ? 'stop' : 'copy',
        ...(restart ? { restart: true } : {}),
        moves: plan.map(p => ({ volume: p.move.volume, claim: p.move.claim, newName: p.newName, spec: p.spec, root: p.move.root })),
      },
      timeoutMs: 12 * 60 * 60 * 1000,
    },
    async () => {
      // A clone of a disk in use waits for it: shut the guest down first, the copies come at the next stage.
      if (restart) await kput(PATHS.vmSub(ns, name, 'stop'), {});
      else for (const p of plan) await kpost(PATHS.dv(ns), newDiskObject(vm, p.move, p.newName, i.live));
    }
  );
}

const startVm = (ns: string, name: string) =>
  kput(PATHS.vmSub(ns, name, 'start'), {}).catch((e: any) => {
    // Already running (started by someone else meanwhile).
    if (e?.status !== 409) throw e;
  });

/** Deletes disks, the DataVolume first (else CDI makes the claim again). Those of a protected VM carry its protection label. */
async function deleteDisks(ns: string, claims: string[]) {
  const gone = (e: any) => (e?.status === 404 ? undefined : Promise.reject(e));
  for (const c of claims) {
    await labelDisks(ns, [c], false).catch(() => undefined);
    await kdelete(PATHS.dv(ns, c)).catch(gone);
    await kdelete(PATHS.pvc(ns, c)).catch(gone);
  }
}

/** Deletes the copies of an unfinished powered-off move; never a disk without its A_MOVING mark: the VM uses it, or did. */
async function deleteCopies(ns: string, copies: string[]) {
  for (const c of copies) {
    const dv = await kreq<Obj>(PATHS.dv(ns, c)).catch(e => (e?.status === 404 ? null : Promise.reject(e)));
    if (!dv) continue;
    if (!dv.metadata.annotations?.[A_MOVING]) throw new Error(`${c} is not marked as an unfinished copy`);
    await deleteDisks(ns, [c]);
  }
}

/** Cancels a powered-off disk move from its copies (diskMoveHold), whoever started it: the page that did sees them gone. */
export function cancelDiskMove(vm: VM, copies: Obj[]) {
  const ns = vm.metadata.namespace as string;
  return runTask({ title: 'Cancel disk move', target: { kind: 'vm', namespace: ns, name: vm.metadata.name } }, () => deleteCopies(ns, copies.map(c => c.metadata.name)));
}

/** Waits (a minute at most) until no pod uses the claims: the pod of a deleted copy takes a moment to go. */
async function released(ns: string, claims: string[]) {
  for (let i = 0; i < 20; i++) {
    const pods = await kreq<{ items?: Obj[] }>(`/api/v1/namespaces/${ns}/pods`).catch(() => null);
    const uses = (p: Obj) =>
      !['Succeeded', 'Failed'].includes(p.status?.phase) && (p.spec?.volumes ?? []).some((v: any) => claims.includes(v.persistentVolumeClaim?.claimName));
    if (!pods?.items?.some(uses)) return;
    await new Promise(r => window.setTimeout(r, 3000));
  }
}

const inFlight = new Set<string>();

/**
 * Ends a powered-off move with the VM on its old disks. The copies go
 * first: CDI would retry them, and their pod and the VM's take a shared
 * disk from each other. Then the VM starts again, when the move shut it down.
 */
async function endOnOldDisks(t: Task, why: string, startAgain: boolean, status: 'failed' | 'warning' = 'failed') {
  const u = t.until as DiskMoveUntil;
  inFlight.add(t.id);
  let doing = 'Deleting the copy';
  try {
    await deleteCopies(u.namespace, u.moves.map(m => m.newName));
    if (startAgain) {
      doing = 'Starting the VM again';
      await released(u.namespace, u.moves.map(m => m.claim));
      await startVm(u.namespace, u.name);
    }
    tasks.update(t.id, { status, message: `${why}. The VM ${startAgain ? 'starts again' : 'stays'} on its old disk${u.moves.length === 1 ? '' : 's'}.` });
  } catch (e) {
    tasks.update(t.id, { status: 'failed', message: `${why}. ${doing} failed: ${errorText(e)}` });
  } finally {
    inFlight.delete(t.id);
  }
}

/** One step of a staged disk move (called by the task resolver every few seconds). */
export function advanceDiskMove(t: Task, w: UntilWorld) {
  const u = t.until as DiskMoveUntil;
  if (inFlight.has(t.id)) return;
  const step = diskMoveStep(u, w);
  const copying = !u.live && u.stage === 'copy';
  // Shut down for the move and still off: it starts again if the move ends here.
  const startAgain = !!u.restart && w.vmPower(u.namespace, u.name)?.kind === 'off';
  if (step.kind === 'wait') {
    tasks.update(t.id, { progress: step.progress, message: step.message });
    if (!copying) return;
    if (!tasks.canCancel(t.id))
      tasks.setCancel(t.id, () => {
        if (!inFlight.has(t.id)) void endOnOldDisks(t, 'Cancelled', startAgain, 'warning');
      });
    // Deleted (the move was cancelled elsewhere), or the list does not show it yet.
    const missing = u.moves.find(m => !w.dataVolume(u.namespace, m.newName));
    if (missing) {
      inFlight.add(t.id);
      kreq(PATHS.dv(u.namespace, missing.newName))
        .catch(e => (e?.status === 404 ? endOnOldDisks(t, 'The copy was cancelled', startAgain) : undefined))
        .finally(() => inFlight.delete(t.id));
    }
    return;
  }
  if (copying) tasks.setCancel(t.id, null);
  if (step.kind === 'failed') {
    if (copying) void endOnOldDisks(t, step.message, startAgain);
    else tasks.update(t.id, { status: 'failed', message: step.message });
    return;
  }
  if (step.kind === 'done') {
    tasks.update(t.id, { status: 'done', message: step.message ?? 'The VM uses the new disks' });
    return;
  }
  inFlight.add(t.id);
  const run = async () => {
    if (step.kind === 'create') {
      const latest = await kreq<VM>(PATHS.vm(u.namespace, u.name));
      for (const m of u.moves)
        await kpost(PATHS.dv(u.namespace), newDiskFromSpec(latest, m.root ?? m.claim, m.newName, m.spec)).catch((e: any) => {
          // Made by an earlier pass (another Hangar page, or before a reload).
          if (e?.status !== 409) throw e;
        });
      tasks.update(t.id, { until: { ...u, stage: 'copy' }, message: 'Copying the disk' });
      return;
    }
    if (step.kind === 'swap') {
      const latest = await kreq<VM>(PATHS.vm(u.namespace, u.name));
      const vols: any[] = latest.spec?.template?.spec?.volumes ?? [];
      const already = u.moves.every(m => vols.find(v => v.name === m.volume)?.dataVolume?.name === m.newName);
      if (!already) {
        // From here on nothing may delete the copies (deleteCopies); one that is gone ends the move here.
        if (!u.live) for (const m of u.moves) await kmerge(PATHS.dv(u.namespace, m.newName), { metadata: { annotations: { [A_MOVING]: null } } });
        const next = swapDisks(
          latest,
          u.moves.map(m => ({ move: { volume: m.volume, claim: m.claim, datastore: '', sizeBytes: 0 }, newName: m.newName, spec: m.spec })),
          u.live
        );
        await kreq(PATHS.vm(u.namespace, u.name), { method: 'PUT', body: { apiVersion: 'kubevirt.io/v1', kind: 'VirtualMachine', ...next, status: undefined } });
      }
      if (u.restart) await startVm(u.namespace, u.name);
      if (u.live) tasks.update(t.id, { until: { ...u, stage: 'switch' }, message: 'Starting the copy', progress: undefined });
      else if (u.deleteOld) tasks.update(t.id, { until: { ...u, stage: 'cleanup' } });
      else tasks.update(t.id, { status: 'done', message: u.restart ? 'The VM runs on the new disks' : 'The VM uses the new disks' });
      return;
    }
    // cleanup: the old disks; their data lives on in the new ones.
    await deleteDisks(u.namespace, u.moves.map(m => m.claim));
    tasks.update(t.id, { status: 'done', message: `The VM uses the new disks; old disk${u.moves.length === 1 ? '' : 's'} deleted` });
  };
  run()
    .catch(e => tasks.update(t.id, { status: 'failed', message: errorText(e) }))
    .finally(() => inFlight.delete(t.id));
}

/**
 * Puts the old disks back in a VM whose live disk move cannot end
 * (stuckDiskMove): the VM names its old claims again, KubeVirt calls the
 * volume change off, and its Pending migrations go. With `deleteNew`, the
 * new disks, never written, go too.
 */
export function putOldDisksBack(vm: VM, stuck: StuckDiskMove, dvs: Map<string, Obj>, opts: { deleteNew: boolean }) {
  const ns = vm.metadata.namespace as string;
  const name = vm.metadata.name;
  const gone = (e: any) => (e?.status === 404 ? undefined : Promise.reject(e));
  return runTask(
    { title: stuck.volumes.length === 1 ? 'Put the old disk back' : 'Put the old disks back', target: { kind: 'vm', namespace: ns, name } },
    async () => {
      const latest = await kreq<VM>(PATHS.vm(ns, name));
      const next = revertDiskMove(latest, stuck, dvs);
      await kreq(PATHS.vm(ns, name), { method: 'PUT', body: { apiVersion: 'kubevirt.io/v1', kind: 'VirtualMachine', ...next, status: undefined } });
      for (const m of stuck.migrations) await kdelete(PATHS.migrations(ns, m)).catch(gone);
      if (!opts.deleteNew) return;
      for (const v of stuck.volumes) {
        await kdelete(PATHS.dv(ns, v.newClaim)).catch(gone);
        await kdelete(PATHS.pvc(ns, v.newClaim)).catch(gone);
      }
    }
  );
}

/** The claims and DataVolumes in a folder (taken names) and the disks' first names. */
export function diskNames(ns: string, pvcs: Obj[], dvs: Obj[]): { taken: Set<string>; roots: Map<string, string> } {
  const taken = new Set<string>();
  const roots = new Map<string, string>();
  for (const o of [...pvcs, ...dvs]) {
    if (o.metadata.namespace !== ns) continue;
    taken.add(o.metadata.name);
    const r = o.metadata.annotations?.[A_MOVED_FROM];
    if (r) roots.set(o.metadata.name, r);
  }
  return { taken, roots };
}


/**
 * Memory requested by every pod on each host (what the scheduler counts),
 * read once when a placement dialog opens. Undefined when the user cannot
 * list pods: the verdicts then count VM pods only.
 */
export function usePodMemoryRequests(): Map<string, number> | undefined {
  const [m, setM] = React.useState<Map<string, number> | undefined>(undefined);
  React.useEffect(() => {
    let live = true;
    kreq<{ items: Obj[] }>('/api/v1/pods', { query: { fieldSelector: 'status.phase!=Succeeded,status.phase!=Failed' } })
      .then(list => {
        const out = new Map<string, number>();
        for (const p of list.items ?? []) {
          const node = p.spec?.nodeName;
          if (!node || p.metadata.deletionTimestamp) continue;
          out.set(node, (out.get(node) ?? 0) + podSum(p, 'requests', 'memory'));
        }
        if (live) setM(out);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return m;
}
