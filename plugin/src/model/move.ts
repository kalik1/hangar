/*
 * Moving a VM's disks to another datastore ("storage migration"), as pure
 * functions: the new disk's name and DataVolume, and the VM with the disk
 * swapped. Two ways, chosen by the caller:
 *
 * - live: a blank disk on the target, then the VM's volume points at it
 *   with `updateVolumesStrategy: Migration`; KubeVirt copies the data while
 *   the guest runs (a migration with block copy, so only where another
 *   host can take the VM: diskMoveMode).
 * - powered off: a copy (CDI clone) of the old disk on the target, then the
 *   VM's volume points at the copy. A running VM that cannot move live is
 *   shut down first and started again after.
 *
 * The VM keeps owning its disks: the new one replaces the old entry in
 * dataVolumeTemplates, so deleting the VM still deletes it.
 */

import { clone } from './edit';
import { HostVerdict } from './placement';
import { isProtected, PROTECTED_LABEL } from './protection';
import { Until, UntilWorld } from './tasks';
import { Obj } from './types';
import { claimNames, cond, runStrategy } from './vm';
import { slugify } from './vmspec';

export interface DiskMove {
  /** The VM's volume name ("rootdisk"). */
  volume: string;
  /** The claim it uses now. */
  claim: string;
  /** Target StorageClass. */
  datastore: string;
  sizeBytes: number;
  /** The disk's first name, when it was moved before. */
  root?: string;
}

/** On a moved disk: the name of the disk it was first. */
export const A_MOVED_FROM = 'hangar.magesgate.com/moved-from';
/**
 * On the new disk of a move, until the VM uses it. Powered off: how the VM
 * was off when the copy was made (offMark), and it has to stay off. Live: LIVE_MOVE.
 */
export const A_MOVING = 'hangar.magesgate.com/moving';
export const LIVE_MOVE = 'live';
/** On the VM: uids of the new disks being deleted. No page may switch it to them. */
export const A_CANCELLED = 'hangar.magesgate.com/cancelled-copies';

/**
 * A free name for the new disk: "<root>-<datastore>", numbered if taken, at
 * most 63 characters. `root` is the disk's first name (a moved disk keeps it
 * in an annotation), so moving back and forth does not grow the name.
 */
export function newDiskName(root: string, claim: string, datastore: string, taken: Set<string>): string {
  const ds = slugify(datastore).slice(0, 20) || 'disk';
  const stem = `${root}-${ds}`.slice(0, 58).replace(/-+$/, '');
  if (!taken.has(stem) && stem !== claim) return stem;
  for (let i = 2; i < 100; i++) {
    const n = `${stem}-${i}`;
    if (!taken.has(n) && n !== claim) return n;
  }
  return `${stem}-${Date.now().toString(36)}`.slice(0, 63);
}

/** DataVolume spec of the new disk: blank (live copy) or a clone of the old claim (powered off). */
export function newDiskSpec(m: DiskMove, namespace: string, live: boolean): any {
  const gi = Math.max(1, Math.ceil(m.sizeBytes / 2 ** 30));
  return {
    source: live ? { blank: {} } : { pvc: { namespace, name: m.claim } },
    storage: { storageClassName: m.datastore, resources: { requests: { storage: `${gi}Gi` } } },
  };
}

/** The new disk's DataVolume, owned by the VM. `root`: the disk's first name; `moving`: its A_MOVING mark. */
export function newDiskFromSpec(vm: Obj, root: string, name: string, spec: any, moving: string): Obj {
  const ns = vm.metadata.namespace as string;
  return {
    apiVersion: 'cdi.kubevirt.io/v1beta1',
    kind: 'DataVolume',
    metadata: {
      name,
      namespace: ns,
      // A protected VM's new disk is protected too.
      ...(isProtected(vm) ? { labels: { [PROTECTED_LABEL]: 'true' } } : {}),
      annotations: { [A_MOVED_FROM]: root, [A_MOVING]: moving, 'cdi.kubevirt.io/storage.bind.immediate.requested': 'true' },
      ...(vm.metadata.uid
        ? {
            ownerReferences: [
              { apiVersion: 'kubevirt.io/v1', kind: 'VirtualMachine', name: vm.metadata.name, uid: vm.metadata.uid, controller: true, blockOwnerDeletion: true } as any,
            ],
          }
        : {}),
    },
    spec,
  };
}

/* ---------------------------------------- disks Hangar switched a VM to */

/**
 * On a VM, per volume: the disk Hangar switched it from and to, written in
 * the change that does it. It outlives the page, and tells a copy that was
 * finished from one that was only asked for, which KubeVirt's own record on
 * the VM (volumeUpdateState) does not.
 */
const SWITCHED = 'move.hangar.magesgate.com/';

export interface DiskSwitch {
  volume: string;
  oldClaim: string;
  newClaim: string;
  /** uid of the new disk. */
  disk?: string;
  /** The old disk was one of the VM's own (dataVolumeTemplates). */
  owned?: boolean;
  /** Live: the instance that ran on the old disk, and the last migration it had made. Only it can show that the copy was finished. */
  instance?: string;
  lastMigration?: string;
  /** The new disk holds everything: seen, not assumed. */
  complete?: boolean;
}

/** Every switch noted on the VM, also of disks it does not name any more. */
export function diskSwitches(vm: Obj): DiskSwitch[] {
  return Object.entries(vm.metadata.annotations ?? {}).flatMap(([k, v]) => {
    if (!k.startsWith(SWITCHED)) return [];
    try {
      return [{ ...JSON.parse(v as string), volume: k.slice(SWITCHED.length) }];
    } catch {
      return [];
    }
  });
}

/** The VM's annotations for these switches. */
export function switchNotes(list: DiskSwitch[]): Record<string, string> {
  return Object.fromEntries(list.map(({ volume, ...s }) => [SWITCHED + volume, JSON.stringify(s)]));
}

/** The same, to take them away. */
export function noSwitchNotes(volumes: { volume: string }[]): Record<string, null> {
  return Object.fromEntries(volumes.map(v => [SWITCHED + v.volume, null]));
}

/** The VM with each moved volume pointing at its new disk. Live: `vmi` is the instance KubeVirt copies for. */
export function swapDisks(vm: Obj, moves: { move: DiskMove; newName: string; spec: any; disk?: string }[], live: boolean, vmi?: Obj | null): Obj {
  const out = clone(vm);
  const own: any[] = vm.spec?.dataVolumeTemplates ?? [];
  out.metadata.annotations = {
    ...out.metadata.annotations,
    ...switchNotes(
      moves.map(({ move, newName, disk }) => ({
        volume: move.volume,
        oldClaim: move.claim,
        newClaim: newName,
        disk,
        owned: own.some(d => d.metadata?.name === move.claim),
        ...(live ? { instance: vmi?.metadata.uid, lastMigration: vmi?.status?.migrationState?.migrationUid } : { complete: true }),
      }))
    ),
  };
  out.spec ??= {};
  const t = (out.spec.template ??= {}).spec ?? (out.spec.template.spec = {});
  const vols: any[] = t.volumes ?? [];
  let templates: any[] = out.spec.dataVolumeTemplates ?? [];
  for (const { move, newName, spec } of moves) {
    const i = vols.findIndex(v => v.name === move.volume);
    if (i < 0) throw new Error(`The VM has no disk ${move.volume}`);
    const old = vols[i];
    const hotpluggable = old.dataVolume?.hotpluggable ?? old.persistentVolumeClaim?.hotpluggable;
    vols[i] = { name: move.volume, dataVolume: { name: newName, ...(hotpluggable ? { hotpluggable: true } : {}) } };
    templates = templates.filter(d => d.metadata?.name !== move.claim);
    templates.push({ metadata: { name: newName, ...(isProtected(vm) ? { labels: { [PROTECTED_LABEL]: 'true' } } : {}) }, spec });
  }
  t.volumes = vols;
  out.spec.dataVolumeTemplates = templates;
  if (live) out.spec.updateVolumesStrategy = 'Migration';
  else delete out.spec.updateVolumesStrategy;
  return out;
}

/* ------------------------------------------------------ how to move */

export type DiskMoveMode =
  /** It runs and another host can take it: KubeVirt copies the disks while it migrates there. */
  | { mode: 'live'; targets: string[] }
  /** Copies, then the VM uses them; `restart`: it runs now, so Hangar shuts it down first and starts it again after. */
  | { mode: 'offline'; restart: boolean; why?: string }
  | { mode: 'blocked'; why: string };

export interface DiskMoveModeInput {
  /** powerState(vm, vmi).kind and its label. */
  power: string;
  powerLabel: string;
  /** KubeVirt's StorageLiveMigratable on the running instance. */
  storageLive: boolean;
  /** The reason of a False LiveMigratable. */
  liveReason?: string;
  /** What the KubeVirt CR lacks for live disk moves (liveDiskMovesEnabled). */
  kubevirtMissing: string[];
  /** The Migrate dialog's per-host verdicts (placement). */
  hosts: HostVerdict[];
}

/**
 * Live only where KubeVirt can run the copy: it copies the disks of a
 * running VM during a migration to another host (the target pod must not
 * share the host with the source), so a host must be able to take the VM
 * live, its disks' place aside. On one host there is no live move: the VM
 * is shut down, its disks copied, and started again.
 */
export function diskMoveMode(i: DiskMoveModeInput): DiskMoveMode {
  if (i.power === 'off') return { mode: 'offline', restart: false };
  if (i.power !== 'on') return { mode: 'blocked', why: `The VM is ${i.powerLabel.toLowerCase()}: wait until it is powered off or running.` };
  const others = i.hosts.filter(h => !h.current);
  const targets = others.filter(h => h.liveDiskMove.ok).map(h => h.host);
  const why = i.kubevirtMissing.length
    ? 'Live disk moves are not enabled in this cluster.'
    : i.liveReason === 'HostDeviceNotLiveMigratable'
    ? 'It uses a device of its host, so KubeVirt cannot copy its disks while it runs.'
    : !i.storageLive
    ? 'KubeVirt cannot copy its disks while it runs.'
    : others.length === 0
    ? 'This datacenter has one host: KubeVirt copies the disks of a running VM while it moves it to another host.'
    : !targets.length
    ? `No other host can take it while it runs (${others.map(h => `${h.host}: ${lowerFirst(h.liveDiskMove.reasons[0] ?? 'not available')}`).join('; ')}).`
    : undefined;
  return why ? { mode: 'offline', restart: true, why } : { mode: 'live', targets };
}

const lowerFirst = (x: string) => x.charAt(0).toLowerCase() + x.slice(1);

/* ------------------------------------------- a live move that cannot end */

export interface StuckDiskMove {
  /** Each volume: the claim the guest still runs on, and the new one the VM names. */
  volumes: { volume: string; oldClaim: string; newClaim: string }[];
  /** KubeVirt's kubevirt-workload-update migrations for it that have not finished. */
  migrations: string[];
  /** The guest does not run on the old disk any more, and nothing shows that the new one holds its data. */
  lost?: boolean;
}

const WORKLOAD_UPDATE = 'kubevirt-workload-update-';
const STUCK_AFTER = 5 * 60 * 1000;

function volumeClaim(v: any): string | undefined {
  return v?.dataVolume?.name ?? v?.persistentVolumeClaim?.claimName;
}

/** The claim a volume of the VM (or of its instance) names now. */
function claimOf(o: Obj | null | undefined, volume: string): string | undefined {
  return volumeClaim((o?.spec?.template?.spec ?? o?.spec)?.volumes?.find((v: any) => v.name === volume));
}

/** An instance that still writes disks, or will. */
export const alive = (vmi: Obj | null | undefined) => !!vmi && !['Succeeded', 'Failed'].includes(vmi.status?.phase);

/** The VM stopped or restarted on this new disk, and nothing shows that the copy to it was finished. */
const unproven = (s: DiskSwitch, vmi: Obj | null | undefined) => !s.complete && !(alive(vmi) && s.instance === vmi?.metadata.uid);

/** KubeVirt will not copy to this new disk: it left the instance on the old one, for a restart to change. That would start the empty disk. */
const refused = (s: DiskSwitch, vm: Obj, vmi: Obj | null | undefined) => !s.complete && claimOf(vmi, s.volume) === s.oldClaim && cond(vm, 'RestartRequired')?.status === 'True';

/**
 * A live disk move that needs the user. Either the VM stopped or restarted
 * on its new disk before the copy was seen to be finished (`lost`), or the
 * move cannot end, as Hangar 0.1.x started them where no other host could
 * take the VM (every single-host cluster): KubeVirt's VolumesChange stays
 * True, the VM names the new disk, still blank, while the guest runs on the
 * old one, and each kubevirt-workload-update migration stays Pending. A
 * restart would boot the blank disk. Null while a copy runs, or for the
 * first minutes of a move.
 */
export function stuckDiskMove(vm: Obj, vmi: Obj | null | undefined, migrations: Obj[], now = Date.now()): StuckDiskMove | null {
  const notes = diskSwitches(vm).filter(s => claimOf(vm, s.volume) === s.newClaim);
  const disksOf = (list: DiskSwitch[]) => ({ volumes: list.map(({ volume, oldClaim, newClaim }) => ({ volume, oldClaim, newClaim })), migrations: [] });
  const lost = notes.filter(s => unproven(s, vmi));
  if (lost.length) return { ...disksOf(lost), lost: true };
  const never = notes.filter(s => refused(s, vm, vmi));
  if (never.length) return disksOf(never);
  const c = cond(vm, 'VolumesChange');
  if (c?.status !== 'True') return null;
  const since = Date.parse(c.lastTransitionTime ?? '');
  if (alive(vmi) && isFinite(since) && now - since < STUCK_AFTER) return null;
  // The instance lists them; so does the VM (kept after the end: VolumesChange says whether it goes on).
  const migrated: any[] = vmi?.status?.migratedVolumes?.length
    ? vmi.status.migratedVolumes
    : vm.status?.volumeUpdateState?.volumeMigrationState?.migratedVolumes ?? [];
  const volumes = migrated
    .map(m => ({ volume: m.volumeName as string, oldClaim: m.sourcePVCInfo?.claimName as string, newClaim: m.destinationPVCInfo?.claimName as string }))
    .filter(x => x.volume && x.oldClaim && x.newClaim && x.oldClaim !== x.newClaim && claimOf(vm, x.volume) === x.newClaim);
  if (!volumes.length) return null;
  const open = migrations.filter(
    m =>
      m.metadata.namespace === vm.metadata.namespace &&
      m.spec?.vmiName === vm.metadata.name &&
      m.metadata.name.startsWith(WORKLOAD_UPDATE) &&
      !['Succeeded', 'Failed'].includes(m.status?.phase ?? '')
  );
  // A copy under way is not stuck.
  if (open.some(m => !['', 'Pending', 'Scheduling'].includes(m.status?.phase ?? ''))) return null;
  return { volumes, migrations: open.map(m => m.metadata.name), ...(alive(vmi) ? {} : { lost: true }) };
}

/**
 * The VM with the old disks back: each volume names its old claim again
 * (a DataVolume when there is one), the new disk's dataVolumeTemplates
 * entry goes, and the old one comes back when it was the VM's own. KubeVirt
 * then calls the volume change off. Not when the VM runs on the new disk
 * (`lost`): there it would copy that one over the old one, so the Migration
 * strategy goes too, and the change waits for a restart.
 */
export function revertDiskMove(vm: Obj, stuck: StuckDiskMove, dvs: Map<string, Obj>): Obj {
  const out = clone(vm);
  const ns = vm.metadata.namespace as string;
  const t = out.spec.template.spec;
  const vols: any[] = t.volumes ?? [];
  let templates: any[] = out.spec.dataVolumeTemplates ?? [];
  const notes = diskSwitches(vm);
  for (const { volume } of stuck.volumes) delete out.metadata.annotations?.[SWITCHED + volume];
  if (stuck.lost) delete out.spec.updateVolumesStrategy;
  for (const s of stuck.volumes) {
    const i = vols.findIndex(v => v.name === s.volume);
    if (i < 0) continue;
    const hot = vols[i].dataVolume?.hotpluggable ?? vols[i].persistentVolumeClaim?.hotpluggable;
    const oldDv = dvs.get(`${ns}/${s.oldClaim}`);
    vols[i] = oldDv
      ? { name: s.volume, dataVolume: { name: s.oldClaim, ...(hot ? { hotpluggable: true } : {}) } }
      : { name: s.volume, persistentVolumeClaim: { claimName: s.oldClaim, ...(hot ? { hotpluggable: true } : {}) } };
    templates = templates.filter(d => d.metadata?.name !== s.newClaim);
    const owned =
      notes.some(n => n.volume === s.volume && n.oldClaim === s.oldClaim && n.owned) ||
      (!!vm.metadata.uid && (oldDv?.metadata.ownerReferences ?? []).some(r => r.uid === vm.metadata.uid));
    if (oldDv && owned && !templates.some(d => d.metadata?.name === s.oldClaim))
      templates.push({ metadata: { name: s.oldClaim, ...(isProtected(vm) ? { labels: { [PROTECTED_LABEL]: 'true' } } : {}) }, spec: clone(oldDv.spec) });
  }
  t.volumes = vols;
  out.spec.dataVolumeTemplates = templates;
  return out;
}

/* ------------------------------------------------- staged disk moves */

export type DiskMoveUntil = Extract<Until, { type: 'diskMove' }>;

export type DiskMoveStep =
  | { kind: 'wait'; progress?: number; message: string }
  /** Powered off: the copies can be made. */
  | { kind: 'create' }
  | { kind: 'swap' }
  /** The VM names its new disks: what the cluster shows now says how it goes on (switchedMove). */
  | { kind: 'finish' }
  | { kind: 'failed'; message: string };

const COPY_TRIES = 3;
const COPY_IDLE = 10 * 60 * 1000;

/**
 * Why a copy will not end. CDI tries a failing copy again and again and its
 * DataVolume never says Failed: what tells is how often its pod restarted,
 * or that it has not run for long.
 */
export function copyFailure(dv: Obj | null | undefined, now = Date.now()): string | undefined {
  const st = dv?.status ?? {};
  if (st.phase === 'Succeeded') return undefined;
  const to = dv?.spec?.storage?.storageClassName;
  const what = `The copy${to ? ` to ${to}` : ''}`;
  const running = cond(dv, 'Running');
  if (st.phase === 'Failed') return running?.message || `${what} failed`;
  if (st.restartCount >= COPY_TRIES) return `${what} failed ${st.restartCount} times: check the free space there`;
  if (running?.status === 'False' && now - Date.parse(running.lastTransitionTime ?? '') > COPY_IDLE) {
    // No room in a quota is said on the Bound condition.
    const why = running.message || cond(dv, 'Bound')?.message;
    return `${what} does not run${why ? `: ${why}` : ''}`;
  }
  return undefined;
}

/** 0..100 over all the copies; undefined before the first one reports. */
function copyProgress(dvs: (Obj | null)[]): number | undefined {
  const ps = dvs.map(d => parseFloat(String(d?.status?.progress ?? ''))).filter(x => isFinite(x));
  return ps.length ? ps.reduce((a, b) => a + b, 0) / dvs.length : undefined;
}

/**
 * A powered-off disk move of the VM that is not over, whoever started it:
 * its copies, and why the VM must stay off meanwhile. On a shared
 * filesystem the copy's pod and the VM's take the disk from each other
 * (SELinux labels), and what the guest writes after the copy is lost.
 */
export function diskMoveHold(vm: Obj, dvs: Obj[]): { copies: Obj[]; reason: string } | null {
  const used = claimNames(vm);
  const copies = dvs.filter(
    d =>
      ![undefined, LIVE_MOVE].includes(d.metadata.annotations?.[A_MOVING]) &&
      !d.metadata.deletionTimestamp &&
      (d.metadata.ownerReferences ?? []).some(r => r.uid === vm.metadata.uid) &&
      !used.includes(d.metadata.name)
  );
  if (!copies.length) return null;
  const its = copies.length === 1 ? 'Its disk is' : 'Its disks are';
  const to = [...new Set(copies.map(d => d.spec?.storage?.storageClassName))].join(', ');
  const progress = copyProgress(copies);
  const state =
    copies.map(d => copyFailure(d)).find(Boolean) ??
    (copies.every(d => d.status?.phase === 'Succeeded')
      ? `${its} copied to ${to}, and the VM does not use the copy yet`
      : `${its} being copied to ${to}${progress === undefined ? '' : ` (${Math.round(progress)}%)`}`);
  return { copies, reason: `${state}. The VM can be powered on once the move is over or cancelled.` };
}

/**
 * How a powered-off VM is off: a value that a run of the VM changes, whoever
 * starts it and however short the run. Undefined: it runs, KubeVirt is about
 * to start it, or nothing tells. Read the VM before its instance.
 *
 * virt-controller (1.7 to 1.9, watch/vm/vm.go) gives each instance it makes a
 * finalizer, and takes it off only after it wrote the VM's status with the
 * instance there (updateStatus). So every run takes the VM's Ready condition
 * away from VMINotExists, and the condition comes back with a new time
 * (UpdateCondition keeps the time while status and reason are the same).
 * Values are compared for being equal, so clocks do not matter. A VM that is
 * Manual or Once keeps its finished instance: the next run has another uid.
 */
export function offMark(vm: Obj, vmi: Obj | null): string | undefined {
  const strategy = runStrategy(vm);
  // What was asked of a VM shows here until its instance does.
  if ((vm.status?.stateChangeRequests ?? []).some((r: any) => r.action === 'Start')) return undefined;
  if (vmi) {
    const over = ['Succeeded', 'Failed'].includes(vmi.status?.phase) && !vmi.metadata.deletionTimestamp;
    return over && ['Manual', 'Once'].includes(strategy) ? `vmi/${vmi.metadata.uid}` : undefined;
  }
  // Changed to RerunOnFailure, KubeVirt starts it once: until then the status has the one before.
  if (!['Halted', 'Manual'].includes(strategy) && !(strategy === 'RerunOnFailure' && vm.status?.runStrategy === strategy)) return undefined;
  const ready = cond(vm, 'Ready');
  return ready?.reason === 'VMINotExists' ? ready.lastTransitionTime : undefined;
}

/**
 * Why the VM must keep its old disks, or undefined when it may change over.
 * `marks`: how it was off when each copy was made (offMark).
 */
export function switchProblem(u: Pick<DiskMoveUntil, 'live' | 'moves'>, vm: Obj, vmi: Obj | null, marks: (string | undefined)[]): string | undefined {
  const vols: any[] = vm.spec?.template?.spec?.volumes ?? [];
  if (u.moves.some(m => volumeClaim(vols.find(v => v.name === m.volume)) !== m.claim)) return 'The VM does not use the copied disk any more';
  if (u.live) {
    // KubeVirt copies only for an instance that runs, and not before a pending restart: the VM would start from the empty disk.
    if (vmi?.status?.phase !== 'Running' || vmi.metadata.deletionTimestamp) return 'The VM stopped before its disk was copied: move it again';
    // KubeVirt would take the end of that migration, which copies no disk, for the end of the copy.
    if (vmi.status.migrationState && !vmi.status.migrationState.completed) return 'The VM is moving to another host: move its disk when it is there';
    return cond(vm, 'RestartRequired') ? 'The VM has a change that waits for a restart, and its disk cannot be copied before: restart it, then move the disk again' : undefined;
  }
  const mark = offMark(vm, vmi);
  return mark && marks.every(m => m === mark) ? undefined : 'The VM may have run since the copy started, and what it wrote then is not in the copy: move the disk again';
}

/** Power states of a VM that writes its disks, or is about to. */
const RUNS = ['starting', 'on', 'paused', 'migrating', 'stopping'];

/**
 * How long a move may go unwatched before its copies are made. Nothing in the
 * cluster tells whether a VM that is off now was started and stopped again
 * meanwhile. Hidden tabs run their timers once a minute.
 */
const UNWATCHED = 3 * 60 * 1000;

/** What a disk move needs next, from the live objects. */
export function diskMoveStep(u: DiskMoveUntil, w: UntilWorld): DiskMoveStep {
  if (u.stage === 'stop') {
    const p = w.vmPower(u.namespace, u.name);
    if (!p) return { kind: 'failed', message: 'The VM is gone' };
    const vmi = w.vmi?.(u.namespace, u.name);
    if (u.instance && vmi && vmi.metadata.uid !== u.instance) return { kind: 'failed', message: 'The VM was started again before its disk was copied: move it again' };
    if (p.kind === 'off') {
      if (Date.now() - (u.seen ?? 0) > UNWATCHED)
        return { kind: 'failed', message: 'Hangar was closed before the disk was copied, and the VM may have run since. It is powered off, on its old disk: move it again' };
      return { kind: 'create' };
    }
    if (!u.restart) return { kind: 'failed', message: 'The VM was started before its disk was copied' };
    return { kind: 'wait', message: 'Shutting down the guest' };
  }
  if (u.stage === 'copy') {
    const dvs = u.moves.map(m => w.dataVolume(u.namespace, m.newName));
    if (!u.live && RUNS.includes(w.vmPower(u.namespace, u.name)?.kind ?? '')) {
      const used = claimNames(w.vm?.(u.namespace, u.name) ?? { metadata: { name: u.name } });
      // Unless it runs on the copies already: another page of this browser got there first.
      if (!u.moves.every(m => used.includes(m.newName)))
        return { kind: 'failed', message: 'The VM was started while its disk was being copied, so the copy is no use. If a disk error suspended the VM, power it off and on' };
    }
    const failure = dvs.map(d => copyFailure(d)).find(Boolean);
    if (failure) return { kind: 'failed', message: failure };
    if (dvs.every(d => d?.status?.phase === 'Succeeded')) return { kind: 'swap' };
    return { kind: 'wait', progress: copyProgress(dvs), message: u.live ? 'Preparing the new disk' : 'Copying the disk' };
  }
  const vmi = w.vmi?.(u.namespace, u.name);
  if (u.stage === 'switch' && cond(vmi, 'VolumesChange')?.status === 'True') return { kind: 'wait', message: copyWords(w.vmMigration?.(u.namespace, u.name)?.status?.phase) };
  return { kind: 'finish' };
}

function copyWords(phase: string | undefined): string {
  if (phase === 'Failed') return 'Copy failed, KubeVirt retries';
  return phase === 'Running' || phase === 'TargetReady' ? 'Copying the disk while the VM runs' : 'Starting the copy';
}

/** The claims of the pod the instance runs in (virt-controller's CurrentVMIPod) and of the pods that attach its hot-plugged disks. */
export function runsOn(vmi: Obj | null, pods: Obj[]): string[] {
  const of = (uid: string | undefined) =>
    pods.filter(
      p => p.status?.phase === 'Running' && p.spec?.nodeName === vmi?.status?.nodeName && !!uid && (p.metadata.ownerReferences ?? []).some(r => r.uid === uid)
    );
  return of(vmi?.metadata.uid)
    .flatMap(p => [p, ...of(p.metadata.uid)])
    .flatMap(p => p.spec?.volumes ?? [])
    .flatMap((v: any) => v.persistentVolumeClaim?.claimName ?? []);
}

export type SwitchedMove =
  | { kind: 'wait'; message: string }
  /** The new disks hold everything, and the VM, if it runs, runs on them. */
  | { kind: 'complete' }
  /** `lost`: nothing shows that the new disks hold everything. Both stay. */
  | { kind: 'failed'; message: string; lost?: boolean };

/**
 * How a move goes on once the VM names its new disks, from the VM, its
 * instance and the pods just read. The old disk may go, and the move is
 * complete, only on direct proof; a powered-off copy had it before the switch.
 *
 * What a finished live copy leaves behind (KubeVirt 1.7 to 1.9): virt-handler
 * of the new host (migration-target.go, finalizeMigration) sets
 * migrationState.completed on the instance and takes migratedVolumes off it,
 * and the instance runs in the migration's pod, which mounts the new disk
 * only. All of it goes with the instance (its migrations too), so after a
 * restart nothing tells. What stays, the VM's volumeUpdateState, and what
 * the instance's volumeStatus names, KubeVirt writes when the copy is asked for.
 */
export function switchedMove(u: DiskMoveUntil, vm: Obj, vmi: Obj | null, pods: Obj[]): SwitchedMove {
  if (u.moves.some(m => claimOf(vm, m.volume) !== m.newName)) return { kind: 'failed', message: 'The VM does not use its new disk any more, so the old one stays' };
  const notes = u.moves.map(m => diskSwitches(vm).find(s => s.volume === m.volume && s.newClaim === m.newName));
  const on = runsOn(vmi, pods);
  // The pod runs a moment before the guest does.
  const onNew = vmi?.status?.phase === 'Running' && u.moves.every(m => on.includes(m.newName) && !on.includes(m.claim));
  if (notes.every(s => s?.complete))
    return onNew || (!u.restart && !alive(vmi)) ? { kind: 'complete' } : { kind: 'wait', message: 'Waiting for the VM to run on its new disk. The old one stays until then' };
  if (notes.some(s => !s || unproven(s, vmi)))
    return {
      kind: 'failed',
      lost: true,
      message:
        'The VM stopped or restarted before its copy was seen to be finished, so the new disk may be empty. Both disks are kept: if the VM does not start or misses data, put the old disk back from its page',
    };
  if (notes.some(s => s && refused(s, vm, vmi)))
    return { kind: 'failed', message: `KubeVirt does not copy this disk while the VM runs (${cond(vm, 'RestartRequired')?.message}). Do not restart the VM: put the old disk back from its page` };
  const { migrationState: last, migratedVolumes } = vmi?.status ?? {};
  const copied = last?.completed && !migratedVolumes?.length && notes.every(s => s?.lastMigration !== last.migrationUid);
  return copied && onNew ? { kind: 'complete' } : { kind: 'wait', message: copyWords(undefined) };
}
