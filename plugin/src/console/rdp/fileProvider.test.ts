import { describe, expect, it, vi } from 'vitest';
import { DownloadStorage, IronStorage, pickedEntries } from './fileProvider';

/** A file of this computer the user picked (File System Access API), recording what is written. */
function pickedFile() {
  const writes: Uint8Array[] = [];
  const state = { closed: false, aborted: false };
  const handle = {
    name: 'report.pdf',
    getFile: async () => new File(writes as BlobPart[], 'report.pdf'),
    createWritable: async () => ({
      write: async (b: Uint8Array) => {
        writes.push(b);
      },
      close: async () => {
        state.closed = true;
      },
      abort: async () => {
        state.aborted = true;
      },
    }),
  };
  return { handle, writes, state };
}

/** IronRDP's own storage (OPFS or memory). */
function fallback(): IronStorage & { created: string[]; disposed: number } {
  const s = {
    name: 'opfs',
    created: [] as string[],
    disposed: 0,
    async createWriteHandle(name: string) {
      s.created.push(name);
      const parts: Uint8Array[] = [];
      return {
        bytesWritten: 0,
        write: async (c: Uint8Array) => {
          parts.push(c);
        },
        finalize: async () => new Blob(parts as BlobPart[]),
        abort: async () => undefined,
      };
    },
    async dispose() {
      s.disposed++;
    },
  };
  return s;
}

describe("the console's storage for files saved from the VM", () => {
  it('writes a download straight into the file the user picked', async () => {
    const own = fallback();
    const storage = new DownloadStorage(async () => own);
    const picked = pickedFile();
    storage.expect(picked.handle);
    const h = await storage.createWriteHandle('report.pdf', 4);
    await h.write(Uint8Array.from([1, 2]));
    await h.write(Uint8Array.from([3, 4]));
    expect(h.bytesWritten).toBe(4);
    const blob = await h.finalize();
    expect(picked.state.closed).toBe(true);
    expect(blob.size).toBe(4);
    expect(storage.wrote).toBe(true);
    expect(own.created).toEqual([]);
  });

  it('drops a cancelled or failed one', async () => {
    const storage = new DownloadStorage(async () => fallback());
    const picked = pickedFile();
    storage.expect(picked.handle);
    const h = await storage.createWriteHandle('report.pdf', 4);
    await h.abort();
    expect(picked.state.aborted).toBe(true);
  });

  it("without a file picked, keeps it in IronRDP's own storage (the browser then saves it), until the console closes", async () => {
    const own = fallback();
    const make = vi.fn(async () => own);
    const storage = new DownloadStorage(make);
    storage.expect(null);
    expect(storage.wrote).toBe(false);
    const h = await storage.createWriteHandle('a.bin', 1);
    await h.write(Uint8Array.from([9]));
    expect((await h.finalize()).size).toBe(1);
    expect(own.created).toEqual(['a.bin']);
    // IronRDP disposes its provider with each session: the saved files stay.
    await storage.dispose();
    expect(own.disposed).toBe(0);
    await storage.createWriteHandle('b.bin', 1);
    expect(make).toHaveBeenCalledTimes(1);
    await storage.close();
    expect(own.disposed).toBe(1);
  });
});

describe('files and folders picked with the file picker', () => {
  it('are the files with their folders, as IronRDP sends them', () => {
    const file = (name: string, webkitRelativePath = '') => ({ name, size: 3, lastModified: 7, webkitRelativePath });
    const picked = [file('a.jpg', 'photos/a.jpg'), file('b.jpg', 'photos/2024/b.jpg'), file('c.jpg', 'photos/2024/c.jpg')];
    expect(pickedEntries(picked)).toEqual([
      { file: null, name: 'photos', size: 0, lastModified: 0, isDirectory: true },
      { file: picked[0], name: 'a.jpg', size: 3, lastModified: 7, path: 'photos' },
      { file: null, name: '2024', size: 0, lastModified: 0, isDirectory: true, path: 'photos' },
      { file: picked[1], name: 'b.jpg', size: 3, lastModified: 7, path: 'photos\\2024' },
      { file: picked[2], name: 'c.jpg', size: 3, lastModified: 7, path: 'photos\\2024' },
    ]);
    const one = file('one.txt');
    expect(pickedEntries([one])).toEqual([{ file: one, name: 'one.txt', size: 3, lastModified: 7 }]);
  });
});
