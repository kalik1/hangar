/*
 * IronRDP's file transfer, as far as the console uses it: its
 * RdpFileTransferProvider (iron-remote-desktop-rdp, with Hangar's patch
 * file-transfer-cancel for Cancel), and the storage it writes downloads to.
 *
 * The provider buffers each download in a storage backend it is given.
 * Hangar's (DownloadStorage) writes it straight into the file the user
 * picked where the browser lets Hangar write files (the File System Access
 * API), and otherwise into IronRDP's own storage (the origin's private file
 * system, else memory), from which the browser then saves it. IronRDP
 * disposes the provider, and its storage, when a session ends; Hangar's
 * storage lives as long as the console, so files saved in the browser
 * stay readable after a reconnect.
 */

import type { FileEntry } from './fileTransfer';

/** A file or folder dropped or picked, with its data (IronRDP's DroppedFile). */
export interface DroppedFile extends FileEntry {
  /** null for a folder. */
  file: File | null;
}

/** IronRDP's TransferProgress. */
export interface TransferProgress {
  transferId: number;
  fileIndex: number;
  fileName: string;
  bytesTransferred: number;
  totalBytes: number;
}

/** IronRDP's FileTransferError. */
export interface TransferError {
  message: string;
  transferId?: number;
  fileIndex?: number;
  fileName?: string;
  direction?: 'download' | 'upload';
}

export interface ProviderEvents {
  'files-available': [FileEntry[]];
  'format-list-response': [boolean];
  'upload-batch-started': [Map<number, number>, DroppedFile[]];
  'upload-progress': [TransferProgress];
  'upload-complete': [File, number, number];
  'download-progress': [TransferProgress];
  error: [TransferError];
}

/** IronRDP's RdpFileTransferProvider, the parts the console uses. */
export interface FileTransferProvider {
  on<K extends keyof ProviderEvents>(event: K, handler: (...args: ProviderEvents[K]) => void): void;
  off<K extends keyof ProviderEvents>(event: K, handler: (...args: ProviderEvents[K]) => void): void;
  /** Offers files and folders to the VM; the completion settles when the VM pulled them all, or not. */
  uploadFiles(files: DroppedFile[]): { transferIds: Map<number, number>; completion: Promise<void> };
  /** Pulls one file the VM copied, by its place in the VM's list. */
  downloadFile(file: FileEntry, index: number): { transferId: number; completion: Promise<Blob> };
  /** Patch file-transfer-cancel. */
  cancelDownload(transferId: number): boolean;
  /** Patch file-transfer-cancel. */
  cancelUpload(): boolean;
  /** The files and folders of a drop; calls preventDefault. */
  handleDrop(event: DragEvent): Promise<DroppedFile[]>;
}

/** IronRDP's FileWriteHandle. */
export interface IronWriteHandle {
  write(chunk: Uint8Array): Promise<void>;
  finalize(): Promise<Blob>;
  abort(): Promise<void>;
  readonly bytesWritten: number;
}

/** IronRDP's FileStorageBackend. */
export interface IronStorage {
  readonly name: string;
  createWriteHandle(fileName: string, expectedSize: number): Promise<IronWriteHandle>;
  dispose(): Promise<void>;
}

/** A file Hangar may write (File System Access API): the one the user picked, or one in the folder the user picked. */
export interface WritableFile {
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(b: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> }>;
}

/**
 * The storage IronRDP's provider writes downloads to, for one console.
 * Downloads go one at a time: expect() says where the next one goes.
 */
export class DownloadStorage implements IronStorage {
  readonly name = 'hangar';
  private target: WritableFile | null = null;
  private fallback?: Promise<IronStorage>;
  /** The provider created a write handle for the download expected last (not for an empty file). */
  wrote = false;

  /** IronRDP's own storage, made when first needed (detectStorageBackend). */
  constructor(private readonly own: () => Promise<IronStorage>) {}

  /** The next download goes into this file; null: into IronRDP's own storage. */
  expect(target: WritableFile | null) {
    this.target = target;
    this.wrote = false;
  }

  async createWriteHandle(fileName: string, expectedSize: number): Promise<IronWriteHandle> {
    this.wrote = true;
    const target = this.target;
    if (!target) {
      this.fallback ??= this.own();
      return (await this.fallback).createWriteHandle(fileName, expectedSize);
    }
    const w = await target.createWritable();
    let written = 0;
    return {
      get bytesWritten() {
        return written;
      },
      async write(chunk) {
        await w.write(chunk);
        written += chunk.length;
      },
      async finalize() {
        await w.close();
        return target.getFile();
      },
      abort: () => w.abort().catch(() => undefined),
    };
  }

  /** IronRDP's provider disposes it with each session: what was saved stays until the console closes. */
  async dispose(): Promise<void> {
    /* close() does it */
  }

  /** The console closes: IronRDP's own storage goes (the origin's private files of these downloads). */
  async close(): Promise<void> {
    const f = this.fallback;
    this.fallback = undefined;
    if (f) await (await f.catch(() => null))?.dispose();
  }
}

/** A file from the file picker; with a folder picked, webkitRelativePath is "folder/sub/name". */
interface PickedFile {
  name: string;
  size: number;
  lastModified: number;
  webkitRelativePath?: string;
}

/**
 * What the file picker gave, as IronRDP sends it: each file with its
 * folders (backslashes), each folder listed once before what is in it.
 * The picker leaves out empty folders.
 */
export function pickedEntries<T extends PickedFile>(files: T[]): (FileEntry & { file: T | null })[] {
  const out: (FileEntry & { file: T | null })[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const parts = (f.webkitRelativePath || f.name).split('/').filter(Boolean);
    const dirs = parts.slice(0, -1);
    for (let i = 0; i < dirs.length; i++) {
      const key = dirs.slice(0, i + 1).join('\\');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ file: null, name: dirs[i], size: 0, lastModified: 0, isDirectory: true, ...(i ? { path: dirs.slice(0, i).join('\\') } : {}) });
    }
    out.push({ file: f, name: f.name, size: f.size, lastModified: f.lastModified, ...(dirs.length ? { path: dirs.join('\\') } : {}) });
  }
  return out;
}

/** IronRDP's own storage for downloads (the origin's private file system, else memory); memory where the build has none. */
export function ironStorage(backend: { [name: string]: unknown }): Promise<IronStorage> {
  if (typeof backend.detectStorageBackend === 'function') return (backend.detectStorageBackend as (p: string) => Promise<IronStorage>)('auto');
  return Promise.resolve({
    name: 'memory',
    async createWriteHandle() {
      const parts: Uint8Array[] = [];
      let written = 0;
      return {
        get bytesWritten() {
          return written;
        },
        async write(chunk: Uint8Array) {
          parts.push(chunk);
          written += chunk.length;
        },
        finalize: async () => new Blob(parts as BlobPart[]),
        abort: async () => undefined,
      };
    },
    dispose: async () => undefined,
  });
}
