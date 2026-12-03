/*
 * An in-memory folder behind the File System Access API's handles, as
 * Chromium behaves for a folder the user picked: names are checked
 * (TypeError), a file is not a folder (TypeMismatchError), a writable
 * keeps its changes in a swap file (`<name>.crswap`, listed next to the
 * file) until close() and locks the file against removal and moves
 * (NoModificationAllowedError), a folder with entries is only removed
 * recursively (InvalidModificationError). For the shared folder's tests.
 */

interface MemFile {
  kind: 'file';
  data: Uint8Array;
  lastModified: number;
  writers: number;
}
interface MemDir {
  kind: 'directory';
  children: Map<string, MemNode>;
}
type MemNode = MemFile | MemDir;

/** A tree: a string or bytes is a file, an object a folder. */
export interface Tree {
  [name: string]: string | Uint8Array | Tree;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function build(tree: Tree, now: number): MemDir {
  const children = new Map<string, MemNode>();
  for (const [name, v] of Object.entries(tree)) {
    if (typeof v === 'string' || v instanceof Uint8Array) {
      children.set(name, { kind: 'file', data: typeof v === 'string' ? enc.encode(v) : v, lastModified: now, writers: 0 });
    } else children.set(name, build(v, now));
  }
  return { kind: 'directory', children };
}

const domError = (name: string, message = name) => new DOMException(message, name);

function checkName(name: string) {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) throw new TypeError('Name is not allowed.');
}

async function bytesOf(data: unknown): Promise<Uint8Array> {
  // (TextEncoder's arrays may come from another realm than this Uint8Array.)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  if (Object.prototype.toString.call(data) === '[object ArrayBuffer]') return new Uint8Array(data as ArrayBuffer);
  if (typeof data === 'string') return enc.encode(data);
  if (data instanceof Blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer));
      r.onerror = () => reject(r.error);
      r.readAsArrayBuffer(data);
    });
  }
  throw new TypeError('unsupported data');
}

const anyWriters = (n: MemNode): boolean =>
  n.kind === 'file' ? n.writers > 0 : [...n.children.values()].some(anyWriters);

export interface MemoryFolderOptions {
  /** The clock for lastModified (ms). */
  now?: () => number;
  /** Whether handles have move() (Chromium: files; folders maybe not). */
  moveFiles?: boolean;
  moveDirs?: boolean;
  /** move() refuses with NotAllowedError, as headless Chrome 124 does in every case. */
  refuseMove?: boolean;
}

/**
 * A folder tree in memory: `handle(path)` is the File System Access handle
 * of one of its folders (the one the user picks); `text`, `names`, `isDir`
 * look at the tree for the test's assertions. `deny()` takes the
 * permission away, as the user can in the browser.
 */
export function memoryFolder(tree: Tree, options: MemoryFolderOptions = {}) {
  const now = options.now ?? (() => 1_700_000_000_000);
  const root = build(tree, now());
  let allowed = true;

  const nodeAt = (parts: string[]): MemNode | undefined => {
    let n: MemNode = root;
    for (const p of parts) {
      if (n.kind !== 'directory') return undefined;
      const next = n.children.get(p);
      if (!next) return undefined;
      n = next;
    }
    return n;
  };
  const guard = () => {
    if (!allowed) throw domError('NotAllowedError');
  };
  const dirAt = (parts: string[]): MemDir => {
    const n = nodeAt(parts);
    if (!n) throw domError('NotFoundError');
    if (n.kind !== 'directory') throw domError('TypeMismatchError');
    return n;
  };
  const fileAt = (parts: string[]): MemFile => {
    const n = nodeAt(parts);
    if (!n) throw domError('NotFoundError');
    if (n.kind !== 'file') throw domError('TypeMismatchError');
    return n;
  };

  function move(path: string[], kind: 'file' | 'directory') {
    return async (dest: { _path: string[] }, name: string) => {
      guard();
      if (options.refuseMove) throw domError('NotAllowedError');
      checkName(name);
      const parent = dirAt(path.slice(0, -1));
      const node = parent.children.get(path[path.length - 1]);
      if (!node || node.kind !== kind) throw domError('NotFoundError');
      if (anyWriters(node)) throw domError('NoModificationAllowedError');
      const target = dirAt(dest._path);
      const there = target.children.get(name);
      if (there && there.kind === 'directory') throw domError('InvalidModificationError');
      parent.children.delete(path[path.length - 1]);
      target.children.set(name, node);
      path.splice(0, path.length, ...dest._path, name);
    };
  }

  function fileHandle(path: string[]): any {
    const h: any = {
      kind: 'file',
      _path: path,
      get name() {
        return path[path.length - 1];
      },
      async getFile() {
        guard();
        const f = fileAt(path);
        return new File([f.data as BlobPart], path[path.length - 1], { lastModified: f.lastModified });
      },
      async createWritable({ keepExistingData = false } = {}) {
        guard();
        const f = fileAt(path);
        let buf = keepExistingData ? f.data.slice() : new Uint8Array(0);
        let cursor = 0;
        let open = true;
        f.writers++;
        const done = () => {
          if (open) f.writers--;
          open = false;
        };
        const writeAt = (position: number, bytes: Uint8Array) => {
          if (position + bytes.length > buf.length) {
            const grown = new Uint8Array(position + bytes.length);
            grown.set(buf);
            buf = grown;
          }
          buf.set(bytes, position);
          cursor = position + bytes.length;
        };
        return {
          async write(arg: any) {
            if (!open) throw new TypeError('closed');
            if (arg && typeof arg === 'object' && !(arg instanceof Blob) && !ArrayBuffer.isView(arg) && 'type' in arg) {
              if (arg.type === 'write') writeAt(arg.position ?? cursor, await bytesOf(arg.data));
              else if (arg.type === 'truncate') await this.truncate(arg.size);
              else if (arg.type === 'seek') cursor = arg.position;
              return;
            }
            writeAt(cursor, await bytesOf(arg));
          },
          async truncate(size: number) {
            const next = new Uint8Array(size);
            next.set(buf.subarray(0, Math.min(size, buf.length)));
            buf = next;
            if (cursor > size) cursor = size;
          },
          async seek(position: number) {
            cursor = position;
          },
          async close() {
            if (!open) throw new TypeError('closed');
            done();
            const target = nodeAt(path);
            if (target && target.kind === 'file') {
              target.data = buf;
              target.lastModified = now();
            }
          },
          async abort() {
            done();
          },
        };
      },
      async isSameEntry(other: any) {
        return !!other && nodeAt(other._path ?? []) === nodeAt(path) && nodeAt(path) !== undefined;
      },
    };
    if (options.moveFiles !== false) h.move = move(path, 'file');
    return h;
  }

  function dirHandle(path: string[]): any {
    const h: any = {
      kind: 'directory',
      _path: path,
      get name() {
        return path[path.length - 1] ?? '';
      },
      async getDirectoryHandle(name: string, { create = false } = {}) {
        guard();
        checkName(name);
        const d = dirAt(path);
        const n = d.children.get(name);
        if (n && n.kind !== 'directory') throw domError('TypeMismatchError');
        if (!n) {
          if (!create) throw domError('NotFoundError');
          d.children.set(name, { kind: 'directory', children: new Map() });
        }
        return dirHandle([...path, name]);
      },
      async getFileHandle(name: string, { create = false } = {}) {
        guard();
        checkName(name);
        const d = dirAt(path);
        const n = d.children.get(name);
        if (n && n.kind !== 'file') throw domError('TypeMismatchError');
        if (!n) {
          if (!create) throw domError('NotFoundError');
          d.children.set(name, { kind: 'file', data: new Uint8Array(0), lastModified: now(), writers: 0 });
        }
        return fileHandle([...path, name]);
      },
      async removeEntry(name: string, { recursive = false } = {}) {
        guard();
        checkName(name);
        const d = dirAt(path);
        const n = d.children.get(name);
        if (!n) throw domError('NotFoundError');
        if (anyWriters(n)) throw domError('NoModificationAllowedError');
        if (n.kind === 'directory' && n.children.size > 0 && !recursive) throw domError('InvalidModificationError');
        d.children.delete(name);
      },
      async *values() {
        guard();
        const d = dirAt(path);
        for (const [name, n] of [...d.children.entries()]) {
          if (n.kind === 'directory') yield dirHandle([...path, name]);
          else {
            yield fileHandle([...path, name]);
            // Chromium's swap file of an open writable sits next to the file.
            if (n.writers > 0) yield { kind: 'file', name: `${name}.crswap`, _path: [...path, `${name}.crswap`], getFile: async () => new File([], `${name}.crswap`) };
          }
        }
      },
      async isSameEntry(other: any) {
        return !!other && nodeAt(other._path ?? []) === nodeAt(path) && nodeAt(path) !== undefined;
      },
      async queryPermission() {
        return allowed ? 'granted' : 'prompt';
      },
      async requestPermission() {
        return allowed ? 'granted' : 'denied';
      },
    };
    if (options.moveDirs) h.move = move(path, 'directory');
    return h;
  }

  const split = (p: string) => p.split('/').filter(Boolean);
  return {
    /** The handle of the folder at path ('' is the tree's top). */
    handle: (p = '') => dirHandle(split(p)),
    /** A file's text, undefined when it is not there. */
    text(p: string): string | undefined {
      const n = nodeAt(split(p));
      return n && n.kind === 'file' ? dec.decode(n.data) : undefined;
    },
    /** A folder's entries, sorted; undefined when it is not there. */
    names(p = ''): string[] | undefined {
      const n = nodeAt(split(p));
      return n && n.kind === 'directory' ? [...n.children.keys()].sort() : undefined;
    },
    isDir: (p: string) => nodeAt(split(p))?.kind === 'directory',
    deny() {
      allowed = false;
    },
  };
}
