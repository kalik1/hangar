/*
 * The remote desktop's file transfer in the console: the transfers
 * (fileTransfer.ts), IronRDP's provider of the running session
 * (fileProvider.ts) and this computer's files (api/localfs.ts).
 *
 * To the VM: files and folders dropped on the screen, or picked in the
 * Files panel, go on the VM's clipboard; the user pastes them in a folder
 * of the VM within 60 s. Meanwhile nothing else goes on the VM's clipboard
 * (holdFiles), and the screen says how long is left, with Cancel.
 *
 * From the VM: files and folders copied there are listed in the Files
 * panel, and saved one at a time when the user asks: into the file or
 * folder picked (Chrome, Edge), else as the browser's downloads.
 */

import React from 'react';
import { fsaDir, fsaSupported,LocalDir, pickDirectory, pickSaveFile, saveBlob, savePickerSupported } from '../../api/localfs';
import { RateMeter } from '../../model/guestfiles';
import type { ClipboardChannel } from './clipboardChannel';
import { DownloadStorage, DroppedFile, FileTransferProvider, IronStorage, pickedEntries, WritableFile } from './fileProvider';
import {
  activeUpload,
  CopiedItem,
  Download,
  downloading,
  DROP_ENTRY_LIMIT,
  FileEntry,
  FILES_START,
  FilesEvent,
  filesReducer,
  FilesState,
  freeName,
  holdingFiles,
  MAX_FILE_BYTES,
  nextQueued,
  planUpload,
  Problem,
  problemOf,
  transferOf,
  transferRows,
} from './fileTransfer';
import type { TransferRow } from './transferRows';

/** The VM answers an offer of files at once; without an answer it did not take them (file copy off in the guest). */
export const ACCEPT_MS = 10_000;
/** Progress reaches the panel this often at most. */
const PROGRESS_MS = 250;
/** How long a note stays in the status readout. */
const NOTE_MS = 5000;

const aborted = (e: unknown) => (e as Error)?.name === 'AbortError';
const messageOf = (e: unknown) => String((e as Error)?.message ?? e ?? '');

/** Where a saved item goes. */
type Target = { kind: 'file'; handle: WritableFile } | { kind: 'folder'; root: LocalDir } | { kind: 'downloads' };

export interface RdpFiles {
  state: FilesState;
  /** The Files panel's rows. */
  rows: TransferRow[];
  /** For the status readout: a copy running, or something the VM copied. */
  note: string | null;
  /** The console's storage for IronRDP's providers (mountRemoteDesktop). */
  storage: IronStorage;
  /** Files can go to the VM now; else why not. */
  canSend: boolean;
  whyNot: string;
  /** Files are dragged over the screen: whether they can be dropped. */
  dragging: 'ok' | 'not-now' | null;
  /** Files wait for the paste in the VM: the screen's line about it. */
  banner: { text: string } | null;
  /** A session opened, with its file transfer (or none); it ended. */
  attach(provider: FileTransferProvider | null): void;
  ended(): void;
  /** Files and folders picked in the Files panel. */
  sendPicked(files: File[]): void;
  /** A row's button. */
  action(rowId: string, actionId: string): void;
  /** Save everything the VM copied, in one folder where the browser allows it. */
  saveAll(): void;
  /** Cancel the files waiting for the paste (the screen's line). */
  cancelOffer(): void;
  dismissBanner(): void;
  seen(): void;
  clear(): void;
}

export function useRdpFiles({
  dropRef,
  desktop,
  channelOpen,
  holdFiles,
  vmCopiedAt,
  ownStorage,
}: {
  /** Where files can be dropped: the console's screen. */
  dropRef: React.RefObject<HTMLElement>;
  desktop: () => { clipboard: ClipboardChannel | null; focus(): void } | null;
  /** The VM opened its clipboard (useRdpClipboard). */
  channelOpen: boolean;
  /** Keeps Hangar's clipboard off the VM's while files wait there (useRdpClipboard). */
  holdFiles: (on: boolean) => void;
  /** When the VM last copied text or a picture. */
  vmCopiedAt: number | undefined;
  /** IronRDP's own storage (its detectStorageBackend), made on the first download saved in the browser. */
  ownStorage: () => Promise<IronStorage>;
}): RdpFiles {
  const [state, setState] = React.useState<FilesState>(FILES_START);
  const stateRef = React.useRef(state);
  const dispatch = React.useCallback((e: FilesEvent) => {
    stateRef.current = filesReducer(stateRef.current, e);
    setState(stateRef.current);
  }, []);

  const ownRef = React.useRef(ownStorage);
  ownRef.current = ownStorage;
  const [storage] = React.useState(() => new DownloadStorage(() => ownRef.current()));
  React.useEffect(() => () => void storage.close(), [storage]);

  const desktopRef = React.useRef(desktop);
  desktopRef.current = desktop;
  const providerRef = React.useRef<FileTransferProvider | null>(null);
  const [hasProvider, setHasProvider] = React.useState(false);
  const channelRef = React.useRef(channelOpen);
  channelRef.current = channelOpen;

  const [note, setNote] = React.useState<string | null>(null);
  const noteTimer = React.useRef(0);
  const flash = React.useCallback((text: string) => {
    window.clearTimeout(noteTimer.current);
    setNote(text);
    noteTimer.current = window.setTimeout(() => setNote(null), NOTE_MS);
  }, []);
  React.useEffect(() => () => window.clearTimeout(noteTimer.current), []);

  /* --------------------------------------------- progress and rates */

  const rates = React.useRef<Record<number, RateMeter>>({});
  const lastProgress = React.useRef<Record<number, number>>({});
  const progress = React.useCallback(
    (id: number, done: number, current?: string, force = false) => {
      const now = Date.now();
      (rates.current[id] ??= new RateMeter()).sample(done, now);
      if (!force && now - (lastProgress.current[id] ?? 0) < PROGRESS_MS) return;
      lastProgress.current[id] = now;
      dispatch({ type: 'progress', id, done, current });
    },
    [dispatch]
  );

  /* ------------------------------------------------------ to the VM */

  /** The upload of the current offer, or of a paste of the same files again. */
  const uploads = React.useRef(
    new Map<number, { id: number; again: boolean; files: number; complete: number; bytes: Map<number, number> }>()
  );
  const offer = React.useRef<{ id: number; timer: number; cancelled: boolean; notTaken: boolean } | null>(null);
  const offering = React.useRef(false);

  const sendEntries = React.useCallback(
    (entries: DroppedFile[], truncated = false) => {
      if (!entries.length) return;
      const provider = providerRef.current;
      if (!provider || !channelRef.current || downloading(stateRef.current)) {
        flash(whyNotRef.current);
        return;
      }
      const plan = planUpload(entries, { truncated });
      if (!plan.offer.length) {
        dispatch({ type: 'left-out', plan, at: Date.now() });
        return;
      }
      const id = stateRef.current.nextId;
      dispatch({ type: 'offered', plan, at: Date.now() });
      if (offer.current) window.clearTimeout(offer.current.timer);
      const mine = { id, timer: 0, cancelled: false, notTaken: false };
      offer.current = mine;
      let h: ReturnType<FileTransferProvider['uploadFiles']>;
      offering.current = true;
      try {
        h = provider.uploadFiles(plan.offer);
      } catch (e) {
        dispatch({ type: 'finished', id, outcome: 'failed', problem: problemOf(messageOf(e)) });
        return;
      } finally {
        offering.current = false;
      }
      const map = { id, again: false, files: plan.files, complete: 0, bytes: new Map<number, number>() };
      h.transferIds.forEach(transferId => uploads.current.set(transferId, map));
      // No answer: the guest does not take files (IronRDP sent nothing, or the VM ignores them).
      mine.timer = window.setTimeout(() => {
        const up = stateRef.current.items.find(t => t.id === id);
        if (up?.phase !== 'offering' || mine.cancelled) return;
        mine.notTaken = true;
        provider.cancelUpload();
      }, ACCEPT_MS);
      const forget = () => {
        window.clearTimeout(mine.timer);
        h.transferIds.forEach(transferId => uploads.current.delete(transferId));
        if (offer.current === mine) offer.current = null;
      };
      h.completion.then(
        () => {
          forget();
          const done = map.bytes.size ? [...map.bytes.values()].reduce((a, b) => a + b, 0) : plan.bytes;
          progress(id, done, undefined, true);
          dispatch({ type: 'finished', id, outcome: 'done' });
        },
        e => {
          forget();
          if (mine.notTaken) dispatch({ type: 'finished', id, outcome: 'failed', problem: 'not-taken' });
          else if (aborted(e)) dispatch({ type: 'finished', id, outcome: 'cancelled' });
          else dispatch({ type: 'finished', id, outcome: 'failed', problem: problemOf(messageOf(e)) });
        }
      );
    },
    [dispatch, flash, progress]
  );

  const cancelOffer = React.useCallback(() => {
    const provider = providerRef.current;
    const mine = offer.current;
    if (!provider || !mine) return;
    mine.cancelled = true;
    provider.cancelUpload();
    // The VM's clipboard still lists the files: an empty one replaces it.
    void desktopRef.current()?.clipboard?.send(null);
  }, []);

  /* ---------------------------------------------- the provider's events */

  const attach = React.useCallback(
    (provider: FileTransferProvider | null) => {
      providerRef.current = provider;
      setHasProvider(!!provider);
      if (!provider) return;
      provider.on('files-available', files => {
        dispatch({ type: 'vm-files', files, at: Date.now() });
        if (files.length) flash('The VM copied files: open Files to save them');
      });
      provider.on('format-list-response', ok => {
        const up = activeUpload(stateRef.current);
        if (ok && up?.phase === 'offering') dispatch({ type: 'accepted', id: up.id, at: Date.now() });
      });
      provider.on('upload-batch-started', (ids, dropped) => {
        if (offering.current) return;
        // The VM pastes files it pulled before once more.
        const plan = planUpload(dropped);
        const id = stateRef.current.nextId;
        dispatch({ type: 'pasted-again', plan, at: Date.now() });
        const map = { id, again: true, files: plan.files, complete: 0, bytes: new Map<number, number>() };
        ids.forEach(transferId => uploads.current.set(transferId, map));
      });
      provider.on('upload-progress', p => {
        const up = uploads.current.get(p.transferId);
        if (!up) return;
        up.bytes.set(p.fileIndex, p.bytesTransferred);
        progress(up.id, [...up.bytes.values()].reduce((a, b) => a + b, 0), p.fileName);
      });
      provider.on('upload-complete', (_file, _index, transferId) => {
        const up = uploads.current.get(transferId);
        if (!up?.again) return;
        up.complete++;
        if (up.complete >= up.files) {
          progress(up.id, [...up.bytes.values()].reduce((a, b) => a + b, 0), undefined, true);
          dispatch({ type: 'finished', id: up.id, outcome: 'done' });
        }
      });
      provider.on('error', err => {
        if (err.direction !== 'upload' || err.transferId === undefined || !err.fileName) return;
        const up = uploads.current.get(err.transferId);
        if (!up) return;
        dispatch({ type: 'file-failed', id: up.id, name: err.fileName, problem: problemOf(err.message) });
        if (up.again && ++up.complete >= up.files) dispatch({ type: 'finished', id: up.id, outcome: 'done' });
      });
      provider.on('download-progress', p => {
        const job = jobRef.current;
        if (job && job.transferId === p.transferId) progress(job.id, job.before + p.bytesTransferred, p.fileName);
      });
    },
    [dispatch, flash, progress]
  );

  const ended = React.useCallback(() => {
    providerRef.current = null;
    setHasProvider(false);
    if (offer.current) window.clearTimeout(offer.current.timer);
    offer.current = null;
    uploads.current.clear();
    if (jobRef.current) jobRef.current.cancelled = true;
    dispatch({ type: 'ended' });
  }, [dispatch]);

  // Hangar's clipboard stays off the VM's while files from this computer wait there.
  const holding = holdingFiles(state);
  const holdRef = React.useRef(holdFiles);
  holdRef.current = holdFiles;
  React.useEffect(() => holdRef.current(holding), [holding]);

  // The VM copied something else: what it copied before is gone from its clipboard.
  React.useEffect(() => {
    if (vmCopiedAt !== undefined) dispatch({ type: 'vm-copied', at: vmCopiedAt });
  }, [vmCopiedAt, dispatch]);

  /* ------------------------------------------------------- from the VM */

  const targets = React.useRef(new Map<number, Target>());
  const jobRef = React.useRef<{ id: number; transferId: number; before: number; cancelled: boolean } | null>(null);

  const queue = React.useCallback(
    (d: Download, target: Target) => {
      targets.current.set(d.id, target);
      dispatch({ type: 'save', id: d.id, where: target.kind });
    },
    [dispatch]
  );

  /** Save, within the click: where the browser lets Hangar write, the user picks a file or folder first. */
  const save = React.useCallback(
    async (d: Download) => {
      if (!providerRef.current) return;
      if (!d.item.isDirectory && savePickerSupported() && window.isSecureContext) {
        const handle = await pickSaveFile(d.item.name);
        if (handle) queue(d, { kind: 'file', handle });
        return;
      }
      if (d.item.isDirectory && fsaSupported() && window.isSecureContext) {
        const dir = await pickDirectory();
        if (dir) queue(d, { kind: 'folder', root: fsaDir(dir) });
        return;
      }
      queue(d, { kind: 'downloads' });
    },
    [queue]
  );

  const saveAll = React.useCallback(async () => {
    const s = stateRef.current;
    const offered = s.items.filter(
      (t): t is Download => t.kind === 'download' && t.phase === 'offered' && t.offer === s.offer && !t.item.files.some(f => !t.item.isDirectory && f.entry.size > MAX_FILE_BYTES)
    );
    if (!offered.length || !providerRef.current) return;
    let target: Target = { kind: 'downloads' };
    if (fsaSupported() && window.isSecureContext) {
      const dir = await pickDirectory();
      if (!dir) return;
      target = { kind: 'folder', root: fsaDir(dir) };
    }
    // First listed, first saved.
    for (const d of offered) queue(d, target);
  }, [queue]);

  // One item at a time, first asked first.
  const next = hasProvider ? nextQueued(state) : undefined;
  React.useEffect(() => {
    const provider = providerRef.current;
    if (!next || !provider || jobRef.current) return;
    const target = targets.current.get(next.id) ?? { kind: 'downloads' };
    const job = { id: next.id, transferId: 0, before: 0, cancelled: false };
    jobRef.current = job;
    dispatch({ type: 'started', id: next.id });
    runJob(provider, next.item, target, job, storage, {
      failed: (name, problem) => dispatch({ type: 'file-failed', id: job.id, name, problem }),
      progress: (done, current) => progress(job.id, done, current, true),
    }).then(outcome => {
      if (jobRef.current === job) jobRef.current = null;
      targets.current.delete(job.id);
      dispatch({ type: 'finished', id: job.id, ...outcome });
    });
  }, [next, dispatch, progress, storage]);

  /* ----------------------------------------------------- drag and drop */

  const [dragging, setDragging] = React.useState<'ok' | 'not-now' | null>(null);
  const canSend = hasProvider && channelOpen && !downloading(state);
  const canSendRef = React.useRef(canSend);
  canSendRef.current = canSend;
  const whyNot = !hasProvider
    ? 'Files go to the VM while connected, with File transfer on in the settings'
    : !channelOpen
    ? "Files go once the VM's clipboard is open, after the sign-in"
    : downloading(state)
    ? 'Wait for the files being saved from the VM, or cancel them'
    : '';
  const whyNotRef = React.useRef(whyNot);
  whyNotRef.current = whyNot;
  React.useEffect(() => {
    const el = dropRef.current;
    if (!el) return;
    let depth = 0;
    const files = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    const enter = (e: DragEvent) => {
      if (!files(e)) return;
      depth++;
      setDragging(canSendRef.current ? 'ok' : 'not-now');
    };
    const over = (e: DragEvent) => {
      if (!files(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = canSendRef.current ? 'copy' : 'none';
    };
    const leave = (e: DragEvent) => {
      if (!files(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setDragging(null);
    };
    const drop = (e: DragEvent) => {
      if (!files(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(null);
      const provider = providerRef.current;
      if (!provider || !canSendRef.current) {
        flash(whyNotRef.current);
        return;
      }
      provider.handleDrop(e).then(
        entries => {
          sendEntries(entries, entries.length >= DROP_ENTRY_LIMIT);
          desktopRef.current()?.focus();
        },
        () => flash('The browser did not give the dropped files')
      );
    };
    el.addEventListener('dragenter', enter);
    el.addEventListener('dragover', over);
    el.addEventListener('dragleave', leave);
    el.addEventListener('drop', drop);
    return () => {
      el.removeEventListener('dragenter', enter);
      el.removeEventListener('dragover', over);
      el.removeEventListener('dragleave', leave);
      el.removeEventListener('drop', drop);
    };
  }, [dropRef, sendEntries, flash]);

  /* ---------------------------------------------------------- the view */

  const up = activeUpload(state);
  const [now, setNow] = React.useState(() => Date.now());
  const ticking = up?.phase === 'paste';
  React.useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [ticking]);
  const [dismissed, setDismissed] = React.useState<number | null>(null);

  const rateOf = Object.fromEntries(Object.entries(rates.current).map(([id, m]) => [id, m.rate]));
  const rows = transferRows(state, now, rateOf);
  const running = state.items.find(t => t.phase === 'copying' || t.phase === 'saving');
  const total = running ? (running.kind === 'upload' ? running.bytes : running.item.bytes) : 0;
  const percent = running && total > 0 ? ` · ${Math.floor((running.done / total) * 100)}%` : '';
  const runningNote = running ? `${running.kind === 'upload' ? 'Copying to the VM' : 'Saving from the VM'}${percent}` : null;

  let banner: RdpFiles['banner'] = null;
  if (up && up.id !== dismissed && (up.phase === 'offering' || up.phase === 'paste')) {
    const left = up.phase === 'paste' ? Math.max(0, Math.ceil(((up.deadline ?? now) - now) / 1000)) : null;
    banner = {
      text:
        left === null
          ? `Sending ${up.title} to the VM's clipboard…`
          : `Paste ${up.title} in a folder of the VM (Ctrl+V) within ${left} s`,
    };
  }

  return {
    state,
    rows,
    note: note ?? runningNote,
    storage,
    canSend,
    whyNot,
    dragging,
    banner,
    attach,
    ended,
    sendPicked: files => sendEntries(pickedEntries(files) as DroppedFile[]),
    action: (rowId, actionId) => {
      const t = transferOf(stateRef.current, rowId);
      if (!t) return;
      if (actionId === 'remove') dispatch({ type: 'remove', id: t.id });
      else if ((actionId === 'save' || actionId === 'retry') && t.kind === 'download') void save(t);
      else if (actionId === 'cancel') {
        if (t.kind === 'upload') cancelOffer();
        else if (t.phase === 'queued') dispatch({ type: 'finished', id: t.id, outcome: 'cancelled' });
        else if (jobRef.current?.id === t.id) {
          jobRef.current.cancelled = true;
          providerRef.current?.cancelDownload(jobRef.current.transferId);
        }
      }
    },
    saveAll: () => void saveAll(),
    cancelOffer,
    dismissBanner: () => setDismissed(up?.id ?? null),
    seen: () => dispatch({ type: 'seen' }),
    clear: () => dispatch({ type: 'clear' }),
  };
}

/**
 * Saves one item the VM copied: its files one after the other, into the
 * target. Resolves with how it ended.
 */
async function runJob(
  provider: FileTransferProvider,
  item: CopiedItem,
  target: Target,
  job: { transferId: number; before: number; cancelled: boolean },
  storage: DownloadStorage,
  on: { failed(name: string, problem: Problem): void; progress(done: number, current?: string): void }
): Promise<{ outcome: 'done' | 'failed' | 'cancelled'; problem?: Problem }> {
  const single = !item.isDirectory;
  let saved = 0;
  let problem: Problem | undefined;
  try {
    // A folder: under a name not taken in the folder picked, with its empty folders too.
    const dirs = new Map<string, LocalDir>();
    let top = item.name;
    if (target.kind === 'folder') {
      const taken = new Set((await target.root.list()).map(e => e.name));
      top = freeName(item.name, taken);
      if (item.isDirectory) {
        for (const d of item.dirs) await dirOf(target.root, dirs, [top, ...d.split('\\').slice(1)]);
      }
    }
    for (const { entry, index } of item.files) {
      if (job.cancelled) return { outcome: 'cancelled' };
      const name = entry.path ? `${entry.path}\\${entry.name}` : entry.name;
      if (entry.size > MAX_FILE_BYTES) {
        problem = 'too-large';
        if (single) return { outcome: 'failed', problem };
        on.failed(name, problem);
        job.before += entry.size;
        continue;
      }
      let file: WritableFile | null = null;
      let parent: LocalDir | null = null;
      let fileName = entry.name;
      if (target.kind === 'file') file = target.handle;
      else if (target.kind === 'folder') {
        parent = item.isDirectory ? await dirOf(target.root, dirs, [top, ...(entry.path ?? '').split('\\').slice(1)]) : target.root;
        if (!item.isDirectory) fileName = top;
        file = await parent.handle(fileName);
      }
      storage.expect(file);
      on.progress(job.before, entry.name);
      const h = provider.downloadFile(entry as FileEntry, index);
      job.transferId = h.transferId;
      try {
        const blob = await h.completion;
        if (file && !storage.wrote) {
          // An empty file: IronRDP wrote nothing.
          const w = await file.createWritable();
          await w.close();
        }
        if (target.kind === 'downloads') saveBlob(blob, entry.name);
        saved++;
      } catch (e) {
        if (parent) await parent.remove(fileName, false).catch(() => undefined);
        if (job.cancelled || aborted(e)) return { outcome: 'cancelled' };
        problem = problemOf(messageOf(e));
        if (single || problem === 'ended' || problem === 'timeout') return { outcome: 'failed', problem };
        on.failed(name, problem);
      }
      job.before += entry.size;
      on.progress(job.before);
    }
  } catch (e) {
    if (job.cancelled) return { outcome: 'cancelled' };
    return { outcome: 'failed', problem: 'storage' };
  }
  return saved || !item.files.length ? { outcome: 'done' } : { outcome: 'failed', problem: problem ?? 'failed' };
}

/** The folder at these parts under root, made where missing. */
async function dirOf(root: LocalDir, made: Map<string, LocalDir>, parts: string[]): Promise<LocalDir> {
  let dir = root;
  for (let i = 0; i < parts.length; i++) {
    const key = parts.slice(0, i + 1).join('\\');
    let d = made.get(key);
    if (!d) {
      d = await dir.dir(parts[i], true);
      made.set(key, d);
    }
    dir = d;
  }
  return dir;
}
