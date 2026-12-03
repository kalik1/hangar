/*
 * The shared folder's drive: a folder of this computer, picked with the
 * File System Access API (Chrome, Edge), served to the VM through IronRDP's
 * drive redirection. IronRDP hands each file request of the VM to the page
 * (its drive request callback) and sends the page's answer back (its
 * driveReply extension); this module carries the requests out on the
 * folder, confined to it (drivePath.ts), one after the other in the order
 * they arrive, as IronRDP requires.
 *
 * What the VM writes goes into a writable of the file (Chromium keeps it in
 * a swap file next to it, `<name>.crswap`, hidden from the VM) and reaches
 * the file when the VM closes it, reads it back, renames or deletes it, or
 * when the folder stops being shared: writing a file in pieces costs one
 * copy of it, not one per piece. The folder gives no times for folders and
 * keeps no attributes; the drive reports a fixed size (DRIVE_BYTES), the
 * browser telling nothing of the disk's.
 */

import { readBlob } from '../../api/localfs';
import { confinePath, listQuery, namePattern } from './drivePath';
import { NT } from './ntstatus';

/* ------------------------------------------- IronRDP's drive protocol */

/** A file or folder in a reply. Times are Unix milliseconds (0: unknown). */
export interface DriveFileInfo {
  /** The entry's name (list replies only). */
  name?: string;
  dir: boolean;
  size: number;
  created: number;
  accessed: number;
  written: number;
  changed: number;
  /** FILE_ATTRIBUTE_* bits; none: IronRDP says directory or archive. */
  attributes?: number;
  deletePending?: boolean;
}

/** A request of the VM, as IronRDP's driveRequestCallback hands it over; `id` 0 takes no reply. */
export type DriveRequest = { id: number; deviceId: number; fileId: number } & (
  | {
      op: 'create';
      /** `\`-separated, from the drive's root. */
      path: string;
      desiredAccess: number;
      /** FILE_SUPERSEDE 0, OPEN 1, CREATE 2, OPEN_IF 3, OVERWRITE 4, OVERWRITE_IF 5. */
      disposition: number;
      /** FILE_DIRECTORY_FILE 0x1, FILE_NON_DIRECTORY_FILE 0x40, FILE_DELETE_ON_CLOSE 0x1000, ... */
      options: number;
      attributes: number;
      shareAccess: number;
    }
  | { op: 'close' | 'stat' | 'volume' | 'reset' }
  | { op: 'read'; offset: number; length: number }
  | { op: 'write'; offset: number; data: Uint8Array }
  /** `\dir\pattern`. */
  | { op: 'list'; path: string }
  | { op: 'setBasic'; created: number; accessed: number; written: number; changed: number; attributes: number }
  | { op: 'setSize'; size: number }
  | { op: 'setDelete'; delete: boolean }
  | { op: 'rename'; to: string; replace: boolean }
  | { op: 'announced'; accepted: boolean; resultCode: number }
);

/** The answer to a request, for IronRDP's driveReply. */
export interface DriveReply {
  id: number;
  /** NTSTATUS (ntstatus.ts). */
  status: number;
  /** create: the new handle. */
  fileId?: number;
  /** create: FILE_SUPERSEDED 0, OPENED 1, CREATED 2, OVERWRITTEN 3. */
  information?: number;
  /** read. */
  data?: Uint8Array;
  /** write: bytes written. */
  length?: number;
  /** create and stat. */
  stat?: DriveFileInfo;
  /** list. */
  entries?: DriveFileInfo[];
  /** volume: bytes. */
  total?: number;
  free?: number;
}

/* ------------------------------------- the File System Access API */

/** A folder's handle (FileSystemDirectoryHandle), as far as the drive uses it. */
export interface FolderHandle {
  readonly kind: 'directory';
  readonly name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FolderHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileEntryHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  values(): AsyncIterable<FolderHandle | FileEntryHandle>;
  move?(parent: FolderHandle, name: string): Promise<void>;
  isSameEntry?(other: FolderHandle | FileEntryHandle): Promise<boolean>;
}

/** A file's handle (FileSystemFileHandle). */
export interface FileEntryHandle {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<File>;
  createWritable(options?: { keepExistingData?: boolean }): Promise<WritableFile>;
  move?(parent: FolderHandle, name: string): Promise<void>;
  isSameEntry?(other: FolderHandle | FileEntryHandle): Promise<boolean>;
}

/** FileSystemWritableFileStream: nothing reaches the file before close(). */
export interface WritableFile {
  write(data: { type: 'write'; position: number; data: Uint8Array } | Blob): Promise<void>;
  truncate(size: number): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

type Entry = { kind: 'file'; handle: FileEntryHandle } | { kind: 'directory'; handle: FolderHandle };

const entryOf = (h: FolderHandle | FileEntryHandle): Entry =>
  h.kind === 'file' ? { kind: 'file', handle: h } : { kind: 'directory', handle: h };

/* ----------------------------------------------------- statuses */

/** A request that fails with this NTSTATUS. */
class DriveError extends Error {
  constructor(readonly status: number) {
    super(`NTSTATUS 0x${status.toString(16)}`);
  }
}

const isNamed = (e: unknown, ...names: string[]) =>
  !!e && typeof e === 'object' && names.includes(String((e as { name?: unknown }).name));

/** The NTSTATUS for a failure of the File System Access API. */
export function statusOf(e: unknown): number {
  if (e instanceof DriveError) return e.status;
  if (isNamed(e, 'NotFoundError')) return NT.OBJECT_NAME_NOT_FOUND;
  if (isNamed(e, 'TypeMismatchError')) return NT.OBJECT_TYPE_MISMATCH;
  // The user took the permission back, or the browser refuses this file.
  if (isNamed(e, 'NotAllowedError', 'SecurityError')) return NT.ACCESS_DENIED;
  if (isNamed(e, 'InvalidModificationError')) return NT.DIRECTORY_NOT_EMPTY;
  // Locked: another writer or a move holds it.
  if (isNamed(e, 'NoModificationAllowedError')) return NT.SHARING_VIOLATION;
  if (isNamed(e, 'QuotaExceededError')) return NT.DISK_FULL;
  if (isNamed(e, 'AbortError')) return NT.CANCELLED;
  // A name the browser does not allow.
  if (e instanceof TypeError) return NT.OBJECT_NAME_INVALID;
  return NT.UNSUCCESSFUL;
}

/* -------------------------------------------------------- the drive */

/** The size the drive reports, total and free: 1 TiB. */
export const DRIVE_BYTES = 2 ** 40;

// MS-SMB2 create dispositions and options.
const SUPERSEDE = 0;
const OPEN = 1;
const CREATE = 2;
const OPEN_IF = 3;
const OVERWRITE = 4;
const OVERWRITE_IF = 5;
const FILE_DIRECTORY_FILE = 0x1;
const FILE_NON_DIRECTORY_FILE = 0x40;
const FILE_DELETE_ON_CLOSE = 0x1000;
// Create replies' information.
const FILE_SUPERSEDED = 0;
const FILE_OPENED = 1;
const FILE_CREATED = 2;
const FILE_OVERWRITTEN = 3;

/** Chromium's swap files of writables in progress. */
const SWAP_FILE = /\.crswap$/i;
/** Entries whose metadata is fetched at once while listing. */
const LIST_PARALLEL = 16;

export interface DriveServer {
  /** IronRDP's request: carried out after the earlier ones; its reply goes to `reply`. */
  request(req: DriveRequest): void;
  /** Carries a request out after the earlier ones and gives its reply (null: none is due). */
  handle(req: DriveRequest): Promise<DriveReply | null>;
  /** The folder the drive shows from now on (null: none). The previous folder's open files are closed, what was written kept. */
  share(folder: FolderHandle | null): Promise<void>;
  /** The session ended: like share(null). */
  end(): Promise<void>;
}

/** An open handle of the VM. */
interface OpenFile {
  parts: string[];
  dir: boolean;
  deleteOnClose: boolean;
}

/** A file's writable while the VM writes it. */
interface Writer {
  stream: WritableFile;
  size: number;
  written: number;
}

const keyOf = (parts: string[]) => parts.join('\\');
const isUnder = (parts: string[], top: string[]) => top.every((p, i) => parts[i] === p) && parts.length >= top.length;

async function mapLimit<T, R>(items: T[], limit: number, f: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await f(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function byName(a: { name: string }, b: { name: string }): number {
  const rank = (n: string) => (n === '.' ? 0 : n === '..' ? 1 : 2);
  if (rank(a.name) !== rank(b.name)) return rank(a.name) - rank(b.name);
  const x = a.name.toUpperCase();
  const y = b.name.toUpperCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * A drive for one session: share() a folder, hand it IronRDP's requests,
 * give IronRDP the replies. Without a folder every request is answered
 * STATUS_DEVICE_NOT_READY.
 */
export function driveServer({
  reply,
  announced,
  now = Date.now,
}: {
  reply?: (r: DriveReply) => void;
  /** The VM's answer to the drive's announcement. */
  announced?: (accepted: boolean) => void;
  now?: () => number;
} = {}): DriveServer {
  let folder: FolderHandle | null = null;
  const open = new Map<number, OpenFile>();
  const writers = new Map<string, Writer>();
  const deletePending = new Set<string>();
  let nextId = 1;
  let queue: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
    const run = queue.then(job);
    queue = run.catch(() => undefined);
    return run;
  };

  const newId = () => {
    let id: number;
    do {
      id = nextId;
      nextId = nextId >= 0xffffffff ? 1 : nextId + 1;
    } while (open.has(id));
    return id;
  };

  const root = () => {
    if (!folder) throw new DriveError(NT.DEVICE_NOT_READY);
    return folder;
  };

  /** The folder at parts; a missing one (or a file on the way) is STATUS_OBJECT_PATH_NOT_FOUND. */
  async function walk(parts: string[]): Promise<FolderHandle> {
    let dir = root();
    for (const name of parts) {
      try {
        dir = await dir.getDirectoryHandle(name);
      } catch (e) {
        if (isNamed(e, 'NotFoundError', 'TypeMismatchError')) throw new DriveError(NT.OBJECT_PATH_NOT_FOUND);
        throw e;
      }
    }
    return dir;
  }

  /** The entry named name in dir, or null. */
  async function entryIn(dir: FolderHandle, name: string): Promise<Entry | null> {
    try {
      return { kind: 'file', handle: await dir.getFileHandle(name) };
    } catch (e) {
      if (isNamed(e, 'TypeMismatchError')) return { kind: 'directory', handle: await dir.getDirectoryHandle(name) };
      if (isNamed(e, 'NotFoundError')) return null;
      throw e;
    }
  }

  const parentOf = (parts: string[]) => walk(parts.slice(0, -1));
  const last = (parts: string[]) => parts[parts.length - 1];
  const fileAt = async (parts: string[]) => (await parentOf(parts)).getFileHandle(last(parts));

  /** What the VM sees of a file or folder: a file being written has the writer's size and time. */
  async function statOf(parts: string[], kind: Entry['kind'], file?: FileEntryHandle, name?: string): Promise<DriveFileInfo> {
    const k = keyOf(parts);
    const info = (dir: boolean, size: number, t: number): DriveFileInfo => ({
      ...(name !== undefined ? { name } : {}),
      dir,
      size,
      created: t,
      accessed: t,
      written: t,
      changed: t,
      ...(deletePending.has(k) ? { deletePending: true } : {}),
    });
    if (kind === 'directory') return info(true, 0, 0);
    const w = writers.get(k);
    if (w) return info(false, w.size, w.written);
    const f = await (file ?? (await fileAt(parts))).getFile();
    return info(false, f.size, f.lastModified);
  }

  /** The file's writer, opened on first use; fresh: the file emptied. */
  async function writer(parts: string[], file?: FileEntryHandle, fresh = false): Promise<Writer> {
    const k = keyOf(parts);
    let w = writers.get(k);
    if (w) {
      if (fresh) {
        await w.stream.truncate(0);
        w.size = 0;
        w.written = now();
      }
      return w;
    }
    const handle = file ?? (await fileAt(parts));
    const size = fresh ? 0 : (await handle.getFile()).size;
    w = { stream: await handle.createWritable({ keepExistingData: !fresh }), size, written: now() };
    writers.set(k, w);
    return w;
  }

  /** What was written to the file reaches it. */
  async function commit(k: string) {
    const w = writers.get(k);
    if (!w) return;
    writers.delete(k);
    await w.stream.close();
  }

  async function commitUnder(parts: string[]) {
    for (const k of [...writers.keys()]) if (isUnder(k.split('\\'), parts)) await commit(k);
  }

  async function abort(k: string) {
    const w = writers.get(k);
    if (!w) return;
    writers.delete(k);
    await w.stream.abort().catch(() => undefined);
  }

  /* ---------------------------------------------- the operations */

  type Result = Omit<DriveReply, 'id'>;
  const fail = (status: number): Result => ({ status });

  async function create(req: Extract<DriveRequest, { op: 'create' }>): Promise<Result> {
    const c = confinePath(req.path);
    if (c.ok === false) return fail(c.status);
    const parts = c.parts;
    const d = req.disposition;
    const wantDir = (req.options & FILE_DIRECTORY_FILE) !== 0;
    const wantFile = (req.options & FILE_NON_DIRECTORY_FILE) !== 0;
    const deleteOnClose = (req.options & FILE_DELETE_ON_CLOSE) !== 0;
    if (d < SUPERSEDE || d > OVERWRITE_IF) return fail(NT.INVALID_PARAMETER);
    if (deletePending.has(keyOf(parts))) return fail(NT.DELETE_PENDING);
    const parent = parts.length ? await parentOf(parts) : null;
    let entry: Entry | null = parent ? await entryIn(parent, last(parts)) : { kind: 'directory', handle: root() };
    let information: number;
    if (entry?.kind === 'directory') {
      if (d === CREATE) return fail(NT.OBJECT_NAME_COLLISION);
      // A folder is not a file, and is not emptied by opening it.
      if (wantFile || (d !== OPEN && d !== OPEN_IF)) return fail(NT.FILE_IS_A_DIRECTORY);
      if (deleteOnClose && !parts.length) return fail(NT.ACCESS_DENIED);
      information = FILE_OPENED;
    } else if (entry) {
      if (d === CREATE) return fail(NT.OBJECT_NAME_COLLISION);
      if (wantDir) return fail(NT.NOT_A_DIRECTORY);
      if (d === OPEN || d === OPEN_IF) information = FILE_OPENED;
      else {
        await writer(parts, entry.handle, true);
        information = d === SUPERSEDE ? FILE_SUPERSEDED : FILE_OVERWRITTEN;
      }
    } else {
      if (d === OPEN || d === OVERWRITE) return fail(NT.OBJECT_NAME_NOT_FOUND);
      const name = last(parts);
      entry = wantDir
        ? { kind: 'directory', handle: await parent!.getDirectoryHandle(name, { create: true }) }
        : { kind: 'file', handle: await parent!.getFileHandle(name, { create: true }) };
      information = FILE_CREATED;
    }
    const stat = await statOf(parts, entry.kind, entry.kind === 'file' ? entry.handle : undefined);
    const fileId = newId();
    open.set(fileId, { parts, dir: entry.kind === 'directory', deleteOnClose });
    return { status: NT.SUCCESS, fileId, information, stat };
  }

  async function list(path: string): Promise<Result> {
    const q = listQuery(path);
    if (q.ok === false) return fail(q.status);
    const dir = await walk(q.dir);
    const found: { name: string; entry?: Entry }[] = [];
    if (!/[*?<>"]/.test(q.pattern)) {
      const entry = await entryIn(dir, q.pattern);
      if (entry) found.push({ name: q.pattern, entry });
    } else {
      const matches = namePattern(q.pattern);
      if (q.dir.length) for (const dot of ['.', '..']) if (matches(dot)) found.push({ name: dot });
      for await (const h of dir.values()) {
        if (!SWAP_FILE.test(h.name) && matches(h.name)) found.push({ name: h.name, entry: entryOf(h) });
      }
    }
    found.sort(byName);
    const entries = await mapLimit(found, LIST_PARALLEL, ({ name, entry }) =>
      entry
        ? statOf([...q.dir, name], entry.kind, entry.kind === 'file' ? entry.handle : undefined, name)
        : statOf(q.dir, 'directory', undefined, name)
    );
    return { status: NT.SUCCESS, entries };
  }

  async function read(h: OpenFile, offset: number, length: number): Promise<Result> {
    if (h.dir) return fail(NT.INVALID_DEVICE_REQUEST);
    await commit(keyOf(h.parts));
    const f = await (await fileAt(h.parts)).getFile();
    const start = Math.min(offset, f.size);
    const end = Math.min(f.size, offset + length);
    const data = end > start ? new Uint8Array(await readBlob(f.slice(start, end))) : new Uint8Array(0);
    return { status: NT.SUCCESS, data };
  }

  async function write(h: OpenFile, offset: number, data: Uint8Array): Promise<Result> {
    if (h.dir) return fail(NT.INVALID_DEVICE_REQUEST);
    const w = await writer(h.parts);
    // An offset past 2^53 is FILE_WRITE_TO_END_OF_FILE: append.
    const position = offset > Number.MAX_SAFE_INTEGER ? w.size : offset;
    await w.stream.write({ type: 'write', position, data });
    w.size = Math.max(w.size, position + data.length);
    w.written = now();
    return { status: NT.SUCCESS, length: data.length };
  }

  async function setSize(h: OpenFile, size: number): Promise<Result> {
    if (h.dir || !(size >= 0)) return fail(NT.INVALID_PARAMETER);
    const w = await writer(h.parts);
    await w.stream.truncate(size);
    w.size = size;
    w.written = now();
    return { status: NT.SUCCESS };
  }

  async function setDelete(h: OpenFile, on: boolean): Promise<Result> {
    const k = keyOf(h.parts);
    if (!h.parts.length) return fail(NT.ACCESS_DENIED);
    if (!on) {
      deletePending.delete(k);
      return { status: NT.SUCCESS };
    }
    if (h.dir) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _ of (await walk(h.parts)).values()) return fail(NT.DIRECTORY_NOT_EMPTY);
    }
    deletePending.add(k);
    return { status: NT.SUCCESS };
  }

  async function copyEntry(src: Entry, to: FolderHandle, name: string): Promise<void> {
    if (src.kind === 'file') {
      const dst = await to.getFileHandle(name, { create: true });
      const w = await dst.createWritable({ keepExistingData: false });
      try {
        await w.write(await src.handle.getFile());
        await w.close();
      } catch (e) {
        await w.abort().catch(() => undefined);
        throw e;
      }
      return;
    }
    const dst = await to.getDirectoryHandle(name, { create: true });
    for await (const child of src.handle.values()) if (!SWAP_FILE.test(child.name)) await copyEntry(entryOf(child), dst, child.name);
  }

  /**
   * Moves with the browser's move() where it can, else copies and removes:
   * Chromium has no move() for folders in some versions, and headless
   * Chrome 124 refuses every move() with NotAllowedError. Without the
   * folder's permission the copy fails the same way; the copy goes through
   * the browser's own checks of written files.
   */
  async function moveEntry(src: Entry, from: FolderHandle, fromName: string, to: FolderHandle, toName: string) {
    if (typeof src.handle.move === 'function') {
      try {
        await src.handle.move(to, toName);
        return;
      } catch (e) {
        if (isNamed(e, 'NotFoundError', 'NoModificationAllowedError', 'QuotaExceededError')) throw e;
      }
    }
    await copyEntry(src, to, toName);
    await from.removeEntry(fromName, { recursive: true });
  }

  async function rename(h: OpenFile, toPath: string, replace: boolean): Promise<Result> {
    const from = h.parts;
    if (!from.length) return fail(NT.ACCESS_DENIED);
    const c = confinePath(toPath);
    if (c.ok === false) return fail(c.status);
    const to = c.parts;
    if (!to.length) return fail(NT.ACCESS_DENIED);
    if (keyOf(to) === keyOf(from)) return { status: NT.SUCCESS };
    if (h.dir && isUnder(to, from)) return fail(NT.INVALID_PARAMETER);
    const fromDir = await parentOf(from);
    const src = await entryIn(fromDir, last(from));
    if (!src) return fail(NT.OBJECT_NAME_NOT_FOUND);
    const toDir = await parentOf(to);
    const there = await entryIn(toDir, last(to));
    if (there && !(await there.handle.isSameEntry?.(src.handle))) {
      if (!replace) return fail(NT.OBJECT_NAME_COLLISION);
      if (there.kind === 'directory' || [...open.values()].some(o => keyOf(o.parts) === keyOf(to))) return fail(NT.ACCESS_DENIED);
      await abort(keyOf(to));
      await toDir.removeEntry(last(to));
    }
    await commitUnder(from);
    await moveEntry(src, fromDir, last(from), toDir, last(to));
    // Open handles and pending deletes below it follow it.
    const moved = (parts: string[]) => [...to, ...parts.slice(from.length)];
    for (const o of open.values()) if (isUnder(o.parts, from)) o.parts = moved(o.parts);
    for (const k of [...deletePending]) {
      const parts = k.split('\\');
      if (isUnder(parts, from)) {
        deletePending.delete(k);
        deletePending.add(keyOf(moved(parts)));
      }
    }
    return { status: NT.SUCCESS };
  }

  /** The VM closed a handle: the last one of a file writes it, or deletes it when asked to. */
  async function close(fileId: number) {
    const h = open.get(fileId);
    if (!h) return;
    open.delete(fileId);
    const k = keyOf(h.parts);
    if (h.deleteOnClose) deletePending.add(k);
    if ([...open.values()].some(o => keyOf(o.parts) === k)) return;
    if (deletePending.delete(k)) {
      await abort(k);
      if (h.parts.length) await (await parentOf(h.parts)).removeEntry(last(h.parts));
    } else await commit(k);
  }

  async function closeAll() {
    for (const id of [...open.keys()]) {
      try {
        await close(id);
      } catch (e) {
        console.warn('Hangar shared folder: closing a file failed', e);
      }
    }
    for (const k of [...writers.keys()]) await commit(k).catch(e => console.warn('Hangar shared folder: writing a file failed', e));
    deletePending.clear();
  }

  async function carry(req: DriveRequest): Promise<DriveReply | null> {
    switch (req.op) {
      case 'announced':
        announced?.(req.accepted);
        return null;
      case 'reset':
        await closeAll();
        return null;
      case 'close':
        try {
          await close(req.fileId);
        } catch (e) {
          // A close always succeeds for the VM.
          console.warn('Hangar shared folder: closing a file failed', e);
        }
        return req.id ? { id: req.id, status: NT.SUCCESS } : null;
    }
    if (!req.id) return null;
    try {
      return { id: req.id, ...(await operate(req)) };
    } catch (e) {
      return { id: req.id, status: statusOf(e) };
    }
  }

  async function operate(req: DriveRequest): Promise<Result> {
    root();
    if (req.op === 'create') return create(req);
    if (req.op === 'list') return list(req.path);
    if (req.op === 'volume') return { status: NT.SUCCESS, total: DRIVE_BYTES, free: DRIVE_BYTES };
    const h = open.get(req.fileId);
    if (!h) return fail(NT.INVALID_HANDLE);
    switch (req.op) {
      case 'stat':
        return { status: NT.SUCCESS, stat: await statOf(h.parts, h.dir ? 'directory' : 'file') };
      case 'read':
        return read(h, req.offset, req.length);
      case 'write':
        return write(h, req.offset, req.data);
      case 'setBasic':
        // Times and attributes are not kept: the browser cannot set them.
        return { status: NT.SUCCESS };
      case 'setSize':
        return setSize(h, req.size);
      case 'setDelete':
        return setDelete(h, req.delete);
      case 'rename':
        return rename(h, req.to, req.replace);
      default:
        return fail(NT.INVALID_DEVICE_REQUEST);
    }
  }

  const handle = (req: DriveRequest) => enqueue(() => carry(req));
  return {
    handle,
    request(req) {
      handle(req).then(r => r && reply?.(r), e => console.warn('Hangar shared folder: a request failed', e));
    },
    share: f =>
      enqueue(async () => {
        await closeAll();
        folder = f;
      }),
    end: () =>
      enqueue(async () => {
        await closeAll();
        folder = null;
      }),
  };
}
