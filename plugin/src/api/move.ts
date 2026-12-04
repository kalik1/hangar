/*
 * Moving VMs and their disks: a powered-off move to another host (cold
 * migration), and moving disks to another datastore, live or powered off.
 * Live migration itself is A.migrate in actions.ts.
 */

import React from 'react';
import { setPolicies } from '../model/edit';
import {
  A_CANCELLED,
  A_MOVED_FROM,
  A_MOVING,
  alive,
  DiskMove,
  diskMoveStep,
  DiskMoveUntil,
  DiskSwitch,
  diskSwitches,
  LIVE_MOVE,
  newDiskFromSpec,
  newDiskName,
  newDiskSpec,
  noSwitchNotes,
  offMark,
  revertDiskMove,
  runsOn,
  StuckDiskMove,
  stuckDiskMove,
  swapDisks,
  switchedMove,
  switchNotes,
  switchProblem,
} from '../model/move';
import { pinnedHost, podSum } from '../model/placement';
import { Task, tasks, UntilWorld } from '../model/tasks';
import { Obj, VM } from '../model/types';
import { claimNames } from '../model/vm';
import { releaseDisksOf, runTask } from './actions';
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
  /** uid of the instance that runs now. */
  instance?: string;
  /** Delete the old disks once the VM uses the new ones. */
  deleteOld: boolean;
  /** Names already used by claims and DataVolumes in the folder. */
  taken: Set<string>;
  /** Old claim → the name it was first (moved disks keep it). */
  roots?: Map<string, string>;
}

/**
 * Moves disks to another datastore: a staged task ("diskMove") the resolver
 * advances, so it goes on after a reload. Live: blank disks, made here, then
 * the VM points at them with updateVolumesStrategy Migration and KubeVirt
 * copies while the guest runs. Powered off: copies (CDI clones), made once
 * the VM is off, and the VM is changed only when they are complete and it
 * has not run since. With `restart` the guest shuts down here, and the VM
 * starts again on them.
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
        stage: i.live ? 'copy' : 'stop',
        ...(i.live ? {} : { seen: Date.now() }),
        ...(restart ? { restart: true, instance: i.instance } : {}),
        moves: plan.map(p => ({ volume: p.move.volume, claim: p.move.claim, newName: p.newName, spec: p.spec, root: p.move.root })),
      },
      timeoutMs: 12 * 60 * 60 * 1000,
    },
    async () => {
      // Powered off, the copies come at the next stage, once the VM is off: a clone of a disk in use waits for it.
      if (restart) await kput(PATHS.vmSub(ns, name, 'stop'), {});
      if (i.live) for (const p of plan) await kpost(PATHS.dv(ns), newDiskFromSpec(vm, p.move.root, p.newName, p.spec, LIVE_MOVE));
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

/**
 * Deletes the new disks of an unfinished move. One without its A_MOVING mark
 * stays: it is not known to be unfinished. Said on the VM first, in the
 * version just read: whoever switches the VM to them at this moment is
 * refused, or this is.
 */
async function deleteCopies(ns: string, name: string, copies: string[], tries = 5): Promise<void> {
  const vm = await kreq<VM>(PATHS.vm(ns, name));
  if (copies.some(c => claimNames(vm).includes(c))) throw new Error('the VM uses it by now');
  const dvs: Obj[] = [];
  for (const c of copies) {
    const dv = await kreq<Obj>(PATHS.dv(ns, c)).catch(e => (e?.status === 404 ? null : Promise.reject(e)));
    if (dv?.metadata.annotations?.[A_MOVING]) dvs.push(dv);
  }
  if (!dvs.length) return;
  if (diskSwitches(vm).some(s => dvs.some(d => d.metadata.uid === s.disk))) throw new Error('the VM has used it');
  try {
    await kmerge(PATHS.vm(ns, name), { metadata: { resourceVersion: vm.metadata.resourceVersion, annotations: { [A_CANCELLED]: dvs.map(d => d.metadata.uid).join(' ') } } });
  } catch (e: any) {
    if (e?.status === 409 && tries > 1) return deleteCopies(ns, name, copies, tries - 1);
    throw e;
  }
  await deleteDisks(ns, dvs.map(d => d.metadata.name));
}

/** Cancels a powered-off disk move from its copies (diskMoveHold), whoever started it: the page that did sees them gone. */
export function cancelDiskMove(vm: VM, copies: Obj[]) {
  const ns = vm.metadata.namespace as string;
  const name = vm.metadata.name;
  return runTask({ title: 'Cancel disk move', target: { kind: 'vm', namespace: ns, name } }, () => deleteCopies(ns, name, copies.map(c => c.metadata.name)));
}

/** The VM, then its instance (null: none). In this order, for offMark. */
async function vmAndInstance(ns: string, name: string): Promise<[VM, Obj | null]> {
  const vm = await kreq<VM>(PATHS.vm(ns, name));
  return [vm, await kreq<Obj>(PATHS.vmi(ns, name)).catch(e => (e?.status === 404 ? null : Promise.reject(e)))];
}

/** Makes the copies of a powered-off VM's disks, and notes on them how it was off: the switch asks whether it ran since. */
async function makeCopies(u: DiskMoveUntil) {
  // KubeVirt says that the instance is gone a moment after it went.
  for (let i = 0; i < 10; i++) {
    const [vm, vmi] = await vmAndInstance(u.namespace, u.name);
    const mark = offMark(vm, vmi);
    if (mark) {
      for (const m of u.moves)
        await kpost(PATHS.dv(u.namespace), newDiskFromSpec(vm, m.root ?? m.claim, m.newName, m.spec, mark)).catch((e: any) => {
          // Made by an earlier pass (another Hangar page, or before a reload).
          if (e?.status !== 409) throw e;
        });
      return;
    }
    await new Promise(r => window.setTimeout(r, 3000));
  }
  throw new Error('KubeVirt does not say that the VM is off');
}

const podsIn = async (ns: string) => (await kreq<{ items?: Obj[] }>(`/api/v1/namespaces/${ns}/pods`)).items ?? [];

/** Waits (a minute at most) until no pod uses the claims: the pod of a deleted copy takes a moment to go. */
async function released(ns: string, claims: string[]) {
  for (let i = 0; i < 20; i++) {
    const pods = await podsIn(ns).catch(() => []);
    const uses = (p: Obj) =>
      !['Succeeded', 'Failed'].includes(p.status?.phase) && (p.spec?.volumes ?? []).some((v: any) => claims.includes(v.persistentVolumeClaim?.claimName));
    if (!pods.some(uses)) return;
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
    await deleteCopies(u.namespace, u.name, u.moves.map(m => m.newName));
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

/**
 * The end of a move whose VM names its new disks, from what the cluster shows
 * now: the page's lists can be behind, and it may have been closed for days.
 */
async function finish(t: Task, u: DiskMoveUntil) {
  const [vm, vmi] = await vmAndInstance(u.namespace, u.name);
  const pods = vmi
    ? await podsIn(u.namespace).catch(e => {
        throw e?.status === 403 ? new Error(`Hangar cannot see which disk the VM runs on, so both are kept: ${errorText(e)}`) : e;
      })
    : [];
  const state = switchedMove(u, vm, vmi, pods);
  if (state.kind === 'wait') return tasks.update(t.id, { message: state.message });
  const old = u.moves.map(m => m.claim);
  const notes = diskSwitches(vm).filter(s => u.moves.some(m => m.newName === s.newClaim));
  const note = (list: DiskSwitch[]) => (list.length ? kmerge(PATHS.vm(u.namespace, u.name), { metadata: { annotations: switchNotes(list) } }) : undefined);
  if (state.kind === 'failed') {
    if (state.lost) {
      // A move that Hangar 0.2 started has no note: with one, the VM's page offers the old disk too.
      const missing = u.moves.filter(m => !notes.some(s => s.newClaim === m.newName));
      await note(missing.map(m => ({ volume: m.volume, oldClaim: m.claim, newClaim: m.newName })));
      await releaseDisksOf(vm, old);
    }
    return tasks.update(t.id, { status: 'failed', message: state.message });
  }
  // The proof goes with the instance: said on the VM before anything is deleted.
  await note(notes.filter(s => !s.complete).map(s => ({ ...s, complete: true })));
  if (!u.deleteOld) return tasks.update(t.id, { status: 'done', message: 'The VM uses the new disks' });
  for (const m of u.moves) {
    const dv = await kreq<Obj>(PATHS.dv(u.namespace, m.newName));
    if (dv.status?.phase !== 'Succeeded' || dv.metadata.deletionTimestamp) throw new Error(`The new disk ${m.newName} is not there any more, so the old one stays`);
  }
  // Unattached since the switch: someone may have given it to another VM.
  const user = (await kreq<{ items?: VM[] }>(PATHS.vm(u.namespace))).items?.find(v => claimNames(v).some(c => old.includes(c)));
  if (user) return tasks.update(t.id, { status: 'done', message: `The VM uses the new disks; the old one stays, ${user.metadata.name} uses it` });
  await deleteDisks(u.namespace, old);
  tasks.update(t.id, { status: 'done', message: `The VM uses the new disks; old disk${old.length === 1 ? '' : 's'} deleted` });
}

/** One step of a staged disk move (called by the task resolver every few seconds). */
export function advanceDiskMove(t: Task, w: UntilWorld) {
  const u = t.until as DiskMoveUntil;
  if (inFlight.has(t.id)) return;
  // Not once the VM names its new disks: how that ends, the cluster still shows.
  if (t.timeoutMs && Date.now() - t.started > t.timeoutMs && ['stop', 'copy'].includes(u.stage)) return tasks.update(t.id, { status: 'warning', message: 'Not confirmed yet: check the disks' });
  const step = diskMoveStep(u, w);
  const copying = !u.live && u.stage === 'copy';
  // Shut down for the move and still off: it starts again if the move ends here.
  const startAgain = !!u.restart && w.vmPower(u.namespace, u.name)?.kind === 'off';
  if (step.kind === 'wait') {
    tasks.update(t.id, { progress: step.progress, message: step.message, ...(u.stage === 'stop' ? { until: { ...u, seen: Date.now() } } : {}) });
    if (!copying && u.stage !== 'stop') return;
    if (!tasks.canCancel(t.id))
      tasks.setCancel(t.id, () => {
        if (!inFlight.has(t.id)) void endOnOldDisks(t, copying ? 'Cancelled' : 'Cancelled: the guest may still shut down', startAgain, 'warning');
      });
    if (!copying) return;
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
  if (tasks.canCancel(t.id)) tasks.setCancel(t.id, null);
  if (step.kind === 'failed') {
    if (copying) void endOnOldDisks(t, step.message, startAgain);
    else tasks.update(t.id, { status: 'failed', message: step.message });
    return;
  }
  inFlight.add(t.id);
  const run = async () => {
    if (step.kind === 'create') {
      await makeCopies(u);
      tasks.update(t.id, { until: { ...u, stage: 'copy' }, message: 'Copying the disk' });
      return;
    }
    if (step.kind === 'finish') return finish(t, u);
    const [latest, vmi] = await vmAndInstance(u.namespace, u.name);
    const dvs = u.moves.map(m => w.dataVolume(u.namespace, m.newName));
    // Switched by an earlier pass, whatever the VM names since.
    if (!dvs.every(d => diskSwitches(latest).some(s => s.disk === d?.metadata?.uid))) {
      // Being deleted: the next pass finds them gone.
      const cancelled = (latest.metadata.annotations?.[A_CANCELLED] ?? '').split(' ');
      if (dvs.some(d => cancelled.includes(d?.metadata?.uid))) return;
      const problem = switchProblem(u, latest, vmi, dvs.map(d => d?.metadata?.annotations?.[A_MOVING]));
      if (problem) return endOnOldDisks(t, problem, false);
      const next = swapDisks(
        latest,
        u.moves.map((m, i) => ({ move: { volume: m.volume, claim: m.claim, datastore: '', sizeBytes: 0 }, newName: m.newName, spec: m.spec, disk: dvs[i]?.metadata?.uid })),
        u.live,
        vmi
      );
      // With the resourceVersion just read: refused if the VM was started, or changed in any way, since.
      await kreq(PATHS.vm(u.namespace, u.name), { method: 'PUT', body: { apiVersion: 'kubevirt.io/v1', kind: 'VirtualMachine', ...next, status: undefined } });
    }
    if (u.restart) await startVm(u.namespace, u.name);
    for (const m of u.moves) await kmerge(PATHS.dv(u.namespace, m.newName), { metadata: { annotations: { [A_MOVING]: null } } });
    // A restart may put the VM on an empty disk from here on: the old one must outlive even the VM. If this fails, finish and deleteVm do it.
    if (u.live) await releaseDisksOf(latest, u.moves.map(m => m.claim)).catch(() => undefined);
    tasks.update(t.id, { until: { ...u, stage: u.live ? 'switch' : 'cleanup' }, message: u.live ? 'Starting the copy' : 'The VM uses the new disks', progress: undefined });
  };
  run()
    .catch(e => {
      if (step.kind === 'create') return endOnOldDisks(t, `The copy could not be made: ${errorText(e)}`, startAgain);
      // Changed meanwhile, or the cluster did not answer: the next pass looks at the VM again.
      if (e?.status === 409 || e?.status === 408 || e?.status >= 500) return tasks.update(t.id, { message: errorText(e) });
      return tasks.update(t.id, { status: 'failed', message: errorText(e) });
    })
    .finally(() => inFlight.delete(t.id));
}

/**
 * Puts the old disks back in a VM whose live disk move needs it
 * (stuckDiskMove): the VM names its old claims again, KubeVirt calls the
 * volume change off, and its Pending migrations go. With `deleteNew`, the
 * new disks, never written, go too, if the VM is seen to run on the old
 * ones. A VM that runs on the new disk (`lost`) is powered off and on, and
 * that disk stays.
 */
export function putOldDisksBack(vm: VM, stuck: StuckDiskMove, dvs: Map<string, Obj>, opts: { deleteNew: boolean }) {
  const ns = vm.metadata.namespace as string;
  const name = vm.metadata.name;
  const one = stuck.volumes.length === 1;
  return runTask({ title: one ? 'Put the old disk back' : 'Put the old disks back', target: { kind: 'vm', namespace: ns, name } }, async () => {
    const [latest, vmi] = await vmAndInstance(ns, name);
    // A VM restarted since the page showed it: KubeVirt would copy the empty disk over the old one.
    const now = stuckDiskMove(latest, vmi, []);
    if (!now || !now.lost !== !stuck.lost) throw new Error('The VM changed meanwhile: look at its page again');
    for (const v of stuck.volumes)
      await kreq(PATHS.pvc(ns, v.oldClaim)).catch(e => {
        throw e?.status === 404 ? new Error(`The old disk ${v.oldClaim} is not there any more`) : e;
      });
    const next = revertDiskMove(latest, stuck, dvs);
    await kreq(PATHS.vm(ns, name), { method: 'PUT', body: { apiVersion: 'kubevirt.io/v1', kind: 'VirtualMachine', ...next, status: undefined } });
    for (const m of stuck.migrations) await kdelete(PATHS.migrations(ns, m)).catch(e => (e?.status === 404 ? undefined : Promise.reject(e)));
    if (stuck.lost) {
      await releaseDisksOf(latest, stuck.volumes.map(v => v.newClaim));
      if (alive(vmi)) await kput(PATHS.vmSub(ns, name, 'restart'), { gracePeriodSeconds: 0 });
      return;
    }
    if (!opts.deleteNew) return;
    const on = runsOn(vmi, await podsIn(ns));
    if (stuck.volumes.some(v => on.includes(v.newClaim) || !on.includes(v.oldClaim)))
      throw new Error(`The old disk${one ? ' is' : 's are'} back. The new one${one ? ' stays' : 's stay'}: Hangar cannot see that the VM does not run on ${one ? 'it' : 'them'}`);
    await deleteDisks(ns, stuck.volumes.map(v => v.newClaim));
  });
}

/** The other answer to a `lost` move: the new disks have the VM's data. Nothing is deleted. */
export function keepNewDisks(vm: VM, stuck: StuckDiskMove) {
  const ns = vm.metadata.namespace as string;
  const name = vm.metadata.name;
  return runTask({ title: stuck.volumes.length === 1 ? 'Keep the new disk' : 'Keep the new disks', target: { kind: 'vm', namespace: ns, name } }, () =>
    // Without the strategy KubeVirt, too, stops asking for the old disks.
    kmerge(PATHS.vm(ns, name), { metadata: { annotations: noSwitchNotes(stuck.volumes) }, spec: { updateVolumesStrategy: null } })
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
