/*
 * File transfer through RDP's clipboard, the parts without a browser or
 * IronRDP: what goes to the VM, what the VM copied, the transfers in the
 * console's Files panel and what they say.
 *
 * RDP copies files the way a clipboard does. To the VM: files and folders
 * dropped on the console or picked go on the VM's clipboard (IronRDP's
 * RdpFileTransferProvider announces them as FileGroupDescriptorW), and the
 * VM pulls them when the user pastes in a folder there, within 60 s (the
 * provider gives up then). From the VM: files copied there are listed (the
 * provider's files-available) and pulled when the user saves them.
 */

import { namesText, progressText } from '../../model/guestfiles';
import { formatBytes } from '../../model/units';
import type { TransferRow } from './transferRows';

/** The largest file Hangar copies either way (IronRDP's limit for downloads, applied to both). */
export const MAX_FILE_BYTES = 2 * 1024 ** 3;
/** A file name with its folders on RDP's clipboard (MS-RDPECLIP 2.2.5.2.3.1). */
export const MAX_NAME_CHARS = 259;
/** The VM must start pulling files this long after they are offered (IronRDP's paste window). */
export const PASTE_WINDOW_MS = 60_000;
/** IronRDP's handleDrop reads this many files and folders of a drop at most. */
export const DROP_ENTRY_LIMIT = 1000;

/** A file or folder on RDP's clipboard: IronRDP's FileInfo and DroppedFile, without the data. */
export interface FileEntry {
  /** Its name, without folders. */
  name: string;
  /** The folders it is in, within what was copied, separated by backslashes; absent at the top. */
  path?: string;
  size: number;
  /** Milliseconds since 1970, 0 when not known. */
  lastModified: number;
  isDirectory?: boolean;
}

/** Why a file did not go, in a word (problemText says it). */
export type Problem =
  | 'too-large'
  | 'name-too-long'
  | 'too-many'
  | 'not-pasted'
  | 'stalled'
  | 'timeout'
  | 'cancelled'
  | 'replaced'
  | 'refused'
  | 'not-taken'
  | 'interrupted'
  | 'unreadable'
  | 'vm-error'
  | 'storage'
  | 'ended'
  | 'failed';

/** A file left out of a transfer, by its name with its folders. */
export interface Left {
  name: string;
  problem: Problem;
}

/** Its name on RDP's clipboard: folders, a backslash, the name. */
export const clipboardName = (e: FileEntry) => (e.path ? `${e.path}\\${e.name}` : e.name);

/** Characters as RDP counts them (UTF-16 code points, like Rust's chars). */
const chars = (s: string) => Array.from(s).length;

/** The top-level names of a list of files and folders, in order. */
function topNames(entries: FileEntry[]): string[] {
  const names: string[] = [];
  for (const e of entries) {
    const top = e.path ? e.path.split('\\')[0] : e.name;
    if (!names.includes(top)) names.push(top);
  }
  return names;
}

export interface UploadPlan<T extends FileEntry> {
  /** What goes on the VM's clipboard. */
  offer: T[];
  /** What is left out, and why. */
  left: Left[];
  /** Files (not folders) and their bytes, in the offer. */
  files: number;
  bytes: number;
  /** "report.pdf", "report.pdf and photos", "a, b and 2 more". */
  title: string;
}

/**
 * What of the files and folders picked or dropped goes to the VM: not a
 * file over 2 GB, nor one whose name with its folders is longer than RDP
 * carries (IronRDP would skip it on the wire and the VM would get the
 * other files' contents under the wrong names).
 */
export function planUpload<T extends FileEntry>(entries: T[], { truncated = false } = {}): UploadPlan<T> {
  const offer: T[] = [];
  const left: Left[] = [];
  for (const e of entries) {
    const name = clipboardName(e);
    if (!e.isDirectory && e.size > MAX_FILE_BYTES) left.push({ name, problem: 'too-large' });
    else if (!e.name || chars(name) > MAX_NAME_CHARS) left.push({ name, problem: 'name-too-long' });
    else offer.push(e);
  }
  if (truncated) left.push({ name: `What comes after the first ${DROP_ENTRY_LIMIT} files and folders`, problem: 'too-many' });
  const files = offer.filter(e => !e.isDirectory);
  return {
    offer,
    left,
    files: files.length,
    bytes: files.reduce((n, e) => n + e.size, 0),
    title: namesText(topNames(entries)) || 'Nothing',
  };
}

/** A top-level file or folder of what the VM copied. */
export interface CopiedItem {
  name: string;
  isDirectory: boolean;
  /** Its files (a file: itself), with their place in the VM's list (what IronRDP downloads by). */
  files: { entry: FileEntry; index: number }[];
  /** Its folders, the item itself first, as paths from the top (to create on this computer). */
  dirs: string[];
  /** The files' bytes. */
  bytes: number;
}

/** What the VM copied, as the files and folders the user copied there. */
export function copiedItems(list: readonly FileEntry[]): CopiedItem[] {
  const items = new Map<string, CopiedItem>();
  const item = (name: string, isDirectory: boolean) => {
    let it = items.get(name);
    if (!it) {
      it = { name, isDirectory, files: [], dirs: [], bytes: 0 };
      items.set(name, it);
    }
    return it;
  };
  const addDir = (it: CopiedItem, path: string) => {
    const parts = path.split('\\');
    for (let i = 1; i <= parts.length; i++) {
      const d = parts.slice(0, i).join('\\');
      if (!it.dirs.includes(d)) it.dirs.push(d);
    }
  };
  list.forEach((entry, index) => {
    if (!entry.path) {
      const it = item(entry.name, !!entry.isDirectory);
      if (entry.isDirectory) addDir(it, entry.name);
      else {
        it.files.push({ entry, index });
        it.bytes += entry.size;
      }
      return;
    }
    const it = item(entry.path.split('\\')[0], true);
    it.isDirectory = true;
    addDir(it, entry.isDirectory ? `${entry.path}\\${entry.name}` : entry.path);
    if (!entry.isDirectory) {
      it.files.push({ entry, index });
      it.bytes += entry.size;
    }
  });
  return [...items.values()];
}

/** IronRDP's error message (RdpFileTransferProvider), as a problem. */
export function problemOf(message: string): Problem {
  if (/exceeds maximum download limit/i.test(message)) return 'too-large';
  if (/did not request the files in time/i.test(message)) return 'not-pasted';
  if (/stopped requesting the files/i.test(message)) return 'stalled';
  if (/rejected the file list/i.test(message)) return 'refused';
  if (/remote clipboard changed/i.test(message)) return 'interrupted';
  if (/read file chunk|file read timeout/i.test(message)) return 'unreadable';
  if (/timed out|lock expired/i.test(message)) return 'timeout';
  if (/remote failed to provide/i.test(message)) return 'vm-error';
  if (/storage|quota|finalize/i.test(message)) return 'storage';
  if (/disposed/i.test(message)) return 'ended';
  return 'failed';
}

/* ------------------------------------------------------- the transfers */

/** Files sent to the VM: one drop or pick. */
export interface Upload {
  kind: 'upload';
  id: number;
  title: string;
  files: number;
  bytes: number;
  /**
   * offering: on the VM's clipboard, not answered yet; paste: the VM took
   * them, waiting for the user to paste them there; copying: the VM pulls
   * them.
   */
  phase: 'offering' | 'paste' | 'copying' | 'done' | 'failed' | 'cancelled';
  at: number;
  /** When the paste window closes (paste). */
  deadline?: number;
  /** Bytes copied, and the file being copied. */
  done: number;
  current?: string;
  /** Left out before, or failed during. */
  left: Left[];
  problem?: Problem;
  /** The VM pasted files copied before once more. */
  again?: boolean;
}

/** A file or folder the VM copied, and its saving. */
export interface Download {
  kind: 'download';
  id: number;
  /** Which copy in the VM it belongs to (FilesState.offer while it is current). */
  offer: number;
  at: number;
  item: CopiedItem;
  phase: 'offered' | 'queued' | 'saving' | 'done' | 'failed' | 'cancelled';
  /** Where it is saved: a file the user picked, a folder the user picked, the browser's downloads. */
  where?: 'file' | 'folder' | 'downloads';
  done: number;
  current?: string;
  left: Left[];
  problem?: Problem;
}

export type Transfer = Upload | Download;

export interface FilesState {
  /** Newest first. */
  items: Transfer[];
  nextId: number;
  /** The VM's current list of copied files; 0 when none (another copy, no session). */
  offer: number;
  /** The VM copied files the panel has not shown yet. */
  unseen: boolean;
}

export const FILES_START: FilesState = { items: [], nextId: 1, offer: 0, unseen: false };

/** What goes to the VM, as the panel tells it. */
export interface UploadSummary {
  title: string;
  files: number;
  bytes: number;
  left: readonly Left[];
}

export type FilesEvent =
  /** Files went on the VM's clipboard. */
  | { type: 'offered'; plan: UploadSummary; at: number }
  /** Nothing of a drop or pick could go: it says why, and the VM's clipboard keeps what it had. */
  | { type: 'left-out'; plan: UploadSummary; at: number }
  /** The VM answered the offer: it has them. */
  | { type: 'accepted'; id: number; at: number }
  /** The VM pastes files that were copied before once more. */
  | { type: 'pasted-again'; plan: UploadSummary; at: number }
  | { type: 'progress'; id: number; done: number; current?: string }
  | { type: 'file-failed'; id: number; name: string; problem: Problem }
  | { type: 'finished'; id: number; outcome: 'done' | 'failed' | 'cancelled'; problem?: Problem }
  /** The VM copied files and folders. */
  | { type: 'vm-files'; files: readonly FileEntry[]; at: number }
  /** The VM copied something else (text, a picture). */
  | { type: 'vm-copied'; at: number }
  /** The user saves a copied item, there. */
  | { type: 'save'; id: number; where: NonNullable<Download['where']> }
  /** Its transfer starts. */
  | { type: 'started'; id: number }
  /** The session ended. */
  | { type: 'ended' }
  | { type: 'remove'; id: number }
  | { type: 'clear' }
  /** The panel showed what the VM copied. */
  | { type: 'seen' };

const RUNNING_UP: Upload['phase'][] = ['offering', 'paste', 'copying'];
const RUNNING_DOWN: Download['phase'][] = ['queued', 'saving'];

const finished = (t: Transfer) => t.phase === 'done' || t.phase === 'failed' || t.phase === 'cancelled';
const running = (t: Transfer) => (t.kind === 'upload' ? RUNNING_UP.includes(t.phase) : RUNNING_DOWN.includes(t.phase));
const tooLarge = (item: CopiedItem) => !item.isDirectory && item.files.some(f => f.entry.size > MAX_FILE_BYTES);

function update(s: FilesState, id: number, f: (t: Transfer) => Transfer): FilesState {
  return { ...s, items: s.items.map(t => (t.id === id ? f(t) : t)) };
}

export function filesReducer(s: FilesState, e: FilesEvent): FilesState {
  switch (e.type) {
    case 'offered': {
      // The provider replaces files still waiting for a paste (or being pasted).
      const items = s.items.map(t =>
        t.kind === 'upload' && !t.again && running(t) ? { ...t, phase: 'cancelled' as const, problem: 'replaced' as const } : t
      );
      const up: Upload = { kind: 'upload', id: s.nextId, ...e.plan, left: [...e.plan.left], phase: 'offering', at: e.at, done: 0 };
      return { ...s, items: [up, ...items], nextId: s.nextId + 1 };
    }
    case 'left-out': {
      const up: Upload = {
        kind: 'upload',
        id: s.nextId,
        ...e.plan,
        left: [...e.plan.left],
        phase: 'failed',
        problem: e.plan.left[0]?.problem ?? 'failed',
        at: e.at,
        done: 0,
      };
      return { ...s, items: [up, ...s.items], nextId: s.nextId + 1 };
    }
    case 'accepted':
      return update(s, e.id, t => (t.kind === 'upload' && t.phase === 'offering' ? { ...t, phase: 'paste', deadline: e.at + PASTE_WINDOW_MS } : t));
    case 'pasted-again': {
      const up: Upload = { kind: 'upload', id: s.nextId, ...e.plan, left: [...e.plan.left], phase: 'copying', at: e.at, done: 0, again: true };
      return { ...s, items: [up, ...s.items], nextId: s.nextId + 1 };
    }
    case 'progress':
      return update(s, e.id, t => {
        if (finished(t)) return t;
        if (t.kind === 'upload') return { ...t, phase: 'copying', deadline: undefined, done: e.done, current: e.current };
        return t.phase === 'saving' ? { ...t, done: e.done, current: e.current } : t;
      });
    case 'file-failed':
      return update(s, e.id, t => (finished(t) ? t : { ...t, left: [...t.left, { name: e.name, problem: e.problem }] }));
    case 'finished':
      return update(s, e.id, t => {
        if (finished(t)) return t;
        if (e.outcome === 'done') return { ...t, phase: 'done', current: undefined, deadline: undefined } as Transfer;
        const problem = e.outcome === 'cancelled' ? e.problem ?? 'cancelled' : e.problem ?? 'failed';
        return { ...t, phase: e.outcome, problem, current: undefined, deadline: undefined } as Transfer;
      });
    case 'vm-files': {
      const offer = s.nextId;
      const copied = copiedItems(e.files);
      const items: Download[] = copied.map((item, i) => ({
        kind: 'download',
        id: s.nextId + i,
        offer,
        at: e.at,
        item,
        phase: 'offered',
        done: 0,
        left: [],
      }));
      // What was not saved from the last copy is gone from the VM's clipboard.
      const kept = s.items.filter(t => !(t.kind === 'download' && t.phase === 'offered'));
      return { items: [...items, ...kept], nextId: s.nextId + copied.length, offer, unseen: copied.length > 0 };
    }
    case 'vm-copied': {
      const stale = (t: Transfer) => t.kind === 'download' && t.at < e.at;
      const items = s.items.filter(t => !(stale(t) && t.phase === 'offered'));
      const current = s.items.find(t => t.kind === 'download' && t.offer === s.offer);
      return { ...s, items, offer: current && stale(current) ? 0 : s.offer, unseen: items.length < s.items.length ? false : s.unseen };
    }
    case 'save':
      return update(s, e.id, t =>
        t.kind === 'download' && (t.phase === 'offered' || t.phase === 'failed' || t.phase === 'cancelled') && t.offer === s.offer
          ? { ...t, phase: 'queued', where: e.where, done: 0, left: [], problem: undefined }
          : t
      );
    case 'started':
      return update(s, e.id, t => (t.kind === 'download' && t.phase === 'queued' ? { ...t, phase: 'saving' } : t));
    case 'ended':
      return {
        ...s,
        offer: 0,
        unseen: false,
        items: s.items
          .filter(t => !(t.kind === 'download' && t.phase === 'offered'))
          .map(t => (running(t) ? ({ ...t, phase: 'failed', problem: 'ended', current: undefined, deadline: undefined } as Transfer) : t)),
      };
    case 'remove':
      return { ...s, items: s.items.filter(t => t.id !== e.id || !finished(t)) };
    case 'clear':
      return { ...s, items: s.items.filter(t => !finished(t)) };
    case 'seen':
      return s.unseen ? { ...s, unseen: false } : s;
  }
}

/** Files sent from this computer wait on the VM's clipboard or are being pasted: nothing else goes there meanwhile. */
export function holdingFiles(s: FilesState): boolean {
  return s.items.some(t => t.kind === 'upload' && !t.again && running(t));
}

/** The upload that holds the clipboard, if any. */
export function activeUpload(s: FilesState): Upload | undefined {
  return s.items.find((t): t is Upload => t.kind === 'upload' && !t.again && running(t));
}

/** Something is being saved or waits to be. */
export function downloading(s: FilesState): boolean {
  return s.items.some(t => t.kind === 'download' && running(t));
}

/** The next item to save, first asked first; none while one is being saved. */
export function nextQueued(s: FilesState): Download | undefined {
  if (s.items.some(t => t.kind === 'download' && t.phase === 'saving')) return undefined;
  const queued = s.items.filter((t): t is Download => t.kind === 'download' && t.phase === 'queued');
  return queued[queued.length - 1];
}

/* ------------------------------------------------------------ in words */

const PROBLEM_TEXT: Record<Problem, string> = {
  'too-large': 'Larger than 2 GB, the limit per file',
  'name-too-long': 'Its name with its folders is longer than 259 characters, the limit of RDP',
  'too-many': 'Not sent: a drop sends up to 1000 files and folders',
  'not-pasted': 'Not pasted in a folder of the VM within 60 s: send the files again',
  stalled: 'The VM stopped copying for 60 s: cancelled in the VM?',
  timeout: 'The VM stopped sending for too long',
  cancelled: 'Cancelled',
  replaced: 'Replaced by the files sent after',
  refused: 'The VM refused the files',
  'not-taken':
    'The VM did not take the files: its remote desktop may not allow copying files (in Windows, the policies “Do not allow Clipboard redirection” and “Do not allow drive redirection” turn it off)',
  interrupted: 'Something else was copied in the VM before the paste',
  unreadable: 'This computer could not read the file',
  'vm-error': 'The VM could not read the file',
  storage: 'This browser could not store the file: the disk is full, or the site may not store files',
  ended: 'The remote desktop session ended',
  failed: 'The copy failed',
};

/** A problem in a sentence. */
export function problemText(p: Problem): string {
  return PROBLEM_TEXT[p];
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** "3 files, 1.2 GiB", "1 file, 100 B". */
const filesText = (n: number, bytes: number) => `${n} ${n === 1 ? 'file' : 'files'}, ${formatBytes(bytes)}`;

const WHERE_TEXT: Record<NonNullable<Download['where']>, string> = {
  file: 'Saved',
  folder: 'Saved in the folder you chose',
  downloads: "Saved in the browser's downloads",
};

function uploadRow(t: Upload, now: number, rate?: number): TransferRow {
  const base = { id: `file-${t.id}`, source: 'files' as const, direction: 'to-vm' as const, icon: 'mdi:file-upload-outline', title: t.title };
  const cancel = [{ id: 'cancel', label: 'Cancel' }];
  const remove = [{ id: 'remove', label: 'Remove' }];
  const notes = t.left.length ? t.left.map(l => `${l.name}: ${lower(problemText(l.problem))}`) : undefined;
  const name = t.current && t.current !== t.title ? ` · ${t.current}` : '';
  switch (t.phase) {
    case 'offering':
      return { ...base, detail: 'Offering to the VM…', tone: 'waiting', progress: null, actions: cancel, notes };
    case 'paste': {
      const left = Math.max(0, Math.ceil(((t.deadline ?? now) - now) / 1000));
      return { ...base, detail: `Paste in a folder of the VM (Ctrl+V) within ${left} s`, tone: 'waiting', actions: cancel, notes };
    }
    case 'copying':
      return {
        ...base,
        detail: `Copying to the VM${t.again ? ' again' : ''} · ${progressText(t.done, t.bytes, rate)}${name}`,
        tone: 'active',
        progress: t.bytes > 0 ? Math.min(100, (t.done / t.bytes) * 100) : null,
        // Files pasted again cannot be stopped from here; the VM's copy dialog can.
        actions: t.again ? [] : cancel,
        notes,
      };
    case 'done':
      return { ...base, detail: `Copied to the VM · ${formatBytes(t.bytes)}`, tone: notes ? 'problem' : 'done', actions: remove, notes };
    default:
      return { ...base, detail: problemText(t.problem ?? 'failed'), tone: 'problem', actions: remove, notes };
  }
}

function downloadRow(t: Download, s: FilesState, rate?: number): TransferRow {
  const it = t.item;
  const base = { id: `file-${t.id}`, source: 'files' as const, direction: 'from-vm' as const, icon: it.isDirectory ? 'mdi:folder-outline' : 'mdi:file-outline', title: it.name };
  const size = it.isDirectory ? filesText(it.files.length, it.bytes) : formatBytes(it.bytes);
  const notes = t.left.length ? t.left.map(l => `${l.name}: ${lower(problemText(l.problem))}`) : undefined;
  const remove = { id: 'remove', label: 'Remove' };
  const current = t.offer === s.offer;
  switch (t.phase) {
    case 'offered':
      if (tooLarge(it)) return { ...base, detail: problemText('too-large'), tone: 'problem', actions: [] };
      return { ...base, detail: `Copied in the VM · ${size}`, tone: 'waiting', actions: [{ id: 'save', label: 'Save', primary: true }] };
    case 'queued':
      return { ...base, detail: 'Waiting for the transfer before it', tone: 'waiting', actions: [{ id: 'cancel', label: 'Cancel' }] };
    case 'saving': {
      const name = t.current && t.current !== it.name ? ` · ${t.current}` : '';
      return {
        ...base,
        detail: `Saving from the VM · ${progressText(t.done, it.bytes, rate)}${name}`,
        tone: 'active',
        progress: it.bytes > 0 ? Math.min(100, (t.done / it.bytes) * 100) : null,
        actions: [{ id: 'cancel', label: 'Cancel' }],
        notes,
      };
    }
    case 'done':
      return { ...base, detail: `${WHERE_TEXT[t.where ?? 'downloads']} · ${size}`, tone: notes ? 'problem' : 'done', actions: [remove], notes };
    default:
      return {
        ...base,
        detail: problemText(t.problem ?? 'failed'),
        tone: 'problem',
        // Still on the VM's clipboard: it can be saved again (not part of Save all).
        actions: current ? [{ id: 'retry', label: 'Try again', primary: true }, remove] : [remove],
        notes,
      };
  }
}

/**
 * The Files panel's rows, newest first; rates: bytes per second of the
 * running transfers, by id.
 */
export function transferRows(s: FilesState, now: number, rates: Record<number, number | undefined> = {}): TransferRow[] {
  return s.items.map(t => (t.kind === 'upload' ? uploadRow(t, now, rates[t.id]) : downloadRow(t, s, rates[t.id])));
}

/** The transfer by its row's id ("file-3"). */
export function transferOf(s: FilesState, rowId: string): Transfer | undefined {
  const m = /^file-(\d+)$/.exec(rowId);
  return m ? s.items.find(t => t.id === Number(m[1])) : undefined;
}

/** A name for a new file or folder where these are taken: "report (2).pdf", "photos (2)". */
export function freeName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let i = 2; ; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}
