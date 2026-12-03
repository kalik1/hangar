import { describe, expect, it } from 'vitest';
import {
  copiedItems,
  downloading,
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
  problemOf,
  transferRows,
} from './fileTransfer';

const GB = 1024 ** 3;
const file = (name: string, size = 10, path?: string): FileEntry => ({ name, size, lastModified: 0, ...(path ? { path } : {}) });
const dir = (name: string, path?: string): FileEntry => ({ name, size: 0, lastModified: 0, isDirectory: true, ...(path ? { path } : {}) });

describe('files sent to the VM', () => {
  it('a file and a folder with what is in it go as they are', () => {
    const entries = [file('report.pdf', 2048), dir('photos'), file('a.jpg', 100, 'photos'), dir('2024', 'photos'), file('b.jpg', 200, 'photos\\2024')];
    expect(planUpload(entries)).toEqual({ offer: entries, left: [], files: 3, bytes: 2348, title: 'report.pdf and photos' });
  });

  it('leaves out files over 2 GB and names longer than RDP carries (259 characters with their folders), and says so', () => {
    const deep = 'd'.repeat(250);
    const plan = planUpload([file('small.iso', 5), file('big.iso', MAX_FILE_BYTES + 1), file('exactly.iso', MAX_FILE_BYTES), dir(deep), file('long-name.txt', 1, deep)]);
    expect(plan.offer.map(e => e.name)).toEqual(['small.iso', 'exactly.iso', deep]);
    expect(plan.left).toEqual([
      { name: 'big.iso', problem: 'too-large' },
      { name: `${deep}\\long-name.txt`, problem: 'name-too-long' },
    ]);
    expect(plan.files).toBe(2);
    expect(plan.bytes).toBe(MAX_FILE_BYTES + 5);
  });

  it('a drop with more than IronRDP reads (1000 files and folders) says the rest was left out', () => {
    expect(planUpload([file('a')], { truncated: true }).left).toEqual([{ name: 'What comes after the first 1000 files and folders', problem: 'too-many' }]);
  });

  it('is named after what was picked', () => {
    expect(planUpload([file('one.txt')]).title).toBe('one.txt');
    expect(planUpload([file('a'), file('b'), file('c'), file('d')]).title).toBe('a, b and 2 more');
    expect(planUpload([]).title).toBe('Nothing');
  });
});

describe('files the VM copied', () => {
  it('are its top-level files and folders, each with the files to save and where they go', () => {
    const list = [dir('photos'), file('a.jpg', 100, 'photos'), dir('2024', 'photos'), file('b.jpg', 200, 'photos\\2024'), file('report.pdf', 50)];
    expect(copiedItems(list)).toEqual([
      {
        name: 'photos',
        isDirectory: true,
        files: [
          { entry: list[1], index: 1 },
          { entry: list[3], index: 3 },
        ],
        dirs: ['photos', 'photos\\2024'],
        bytes: 300,
      },
      { name: 'report.pdf', isDirectory: false, files: [{ entry: list[4], index: 4 }], dirs: [], bytes: 50 },
    ]);
  });

  it('a file inside a folder the list does not name still belongs to its folder', () => {
    const items = copiedItems([file('x.txt', 1, 'docs\\old')]);
    expect(items.map(i => [i.name, i.isDirectory, i.dirs])).toEqual([['docs', true, ['docs', 'docs\\old']]]);
  });
});

describe("IronRDP's errors, in the panel's words", () => {
  it.each([
    ['File size 2.50GB exceeds maximum download limit of 2GB', 'too-large'],
    ['The remote did not request the files in time, so the paste was not completed', 'not-pasted'],
    ['The remote stopped requesting the files, so the paste did not complete', 'stalled'],
    ['The remote rejected the file list, so the paste was not accepted', 'refused'],
    ['Upload interrupted: the remote clipboard changed', 'interrupted'],
    ['File read timeout after 60s', 'unreadable'],
    ['Failed to read file chunk', 'unreadable'],
    ['File download timed out for "a.bin". Clipboard lock expired due to inactivity.', 'timeout'],
    ['Remote failed to provide file contents', 'vm-error'],
    ['Storage quota exceeded while downloading "a.bin"', 'storage'],
    ['Failed to write download chunk to storage', 'storage'],
    ['RdpFileTransferProvider disposed', 'ended'],
    ['something new', 'failed'],
  ])('%s', (message, problem) => {
    expect(problemOf(message)).toBe(problem);
  });
});

const run = (events: FilesEvent[], from: FilesState = FILES_START) => events.reduce(filesReducer, from);
const offer = (title = 'report.pdf', bytes = 1024) => ({ type: 'offered', plan: { title, files: 1, bytes, left: [] }, at: 1000 } as const);
const row = (s: FilesState, now = 1000) => transferRows(s, now)[0];

describe('a transfer to the VM', () => {
  it('waits for the paste in the VM (60 s), then copies with progress; the clipboard is held until it ends', () => {
    let s = run([offer()]);
    expect(s.items[0]).toMatchObject({ kind: 'upload', phase: 'offering' });
    expect(holdingFiles(s)).toBe(true);
    s = run([{ type: 'accepted', id: 1, at: 2000 }], s);
    expect(row(s, 20_000)).toMatchObject({
      direction: 'to-vm',
      title: 'report.pdf',
      detail: 'Paste in a folder of the VM (Ctrl+V) within 42 s',
      tone: 'waiting',
      actions: [{ id: 'cancel', label: 'Cancel' }],
    });
    s = run([{ type: 'progress', id: 1, done: 256, current: 'report.pdf' }], s);
    expect(row(s)).toMatchObject({ detail: 'Copying to the VM · 256 B of 1 KiB', tone: 'active', progress: 25 });
    s = run([{ type: 'finished', id: 1, outcome: 'done' }], s);
    expect(holdingFiles(s)).toBe(false);
    expect(row(s)).toMatchObject({ detail: 'Copied to the VM · 1 KiB', tone: 'done', actions: [{ id: 'remove', label: 'Remove' }] });
  });

  it('says what was left out, and why it failed or stopped', () => {
    const left = { type: 'offered', plan: { title: 'iso', files: 1, bytes: 10, left: [{ name: 'big.iso', problem: 'too-large' }] }, at: 0 } as const;
    expect(row(run([left, { type: 'finished', id: 1, outcome: 'done' }])).notes).toEqual(['big.iso: larger than 2 GB, the limit per file']);
    expect(row(run([offer(), { type: 'finished', id: 1, outcome: 'failed', problem: 'not-pasted' }]))).toMatchObject({
      tone: 'problem',
      detail: 'Not pasted in a folder of the VM within 60 s: send the files again',
    });
    expect(row(run([offer(), { type: 'finished', id: 1, outcome: 'cancelled' }]))).toMatchObject({ tone: 'problem', detail: 'Cancelled' });
    expect(row(run([offer(), { type: 'file-failed', id: 1, name: 'a.txt', problem: 'unreadable' }, { type: 'finished', id: 1, outcome: 'done' }])).notes).toEqual([
      'a.txt: this computer could not read the file',
    ]);
  });

  it('files sent again replace the ones waiting for a paste', () => {
    const s = run([offer('first'), offer('second')]);
    expect(s.items.map(i => [i.kind, i.phase, i.problem])).toEqual([
      ['upload', 'offering', undefined],
      ['upload', 'cancelled', 'replaced'],
    ]);
    expect(row(run([offer('first'), offer('second')]), 1000)).toMatchObject({ title: 'second' });
  });

  it('a drop where everything is left out shows why, and leaves the files waiting for a paste alone', () => {
    const s = run([offer('first'), { type: 'left-out', plan: { title: 'disk.iso', files: 0, bytes: 0, left: [{ name: 'disk.iso', problem: 'too-large' }] }, at: 2000 }]);
    expect(s.items.map(i => [i.kind === 'upload' && i.title, i.phase])).toEqual([
      ['disk.iso', 'failed'],
      ['first', 'offering'],
    ]);
    expect(row(s)).toMatchObject({ detail: 'Larger than 2 GB, the limit per file', tone: 'problem' });
    expect(holdingFiles(s)).toBe(true);
  });

  it('a paste of the same files again in the VM shows as a copy of its own, without holding the clipboard', () => {
    const s = run([offer(), { type: 'finished', id: 1, outcome: 'done' }, { type: 'pasted-again', plan: { title: 'report.pdf', files: 1, bytes: 1024, left: [] }, at: 5000 }]);
    expect(s.items[0]).toMatchObject({ kind: 'upload', phase: 'copying', again: true });
    expect(holdingFiles(s)).toBe(false);
    expect(row(s).detail).toBe('Copying to the VM again · 0 B of 1 KiB');
  });
});

describe('what the VM copied', () => {
  const vmFiles = (at = 1000) => ({ type: 'vm-files', files: [file('report.pdf', 2048), dir('photos'), file('a.jpg', 100, 'photos')], at } as const);

  it('shows each copied file and folder with Save, and something new in the panel', () => {
    const s = run([vmFiles()]);
    expect(s.unseen).toBe(true);
    expect(transferRows(s, 1000).map(r => [r.direction, r.icon, r.title, r.detail, r.actions.map(a => a.id)])).toEqual([
      ['from-vm', 'mdi:file-outline', 'report.pdf', 'Copied in the VM · 2 KiB', ['save']],
      ['from-vm', 'mdi:folder-outline', 'photos', 'Copied in the VM · 1 file, 100 B', ['save']],
    ]);
    expect(run([{ type: 'seen' }], s).unseen).toBe(false);
  });

  it('a file over 2 GB cannot be saved, and says why', () => {
    const s = run([{ type: 'vm-files', files: [file('disk.vhdx', 3 * GB)], at: 0 }]);
    expect(row(s)).toMatchObject({ tone: 'problem', detail: 'Larger than 2 GB, the limit per file', actions: [] });
  });

  it('is saved one transfer at a time, with progress and Cancel', () => {
    let s = run([vmFiles(), { type: 'save', id: 2, where: 'folder' }, { type: 'save', id: 1, where: 'downloads' }]);
    expect(downloading(s)).toBe(true);
    expect(nextQueued(s)?.id).toBe(2);
    expect(transferRows(s, 1000).map(r => r.detail)).toEqual(['Waiting for the transfer before it', 'Waiting for the transfer before it']);
    s = run([{ type: 'started', id: 2 }, { type: 'progress', id: 2, done: 50, current: 'a.jpg' }], s);
    // One at a time.
    expect(nextQueued(s)).toBeUndefined();
    expect(transferRows(s, 1000).find(r => r.title === 'photos')).toMatchObject({
      detail: 'Saving from the VM · 50 B of 100 B · a.jpg',
      progress: 50,
      tone: 'active',
      actions: [{ id: 'cancel', label: 'Cancel' }],
    });
    s = run([{ type: 'finished', id: 2, outcome: 'done' }], s);
    expect(transferRows(s, 1000).find(r => r.title === 'photos')).toMatchObject({ detail: 'Saved in the folder you chose · 1 file, 100 B', tone: 'done' });
    expect(nextQueued(s)?.id).toBe(1);
    s = run([{ type: 'started', id: 1 }, { type: 'finished', id: 1, outcome: 'failed', problem: 'timeout' }], s);
    expect(downloading(s)).toBe(false);
    expect(transferRows(s, 1000).find(r => r.title === 'report.pdf')).toMatchObject({
      tone: 'problem',
      detail: 'The VM stopped sending for too long',
      // Try again saves it again, but is not part of Save all.
      actions: [{ id: 'retry', label: 'Try again' }, { id: 'remove', label: 'Remove' }],
    });
  });

  it('what the VM copies next replaces what was not saved; saved and running transfers stay', () => {
    let s = run([vmFiles(1000), { type: 'save', id: 1, where: 'downloads' }, { type: 'started', id: 1 }]);
    s = run([{ type: 'vm-files', files: [file('new.txt')], at: 2000 }], s);
    expect(s.items.map(i => i.kind === 'download' && i.item.name)).toEqual(['new.txt', 'report.pdf']);
    s = run([{ type: 'vm-copied', at: 1999 }], s);
    expect(s.items).toHaveLength(2);
    s = run([{ type: 'vm-copied', at: 3000 }], s);
    expect(s.items.map(i => i.kind === 'download' && i.item.name)).toEqual(['report.pdf']);
  });

  it('when the session ends, what was copied there is gone and running transfers fail', () => {
    const s = run([offer(), vmFiles(), { type: 'save', id: 2, where: 'file' }, { type: 'started', id: 2 }, { type: 'ended' }]);
    expect(s.items.map(i => [i.kind, i.phase, i.problem])).toEqual([
      ['download', 'failed', 'ended'],
      ['upload', 'failed', 'ended'],
    ]);
    expect(transferRows(s, 0)[0].actions).toEqual([{ id: 'remove', label: 'Remove' }]);
  });

  it('Remove and Clear take finished transfers away', () => {
    const s = run([offer(), { type: 'finished', id: 1, outcome: 'done' }, vmFiles()]);
    expect(run([{ type: 'remove', id: 1 }], s).items.map(i => i.id)).toEqual([2, 3]);
    expect(run([{ type: 'remove', id: 2 }], s).items.map(i => i.id)).toEqual([2, 3, 1]);
    expect(run([{ type: 'clear' }], s).items.map(i => i.id)).toEqual([2, 3]);
  });
});

describe('saving in a folder of this computer', () => {
  it('takes a name not used there yet, before the extension', () => {
    const taken = new Set(['report.pdf', 'report (2).pdf', 'photos', '.bashrc']);
    expect(freeName('new.txt', taken)).toBe('new.txt');
    expect(freeName('report.pdf', taken)).toBe('report (3).pdf');
    expect(freeName('photos', taken)).toBe('photos (2)');
    expect(freeName('.bashrc', taken)).toBe('.bashrc (2)');
  });
});
