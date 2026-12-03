/*
 * The shared folder's drive, at the requests IronRDP hands to the page and
 * the replies the page gives back: an in-memory folder (the File System
 * Access API's handles, sharedFolder.fixture.ts) inside a bigger tree, so
 * that nothing outside the shared folder may change.
 */

import { describe, expect, it } from 'vitest';
import { NT } from './ntstatus';
import { DriveReply, DriveRequest, driveServer, statusOf } from './sharedFolder';
import { memoryFolder, MemoryFolderOptions, Tree } from './sharedFolder.fixture';

// MS-SMB2 create dispositions and options, as the VM sends them.
const SUPERSEDE = 0;
const OPEN = 1;
const CREATE = 2;
const OPEN_IF = 3;
const OVERWRITE = 4;
const OVERWRITE_IF = 5;
const DIRECTORY = 0x1;
const NON_DIRECTORY = 0x40;
const DELETE_ON_CLOSE = 0x1000;
// Create replies' information.
const SUPERSEDED = 0;
const OPENED = 1;
const CREATED = 2;
const OVERWRITTEN = 3;

const NOW = 1_764_748_800_000;
const text = (d?: Uint8Array) => new TextDecoder().decode(d);
const bytes = (s: string) => new TextEncoder().encode(s);

type Op = DriveRequest extends infer R ? (R extends { op: infer O } ? O : never) : never;

/** A drive on `shared/` of a tree that also has `outside/secret.txt`. */
async function drive(shared: Tree, options: MemoryFolderOptions = {}) {
  const fs = memoryFolder({ outside: { 'secret.txt': 'keep out' }, 'top.txt': 'above', shared }, { now: () => NOW, ...options });
  const server = driveServer({ now: () => NOW });
  await server.share(fs.handle('shared'));
  let next = 1;
  const call = (fileId: number, r: Record<string, unknown> & { op: Op }) =>
    server.handle({ id: next++, deviceId: 100, fileId, ...r } as DriveRequest) as Promise<DriveReply>;
  const create = (path: string, disposition = OPEN, options = 0) =>
    call(0, { op: 'create', path, desiredAccess: 0x12019f, disposition, options, attributes: 0, shareAccess: 7 });
  /** Opens path and gives its handle (fails the test when it cannot). */
  const open = async (path: string, disposition = OPEN, options = 0) => {
    const r = await create(path, disposition, options);
    expect(r.status, `create ${path}`).toBe(NT.SUCCESS);
    return r.fileId!;
  };
  const close = (fileId: number) => server.handle({ id: 0, deviceId: 100, fileId, op: 'close' });
  const list = async (path: string) => {
    const dir = await open('\\');
    return call(dir, { op: 'list', path });
  };
  return { fs, server, call, create, open, close, list };
}

describe('the drive without a folder shared', () => {
  it('is not ready: every request says so', async () => {
    const server = driveServer();
    const r = await server.handle({ id: 1, deviceId: 100, fileId: 0, op: 'create', path: '\\', desiredAccess: 1, disposition: OPEN, options: DIRECTORY, attributes: 0, shareAccess: 7 });
    expect(r).toEqual({ id: 1, status: NT.DEVICE_NOT_READY });
    expect(await server.handle({ id: 2, deviceId: 100, fileId: 0, op: 'volume' })).toEqual({ id: 2, status: NT.DEVICE_NOT_READY });
  });
});

describe('the shared folder, opened and listed', () => {
  it('opens the folder itself with its metadata', async () => {
    const d = await drive({ 'a.txt': 'hello' });
    const r = await d.create('\\', OPEN, DIRECTORY);
    expect(r).toMatchObject({ status: NT.SUCCESS, information: OPENED, stat: { dir: true } });
    expect(r.fileId).toBeGreaterThan(0);
  });

  it('lists the folder: its entries with size and time, sorted, without . and .. at the top', async () => {
    const d = await drive({ 'b.txt': 'hello', 'A.txt': '', docs: {} });
    const r = await d.list('\\*');
    expect(r.status).toBe(NT.SUCCESS);
    expect(r.entries!.map(e => [e.name, e.dir, e.size])).toEqual([
      ['A.txt', false, 0],
      ['b.txt', false, 5],
      ['docs', true, 0],
    ]);
    expect(r.entries![1]).toMatchObject({ written: NOW, created: NOW, accessed: NOW, changed: NOW });
  });

  it('lists a subfolder with . and .., by pattern, and one name without a pattern', async () => {
    const d = await drive({ docs: { 'a.txt': '1', 'b.md': '22', sub: {} } });
    expect((await d.list('\\docs\\*')).entries!.map(e => e.name)).toEqual(['.', '..', 'a.txt', 'b.md', 'sub']);
    expect((await d.list('\\docs\\*.TXT')).entries!.map(e => e.name)).toEqual(['a.txt']);
    expect((await d.list('\\docs\\b.md')).entries!.map(e => [e.name, e.size])).toEqual([['b.md', 2]]);
    expect((await d.list('\\docs')).entries!.map(e => [e.name, e.dir])).toEqual([['docs', true]]);
  });

  it('lists nothing for no match, and says when the folder is not there', async () => {
    const d = await drive({ docs: { 'a.txt': '1' } });
    expect(await d.list('\\docs\\*.pdf')).toMatchObject({ status: NT.SUCCESS, entries: [] });
    expect(await d.list('\\docs\\none.txt')).toMatchObject({ status: NT.SUCCESS, entries: [] });
    expect((await d.list('\\nowhere\\*')).status).toBe(NT.OBJECT_PATH_NOT_FOUND);
    expect((await d.list('\\docs\\a.txt\\*')).status).toBe(NT.OBJECT_PATH_NOT_FOUND);
  });
});

describe('files the VM writes and reads', () => {
  it('a file created and written in the VM is in the folder once the VM closes it', async () => {
    const d = await drive({});
    const r = await d.create('\\new.txt', CREATE, NON_DIRECTORY);
    expect(r).toMatchObject({ status: NT.SUCCESS, information: CREATED, stat: { dir: false, size: 0 } });
    expect(await d.call(r.fileId!, { op: 'write', offset: 0, data: bytes('hello ') })).toMatchObject({ status: NT.SUCCESS, length: 6 });
    expect(await d.call(r.fileId!, { op: 'write', offset: 6, data: bytes('world') })).toMatchObject({ status: NT.SUCCESS, length: 5 });
    // While it is written the VM sees its new size; the file itself changes at the close.
    expect((await d.call(r.fileId!, { op: 'stat' })).stat).toMatchObject({ dir: false, size: 11, written: NOW });
    expect(d.fs.names('shared')).toEqual(['new.txt']);
    await d.close(r.fileId!);
    expect(d.fs.text('shared/new.txt')).toBe('hello world');
  });

  it('edits a file in place: writes at an offset and appends, keeping the rest', async () => {
    const d = await drive({ 'notes.txt': 'one two three' });
    const id = await d.open('\\notes.txt', OPEN);
    await d.call(id, { op: 'write', offset: 4, data: bytes('TWO') });
    // FILE_WRITE_TO_END_OF_FILE (0xFFFFFFFFFFFFFFFF, as a JavaScript number).
    await d.call(id, { op: 'write', offset: 2 ** 64, data: bytes('!') });
    await d.close(id);
    expect(d.fs.text('shared/notes.txt')).toBe('one TWO three!');
  });

  it('reads a file, and nothing past its end', async () => {
    const d = await drive({ 'a.txt': 'hello world' });
    const id = await d.open('\\a.txt');
    expect(text((await d.call(id, { op: 'read', offset: 6, length: 100 })).data)).toBe('world');
    expect(await d.call(id, { op: 'read', offset: 50, length: 10 })).toMatchObject({ status: NT.SUCCESS, data: new Uint8Array(0) });
  });

  it('reads back what it wrote before closing the file', async () => {
    const d = await drive({ 'a.txt': 'abc' });
    const id = await d.open('\\a.txt');
    await d.call(id, { op: 'write', offset: 3, data: bytes('def') });
    expect(text((await d.call(id, { op: 'read', offset: 0, length: 10 })).data)).toBe('abcdef');
    await d.call(id, { op: 'write', offset: 0, data: bytes('A') });
    await d.close(id);
    expect(d.fs.text('shared/a.txt')).toBe('Abcdef');
  });

  it('sets the end of file: longer with zeros, or shorter', async () => {
    const d = await drive({ 'a.txt': 'abcdef' });
    const id = await d.open('\\a.txt');
    expect(await d.call(id, { op: 'setSize', size: 3 })).toEqual({ id: expect.any(Number), status: NT.SUCCESS });
    expect((await d.call(id, { op: 'stat' })).stat!.size).toBe(3);
    await d.close(id);
    expect(d.fs.text('shared/a.txt')).toBe('abc');
    const again = await d.open('\\a.txt');
    await d.call(again, { op: 'setSize', size: 5 });
    await d.close(again);
    expect(d.fs.text('shared/a.txt')).toBe('abc\0\0');
  });

  it('keeps no times or attributes the VM sets, without failing', async () => {
    const d = await drive({ 'a.txt': 'x' });
    const id = await d.open('\\a.txt');
    expect((await d.call(id, { op: 'setBasic', created: 1, accessed: 2, written: 3, changed: 4, attributes: 0x2 })).status).toBe(NT.SUCCESS);
    expect((await d.call(id, { op: 'stat' })).stat).toMatchObject({ written: NOW });
  });

  it('a folder is neither read, written nor sized', async () => {
    const d = await drive({ docs: {} });
    const id = await d.open('\\docs', OPEN, DIRECTORY);
    expect((await d.call(id, { op: 'read', offset: 0, length: 1 })).status).toBe(NT.INVALID_DEVICE_REQUEST);
    expect((await d.call(id, { op: 'write', offset: 0, data: bytes('x') })).status).toBe(NT.INVALID_DEVICE_REQUEST);
    expect((await d.call(id, { op: 'setSize', size: 1 })).status).toBe(NT.INVALID_PARAMETER);
  });

  it('reports a fixed size for the drive', async () => {
    const d = await drive({});
    expect(await d.call(0, { op: 'volume' })).toMatchObject({ status: NT.SUCCESS, total: 2 ** 40, free: 2 ** 40 });
  });
});

describe('opening and creating: the dispositions', () => {
  it('opens what is there and refuses what is not', async () => {
    const d = await drive({ 'a.txt': 'x', docs: {} });
    expect((await d.create('\\a.txt', OPEN)).information).toBe(OPENED);
    expect((await d.create('\\a.txt', OPEN_IF)).information).toBe(OPENED);
    expect((await d.create('\\none.txt', OPEN)).status).toBe(NT.OBJECT_NAME_NOT_FOUND);
    expect((await d.create('\\none.txt', OVERWRITE)).status).toBe(NT.OBJECT_NAME_NOT_FOUND);
    expect((await d.create('\\nowhere\\a.txt', OPEN_IF)).status).toBe(NT.OBJECT_PATH_NOT_FOUND);
    expect((await d.create('\\a.txt\\b.txt', OPEN_IF)).status).toBe(NT.OBJECT_PATH_NOT_FOUND);
    expect(d.fs.names('shared')).toEqual(['a.txt', 'docs']);
  });

  it('creates files and folders, and refuses to create what is there', async () => {
    const d = await drive({ 'a.txt': 'x', docs: {} });
    expect(await d.create('\\b.txt', OPEN_IF)).toMatchObject({ status: NT.SUCCESS, information: CREATED });
    expect(await d.create('\\new folder', CREATE, DIRECTORY)).toMatchObject({ status: NT.SUCCESS, information: CREATED, stat: { dir: true } });
    expect(d.fs.isDir('shared/new folder')).toBe(true);
    expect((await d.create('\\a.txt', CREATE)).status).toBe(NT.OBJECT_NAME_COLLISION);
    expect((await d.create('\\docs', CREATE, DIRECTORY)).status).toBe(NT.OBJECT_NAME_COLLISION);
    expect((await d.create('\\', CREATE, DIRECTORY)).status).toBe(NT.OBJECT_NAME_COLLISION);
  });

  it('empties a file it overwrites or supersedes', async () => {
    const d = await drive({ 'a.txt': 'old', 'b.txt': 'old' });
    const a = await d.create('\\a.txt', OVERWRITE_IF);
    expect(a).toMatchObject({ information: OVERWRITTEN, stat: { size: 0 } });
    await d.call(a.fileId!, { op: 'write', offset: 0, data: bytes('new') });
    await d.close(a.fileId!);
    const b = await d.create('\\b.txt', SUPERSEDE);
    expect(b.information).toBe(SUPERSEDED);
    await d.close(b.fileId!);
    expect([d.fs.text('shared/a.txt'), d.fs.text('shared/b.txt')]).toEqual(['new', '']);
  });

  it('tells files and folders apart', async () => {
    const d = await drive({ 'a.txt': 'x', docs: {} });
    expect((await d.create('\\a.txt', OPEN, DIRECTORY)).status).toBe(NT.NOT_A_DIRECTORY);
    expect((await d.create('\\docs', OPEN, NON_DIRECTORY)).status).toBe(NT.FILE_IS_A_DIRECTORY);
    expect((await d.create('\\docs', OVERWRITE_IF)).status).toBe(NT.FILE_IS_A_DIRECTORY);
    expect((await d.create('\\', OPEN, NON_DIRECTORY)).status).toBe(NT.FILE_IS_A_DIRECTORY);
  });

  it('refuses a request on a handle it does not know, and an unknown disposition', async () => {
    const d = await drive({});
    expect((await d.call(4242, { op: 'read', offset: 0, length: 1 })).status).toBe(NT.INVALID_HANDLE);
    expect((await d.create('\\a.txt', 9)).status).toBe(NT.INVALID_PARAMETER);
  });
});

describe('confined to the shared folder', () => {
  it('refuses every path that leaves it, touching nothing outside', async () => {
    const d = await drive({ docs: { 'a.txt': 'x' } });
    for (const path of ['\\..\\outside\\secret.txt', '\\docs\\..\\..\\top.txt', '..\\top.txt']) {
      for (const disposition of [OPEN, OVERWRITE_IF, SUPERSEDE]) expect((await d.create(path, disposition)).status, path).toBe(NT.ACCESS_DENIED);
    }
    expect((await d.create('C:\\Windows\\win.ini', OPEN)).status).toBe(NT.OBJECT_NAME_INVALID);
    expect((await d.create('\\\\server\\share\\x', OPEN_IF)).status).toBe(NT.OBJECT_NAME_INVALID);
    expect((await d.create('/outside/secret.txt', OPEN)).status).toBe(NT.OBJECT_NAME_INVALID);
    expect((await d.create('\\docs/../../top.txt', OVERWRITE_IF)).status).toBe(NT.OBJECT_NAME_INVALID);
    expect((await d.list('\\..\\outside\\*')).status).toBe(NT.ACCESS_DENIED);
    expect((await d.list('\\..\\*')).status).toBe(NT.ACCESS_DENIED);
    // A rename that would take a file out, or bring one in.
    const id = await d.open('\\docs\\a.txt');
    expect((await d.call(id, { op: 'rename', to: '\\..\\stolen.txt', replace: true })).status).toBe(NT.ACCESS_DENIED);
    expect((await d.call(id, { op: 'rename', to: '\\..\\outside\\secret.txt', replace: true })).status).toBe(NT.ACCESS_DENIED);
    expect((await d.call(id, { op: 'rename', to: 'C:\\a.txt', replace: true })).status).toBe(NT.OBJECT_NAME_INVALID);
    expect([d.fs.text('outside/secret.txt'), d.fs.text('top.txt'), d.fs.names('')]).toEqual(['keep out', 'above', ['outside', 'shared', 'top.txt']]);
    expect(d.fs.names('shared/docs')).toEqual(['a.txt']);
  });

  it('never deletes or renames the folder itself', async () => {
    const d = await drive({ 'a.txt': 'x' });
    const top = await d.open('\\', OPEN, DIRECTORY);
    expect((await d.call(top, { op: 'setDelete', delete: true })).status).toBe(NT.ACCESS_DENIED);
    expect((await d.call(top, { op: 'rename', to: '\\moved', replace: false })).status).toBe(NT.ACCESS_DENIED);
    expect((await d.create('\\', OPEN, DIRECTORY | DELETE_ON_CLOSE)).status).toBe(NT.ACCESS_DENIED);
    await d.close(top);
    expect(d.fs.names('shared')).toEqual(['a.txt']);
  });
});

describe('deleting', () => {
  it('deletes a file marked for deletion when the VM closes it', async () => {
    const d = await drive({ 'a.txt': 'x', 'b.txt': 'y' });
    const id = await d.open('\\a.txt');
    expect((await d.call(id, { op: 'setDelete', delete: true })).status).toBe(NT.SUCCESS);
    expect((await d.call(id, { op: 'stat' })).stat).toMatchObject({ deletePending: true });
    // While it waits for the close, it cannot be opened again.
    expect((await d.create('\\a.txt', OPEN)).status).toBe(NT.DELETE_PENDING);
    await d.close(id);
    expect(d.fs.names('shared')).toEqual(['b.txt']);
  });

  it('deletes on close when opened so, and not when the VM changes its mind', async () => {
    const d = await drive({ 'a.txt': 'x', 'b.txt': 'y' });
    await d.close(await d.open('\\a.txt', OPEN, DELETE_ON_CLOSE));
    const b = await d.open('\\b.txt');
    await d.call(b, { op: 'setDelete', delete: true });
    await d.call(b, { op: 'setDelete', delete: false });
    await d.close(b);
    expect(d.fs.names('shared')).toEqual(['b.txt']);
  });

  it('deletes a file that was being written, and an empty folder, but no folder with entries', async () => {
    const d = await drive({ empty: {}, docs: { 'a.txt': 'x' } });
    const tmp = await d.open('\\tmp.txt', CREATE);
    await d.call(tmp, { op: 'write', offset: 0, data: bytes('scratch') });
    await d.call(tmp, { op: 'setDelete', delete: true });
    await d.close(tmp);
    const docs = await d.open('\\docs', OPEN, DIRECTORY);
    expect((await d.call(docs, { op: 'setDelete', delete: true })).status).toBe(NT.DIRECTORY_NOT_EMPTY);
    await d.close(docs);
    const empty = await d.open('\\empty', OPEN, DIRECTORY);
    expect((await d.call(empty, { op: 'setDelete', delete: true })).status).toBe(NT.SUCCESS);
    await d.close(empty);
    expect(d.fs.names('shared')).toEqual(['docs']);
  });

  it('waits for the last handle of the file', async () => {
    const d = await drive({ 'a.txt': 'x' });
    const one = await d.open('\\a.txt');
    const two = await d.open('\\a.txt');
    await d.call(one, { op: 'setDelete', delete: true });
    await d.close(one);
    expect(d.fs.names('shared')).toEqual(['a.txt']);
    await d.close(two);
    expect(d.fs.names('shared')).toEqual([]);
  });
});

describe('renaming', () => {
  it('renames and moves a file; its handle follows it', async () => {
    const d = await drive({ 'a.txt': 'x', docs: {} });
    const id = await d.open('\\a.txt');
    expect((await d.call(id, { op: 'rename', to: '\\docs\\b.txt', replace: false })).status).toBe(NT.SUCCESS);
    await d.call(id, { op: 'write', offset: 1, data: bytes('y') });
    await d.close(id);
    expect([d.fs.names('shared'), d.fs.names('shared/docs'), d.fs.text('shared/docs/b.txt')]).toEqual([['docs'], ['b.txt'], 'xy']);
  });

  it('keeps what was written before the rename', async () => {
    const d = await drive({});
    const id = await d.open('\\~tmp1.docx', CREATE);
    await d.call(id, { op: 'write', offset: 0, data: bytes('draft') });
    expect((await d.call(id, { op: 'rename', to: '\\report.docx', replace: false })).status).toBe(NT.SUCCESS);
    await d.close(id);
    expect([d.fs.names('shared'), d.fs.text('shared/report.docx')]).toEqual([['report.docx'], 'draft']);
  });

  it('replaces a file only when asked to, never a folder', async () => {
    const d = await drive({ 'a.txt': 'new', 'b.txt': 'old', docs: {} });
    const id = await d.open('\\a.txt');
    expect((await d.call(id, { op: 'rename', to: '\\b.txt', replace: false })).status).toBe(NT.OBJECT_NAME_COLLISION);
    expect((await d.call(id, { op: 'rename', to: '\\docs', replace: true })).status).toBe(NT.ACCESS_DENIED);
    expect((await d.call(id, { op: 'rename', to: '\\b.txt', replace: true })).status).toBe(NT.SUCCESS);
    expect([d.fs.names('shared'), d.fs.text('shared/b.txt')]).toEqual([['b.txt', 'docs'], 'new']);
  });

  it('renames a folder with what is in it, also where the browser cannot move folders', async () => {
    for (const moveDirs of [true, false]) {
      const d = await drive({ 'New folder': { 'a.txt': 'x', sub: { 'b.txt': 'y' } } }, { moveDirs });
      const id = await d.open('\\New folder', OPEN, DIRECTORY);
      expect((await d.call(id, { op: 'rename', to: '\\Photos', replace: false })).status).toBe(NT.SUCCESS);
      expect([d.fs.names('shared'), d.fs.names('shared/Photos'), d.fs.text('shared/Photos/sub/b.txt')]).toEqual([['Photos'], ['a.txt', 'sub'], 'y']);
    }
  });

  it("renames by copying where the browser refuses move() (headless Chrome 124 refuses it everywhere)", async () => {
    const d = await drive({ '~WRL0001.tmp': 'saved text', docs: { 'a.txt': 'x' } }, { refuseMove: true, moveDirs: true });
    const file = await d.open('\\~WRL0001.tmp');
    expect((await d.call(file, { op: 'rename', to: '\\report.docx', replace: false })).status).toBe(NT.SUCCESS);
    await d.close(file);
    const dir = await d.open('\\docs', OPEN, DIRECTORY);
    expect((await d.call(dir, { op: 'rename', to: '\\papers', replace: false })).status).toBe(NT.SUCCESS);
    await d.close(dir);
    expect([d.fs.names('shared'), d.fs.text('shared/report.docx'), d.fs.text('shared/papers/a.txt')]).toEqual([['papers', 'report.docx'], 'saved text', 'x']);
  });

  it('refuses to move a folder into itself', async () => {
    const d = await drive({ docs: { sub: {} } });
    const id = await d.open('\\docs', OPEN, DIRECTORY);
    expect((await d.call(id, { op: 'rename', to: '\\docs\\sub\\docs', replace: false })).status).toBe(NT.INVALID_PARAMETER);
    expect(d.fs.names('shared/docs')).toEqual(['sub']);
  });
});

describe("the browser's failures, as statuses for the VM", () => {
  it('maps the File System Access API errors', () => {
    const dom = (name: string) => new DOMException(name, name);
    expect(statusOf(dom('NotFoundError'))).toBe(NT.OBJECT_NAME_NOT_FOUND);
    expect(statusOf(dom('NotAllowedError'))).toBe(NT.ACCESS_DENIED);
    expect(statusOf(dom('SecurityError'))).toBe(NT.ACCESS_DENIED);
    expect(statusOf(dom('NoModificationAllowedError'))).toBe(NT.SHARING_VIOLATION);
    expect(statusOf(dom('InvalidModificationError'))).toBe(NT.DIRECTORY_NOT_EMPTY);
    expect(statusOf(dom('QuotaExceededError'))).toBe(NT.DISK_FULL);
    expect(statusOf(dom('TypeMismatchError'))).toBe(NT.OBJECT_TYPE_MISMATCH);
    expect(statusOf(dom('AbortError'))).toBe(NT.CANCELLED);
    expect(statusOf(new TypeError('Name is not allowed.'))).toBe(NT.OBJECT_NAME_INVALID);
    expect(statusOf(new Error('anything else'))).toBe(NT.UNSUCCESSFUL);
  });

  it('access denied once the user takes the permission back', async () => {
    const d = await drive({ 'a.txt': 'x' });
    const id = await d.open('\\a.txt');
    d.fs.deny();
    expect((await d.call(id, { op: 'read', offset: 0, length: 1 })).status).toBe(NT.ACCESS_DENIED);
    expect((await d.create('\\b.txt', CREATE)).status).toBe(NT.ACCESS_DENIED);
    expect((await d.list('\\*')).status).toBe(NT.ACCESS_DENIED);
  });
});

describe('the drive across a session', () => {
  it('carries the requests out in the order they arrive, replying to those that take a reply', async () => {
    const replies: DriveReply[] = [];
    const fs = memoryFolder({});
    const server = driveServer({ reply: r => replies.push(r) });
    server.share(fs.handle());
    const base = { deviceId: 100 };
    server.request({ ...base, id: 1, fileId: 0, op: 'create', path: '\\a.txt', desiredAccess: 0, disposition: CREATE, options: 0, attributes: 0, shareAccess: 0 });
    // IronRDP numbers handles from the replies; the first handle is 1 here.
    server.request({ ...base, id: 2, fileId: 1, op: 'write', offset: 0, data: bytes('abc') });
    server.request({ ...base, id: 0, fileId: 1, op: 'close' });
    server.request({ ...base, id: 3, fileId: 0, op: 'create', path: '\\a.txt', desiredAccess: 0, disposition: OPEN, options: 0, attributes: 0, shareAccess: 0 });
    server.request({ ...base, id: 4, fileId: 2, op: 'read', offset: 0, length: 10 });
    await server.end();
    expect(replies.map(r => [r.id, r.status])).toEqual([
      [1, NT.SUCCESS],
      [2, NT.SUCCESS],
      [3, NT.SUCCESS],
      [4, NT.SUCCESS],
    ]);
    expect(replies[0].fileId).toBe(1);
    expect(replies[2].fileId).toBe(2);
    expect(text(replies[3].data)).toBe('abc');
  });

  it("hides the browser's swap files of files being written", async () => {
    const d = await drive({});
    const id = await d.open('\\a.txt', CREATE);
    await d.call(id, { op: 'write', offset: 0, data: bytes('abc') });
    expect((await d.list('\\*')).entries!.map(e => [e.name, e.size])).toEqual([['a.txt', 3]]);
  });

  it('another folder: the open files of the first are closed with what was written, their handles gone', async () => {
    const d = await drive({ 'a.txt': '' });
    const other = memoryFolder({ 'b.txt': 'other' });
    const id = await d.open('\\a.txt');
    await d.call(id, { op: 'write', offset: 0, data: bytes('kept') });
    await d.server.share(other.handle());
    expect(d.fs.text('shared/a.txt')).toBe('kept');
    expect((await d.call(id, { op: 'read', offset: 0, length: 4 })).status).toBe(NT.INVALID_HANDLE);
    expect((await d.list('\\*')).entries!.map(e => e.name)).toEqual(['b.txt']);
  });

  it("IronRDP's reset (the channel restarted) and the end of the session close everything, keeping what was written", async () => {
    const d = await drive({});
    const a = await d.open('\\a.txt', CREATE);
    await d.call(a, { op: 'write', offset: 0, data: bytes('one') });
    expect(await d.server.handle({ id: 0, deviceId: 100, fileId: 0, op: 'reset' })).toBeNull();
    expect(d.fs.text('shared/a.txt')).toBe('one');
    expect((await d.call(a, { op: 'stat' })).status).toBe(NT.INVALID_HANDLE);
    const b = await d.open('\\b.txt', CREATE);
    await d.call(b, { op: 'write', offset: 0, data: bytes('two') });
    await d.server.end();
    expect(d.fs.text('shared/b.txt')).toBe('two');
    expect((await d.create('\\', OPEN, DIRECTORY)).status).toBe(NT.DEVICE_NOT_READY);
  });

  it("tells the VM's answer to the drive's announcement", async () => {
    const answers: boolean[] = [];
    const server = driveServer({ announced: ok => answers.push(ok) });
    expect(await server.handle({ id: 0, deviceId: 100, fileId: 0, op: 'announced', accepted: true, resultCode: 0 })).toBeNull();
    await server.handle({ id: 0, deviceId: 100, fileId: 0, op: 'announced', accepted: false, resultCode: 0xc0000001 });
    expect(answers).toEqual([true, false]);
  });
});
