/*
 * File transfer in the remote desktop console, end to end in the page:
 * files dropped on the screen go on the VM's clipboard through IronRDP's
 * file transfer provider, files the VM copied are saved from the Files
 * panel, and what goes wrong shows there. IronRDP is a fake
 * <iron-remote-desktop> with a fake provider (the real one is tested
 * upstream, and patch file-transfer-cancel with it); the VM watch is a fixed running
 * Windows VM.
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { windowsVm, windowsVmi } from '../../model/guestinfo.fixture';
import { Obj } from '../../model/types';
import { powerState } from '../../model/vm';
import type { IronRdp } from '../ironrdp';
import type { DroppedFile, IronStorage } from './fileProvider';
import { RdpConsole } from './RdpConsole';

const watch = vi.hoisted(() => ({ vm: null as Obj | null, vmi: null as Obj | null }));

vi.mock('../useVmStatus', () => ({
  isConsoleAvailable: (vmi: Obj | null) => vmi?.status?.phase === 'Running',
  useVmStatus: () => ({
    loaded: true,
    missing: false,
    vm: watch.vm,
    vmi: watch.vmi,
    vmiUid: watch.vmi?.metadata.uid,
    available: true,
    power: watch.vm ? powerState(watch.vm as any, watch.vmi as any) : null,
  }),
}));
vi.mock('./socket', () => ({
  headlampSocket: async (path: string) => ({ url: `wss://headlamp.example/clusters/main${path}`, protocols: [] }),
  watchSocket: () => ({ close: () => undefined, closed: () => undefined, traffic: () => ({ received: 0, sent: 0 }) }),
}));

const GB = 1024 ** 3;

/** IronRDP's file transfer provider, driven by the test. */
class FakeProvider {
  handlers = new Map<string, Set<(...a: any[]) => void>>();
  uploads: { files: DroppedFile[]; resolve: () => void; reject: (e: Error) => void }[] = [];
  downloads: { name: string; index: number; transferId: number; resolve: (b: Blob) => void; reject: (e: Error) => void }[] = [];
  cancelledDownloads: number[] = [];
  constructor(readonly options: { storageBackend: IronStorage }) {
    providers.push(this);
  }
  on(e: string, h: (...a: any[]) => void) {
    if (!this.handlers.has(e)) this.handlers.set(e, new Set());
    this.handlers.get(e)!.add(h);
  }
  off(e: string, h: (...a: any[]) => void) {
    this.handlers.get(e)?.delete(h);
  }
  emit(e: string, ...args: unknown[]) {
    act(() => this.handlers.get(e)?.forEach(h => h(...args)));
  }
  uploadFiles(files: DroppedFile[]) {
    const transferIds = new Map(files.map((_, i) => [i, 100 + i]));
    const completion = new Promise<void>((resolve, reject) => this.uploads.push({ files, resolve, reject }));
    this.handlers.get('upload-batch-started')?.forEach(h => h(transferIds, files));
    return { transferIds, completion };
  }
  cancelUpload() {
    const u = this.uploads[this.uploads.length - 1];
    if (!u) return false;
    const e = new Error('Upload cancelled');
    e.name = 'AbortError';
    u.reject(e);
    return true;
  }
  downloadFile(file: { name: string }, index: number) {
    const transferId = 500 + this.downloads.length;
    const completion = new Promise<Blob>((resolve, reject) => this.downloads.push({ name: file.name, index, transferId, resolve, reject }));
    return { transferId, completion };
  }
  /** The VM sends the file: IronRDP writes it to the console's storage. */
  async send(i: number, bytes: number[]) {
    const d = this.downloads[i];
    const h = await this.options.storageBackend.createWriteHandle(d.name, bytes.length);
    await h.write(Uint8Array.from(bytes));
    this.emit('download-progress', { transferId: d.transferId, fileIndex: d.index, fileName: d.name, bytesTransferred: bytes.length, totalBytes: bytes.length });
    d.resolve(await h.finalize());
  }
  cancelDownload(id: number) {
    this.cancelledDownloads.push(id);
    const d = this.downloads.find(x => x.transferId === id);
    const e = new Error('Download cancelled');
    e.name = 'AbortError';
    d?.reject(e);
    return !!d;
  }
  async handleDrop(e: DragEvent): Promise<DroppedFile[]> {
    e.preventDefault();
    return Array.from(e.dataTransfer?.files ?? []).map(file => ({ file, name: file.name, size: file.size, lastModified: file.lastModified }));
  }
  dispose() {
    this.handlers.clear();
  }
}

let providers: FakeProvider[] = [];
/** What reached the VM's clipboard as text or nothing (Hangar's clipboard channel). */
let vmClipboard: { items: [string, unknown][] }[] = [];
/** The VM opens its clipboard (IronRDP's force-update callback). */
let openVmClipboard: (() => void) | null = null;
let endSession: (() => void) | null = null;
let enabled: unknown[] = [];

class FakeClipboardData {
  list: [string, unknown][] = [];
  addText(m: string, t: string) {
    this.list.push([m, t]);
  }
  addBinary(m: string, b: Uint8Array) {
    this.list.push([m, b]);
  }
  items() {
    return this.list.map(([m, v]) => ({ mimeType: () => m, value: () => v }));
  }
}

/** IronRDP's SessionBuilder and session, as Hangar's clipboard wrapper reaches them. */
class FakeSessionBuilder {
  remoteClipboardChangedCallback() {
    return this;
  }
  forceClipboardUpdateCallback(cb: () => void) {
    openVmClipboard = cb;
    return this;
  }
  async connect() {
    return {
      onClipboardPaste: async (data: FakeClipboardData) => {
        vmClipboard.push({ items: data.list });
      },
      applyInputs: () => undefined,
      run: () => new Promise(() => undefined),
    };
  }
}

function fakeUserInteraction(el: HTMLElement & { module?: any }) {
  const builder: Record<string, unknown> = {};
  for (const m of ['withDestination', 'withProxyAddress', 'withWebSocketProtocols', 'withAuthToken', 'withUsername', 'withPassword', 'withDesktopSize', 'withExtension']) {
    builder[m] = () => builder;
  }
  builder.build = () => ({});
  return {
    configBuilder: () => builder,
    enableFileTransfer: (p: unknown) => enabled.push(p),
    connect: async () => {
      // What the element does: a session from its module, with Hangar's clipboard.
      await new el.module.SessionBuilder().connect();
      return {
        initialDesktopSize: { width: 1280, height: 800 },
        run: () =>
          new Promise<{ reason(): string }>(resolve => {
            endSession = () => resolve({ reason: () => 'user initiated disconnect' });
          }),
      };
    },
    setVisibility: () => undefined,
    ctrlAltDel: () => undefined,
    shutdown: () => endSession?.(),
  };
}

if (!customElements.get('iron-remote-desktop')) {
  customElements.define(
    'iron-remote-desktop',
    class extends HTMLElement {
      connectedCallback() {
        setTimeout(() => this.dispatchEvent(new CustomEvent('ready', { detail: { irgUserInteraction: fakeUserInteraction(this) } })));
      }
    }
  );
}

const ironrdp: IronRdp = {
  backend: {
    init: async () => undefined,
    Backend: {
      SessionBuilder: FakeSessionBuilder,
      ClipboardData: FakeClipboardData,
      InputTransaction: class {},
      DeviceEvent: { keyPressed: () => ({}), keyReleased: () => ({}) },
    },
    RdpFileTransferProvider: FakeProvider,
  },
};

function show() {
  return render(<RdpConsole namespace="vms" name="win" cluster="main" ironrdp={ironrdp} />);
}

async function signIn({ openClipboard = true } = {}) {
  fireEvent.change(screen.getByLabelText('User name'), { target: { value: 'alice' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(screen.getByText('Connected')).toBeTruthy());
  if (openClipboard) act(() => openVmClipboard?.());
}

const consoleRegion = () => screen.getByRole('region', { name: 'Remote desktop of win' });
const theScreen = () => document.querySelector('iron-remote-desktop')!.parentElement!;

function file(name: string, size?: number) {
  const f = new File(['data'], name, { lastModified: 7 });
  if (size !== undefined) Object.defineProperty(f, 'size', { value: size });
  return f;
}

async function drop(...files: File[]) {
  const dataTransfer = { types: ['Files'], files, dropEffect: 'none' };
  fireEvent.dragEnter(theScreen(), { dataTransfer });
  fireEvent.dragOver(theScreen(), { dataTransfer });
  await act(async () => {
    fireEvent.drop(theScreen(), { dataTransfer });
    await new Promise(r => setTimeout(r, 0));
  });
}

async function openFiles() {
  fireEvent.click(screen.getByRole('button', { name: 'Files' }));
  return screen.findByRole('presentation');
}

const row = (panel: HTMLElement, title: string) => within(panel).getByRole('listitem', { name: title });

beforeEach(() => {
  localStorage.clear();
  providers = [];
  vmClipboard = [];
  enabled = [];
  openVmClipboard = null;
  endSession = null;
  watch.vmi = windowsVmi();
  watch.vmi.metadata.name = 'win';
  watch.vm = windowsVm();
  watch.vm.metadata.name = 'win';
});

afterEach(() => {
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the File transfer setting', () => {
  it("on by default: each session gets IronRDP's file transfer, and the toolbar its Files panel", async () => {
    show();
    await signIn();
    expect(providers).toHaveLength(1);
    expect(enabled).toEqual([providers[0]]);
    expect(screen.getByRole('button', { name: 'Files' })).toBeTruthy();
  });

  it("off by the VM's defaults: no file transfer and no Files button", async () => {
    watch.vm!.metadata.annotations = { ...watch.vm!.metadata.annotations, 'hangar.magesgate.com/rdp-defaults': '{"fileTransfer": false}' };
    show();
    await signIn();
    expect(providers).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Files' })).toBeNull();
  });
});

describe('files to the VM', () => {
  it('dropped on the screen, they go on the clipboard; the screen says to paste them within 60 s; then they are copied', async () => {
    show();
    await signIn();
    const p = providers[0];
    await drop(file('report.pdf'));
    expect(p.uploads[0].files.map(f => f.name)).toEqual(['report.pdf']);
    expect(consoleRegion().textContent).toContain("Sending report.pdf to the VM's clipboard…");

    p.emit('format-list-response', true);
    expect(consoleRegion().textContent).toContain('Paste report.pdf in a folder of the VM (Ctrl+V) within 60 s');
    // Meanwhile Hangar puts nothing else on the VM's clipboard: Ctrl+V pastes the files.
    fireEvent.click(screen.getByRole('button', { name: 'Clipboard' }));
    const tray = await screen.findByRole('presentation');
    expect(tray.textContent).toContain("Files from this computer are on the VM's clipboard");
    expect(within(tray).getByRole('button', { name: "Put on the VM's clipboard" })).toHaveProperty('disabled', true);
    await act(async () => {
      fireEvent.keyDown(tray, { key: 'Escape' });
    });
    await waitFor(() => expect(screen.queryByRole('presentation')).toBeNull());

    p.emit('upload-progress', { transferId: 100, fileIndex: 0, fileName: 'report.pdf', bytesTransferred: 2, totalBytes: 4 });
    expect(consoleRegion().textContent).toContain('Copying to the VM · 50%');
    expect(consoleRegion().textContent).not.toContain('Paste report.pdf');

    await act(async () => p.uploads[0].resolve());
    const panel = await openFiles();
    expect(row(panel, 'report.pdf').textContent).toContain('Copied to the VM · 4 B');
  });

  it('a file over 2 GB is left out, and the panel says why', async () => {
    show();
    await signIn();
    await drop(file('disk.iso', 3 * GB));
    expect(providers[0].uploads).toHaveLength(0);
    const panel = await openFiles();
    expect(row(panel, 'disk.iso').textContent).toContain('Larger than 2 GB, the limit per file');
  });

  it('not pasted within 60 s: the panel says so', async () => {
    show();
    await signIn();
    const p = providers[0];
    await drop(file('report.pdf'));
    p.emit('format-list-response', true);
    await act(async () => p.uploads[0].reject(new Error('The remote did not request the files in time, so the paste was not completed')));
    const panel = await openFiles();
    expect(row(panel, 'report.pdf').textContent).toContain('Not pasted in a folder of the VM within 60 s: send the files again');
  });

  it("Cancel withdraws them, and empties the VM's clipboard", async () => {
    show();
    await signIn();
    const p = providers[0];
    await drop(file('report.pdf'));
    p.emit('format-list-response', true);
    const before = vmClipboard.length;
    await act(async () => {
      fireEvent.click(within(consoleRegion()).getByRole('button', { name: 'Cancel' }));
    });
    await waitFor(() => expect(vmClipboard.length).toBe(before + 1));
    expect(vmClipboard[vmClipboard.length - 1].items).toEqual([]);
    const panel = await openFiles();
    expect(row(panel, 'report.pdf').textContent).toContain('Cancelled');
  });

  it('a VM that does not answer did not take them (file copy off in the guest)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show();
    await signIn();
    await drop(file('report.pdf'));
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    const panel = await openFiles();
    expect(row(panel, 'report.pdf').textContent).toContain('The VM did not take the files');
  });

  it("wait until the VM's clipboard is open", async () => {
    show();
    await signIn({ openClipboard: false });
    await drop(file('report.pdf'));
    expect(providers[0].uploads).toHaveLength(0);
    expect(consoleRegion().textContent).toContain("Files go once the VM's clipboard is open, after the sign-in");
  });
});

describe('files from the VM', () => {
  const copied = (p: FakeProvider) =>
    p.emit('files-available', [
      { name: 'report.pdf', size: 4, lastModified: 0 },
      { name: 'disk.vhdx', size: 3 * GB, lastModified: 0 },
    ]);

  it('show in the Files panel, and Save brings them as a download of the browser', async () => {
    const saved: string[] = [];
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    show();
    await signIn();
    const p = providers[0];
    copied(p);
    expect(consoleRegion().textContent).toContain('The VM copied files: open Files to save them');
    const panel = await openFiles();
    expect(row(panel, 'disk.vhdx').textContent).toContain('Larger than 2 GB, the limit per file');
    fireEvent.click(within(panel).getByRole('button', { name: 'Save: report.pdf' }));
    await waitFor(() => expect(p.downloads).toHaveLength(1));
    expect(p.downloads[0]).toMatchObject({ name: 'report.pdf', index: 0 });
    await act(async () => p.send(0, [1, 2, 3, 4]));
    await waitFor(() => expect(row(panel, 'report.pdf').textContent).toContain("Saved in the browser's downloads · 4 B"));
    expect(saved).toEqual(['report.pdf']);
  });

  it('Cancel stops a save; the session ending fails the ones running', async () => {
    show();
    await signIn();
    const p = providers[0];
    copied(p);
    const panel = await openFiles();
    fireEvent.click(within(panel).getByRole('button', { name: 'Save: report.pdf' }));
    await waitFor(() => expect(p.downloads).toHaveLength(1));
    await act(async () => {
      fireEvent.click(within(panel).getByRole('button', { name: 'Cancel: report.pdf' }));
    });
    expect(p.cancelledDownloads).toEqual([500]);
    await waitFor(() => expect(row(panel, 'report.pdf').textContent).toContain('Cancelled'));

    fireEvent.click(within(panel).getByRole('button', { name: 'Try again: report.pdf' }));
    await waitFor(() => expect(p.downloads).toHaveLength(2));
    await act(async () => {
      fireEvent.keyDown(panel, { key: 'Escape' });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    });
    const again = await openFiles();
    await waitFor(() => expect(row(again, 'report.pdf').textContent).toContain('The remote desktop session ended'));
  });
});
