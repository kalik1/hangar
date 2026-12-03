/*
 * The remote desktop's shared folder, end to end in the page: the setting
 * announces the drive at the connection, the toolbar's Share folder picks
 * the folder, and the VM's requests (handed over by IronRDP) are answered
 * from it. IronRDP is a fake <iron-remote-desktop> that records the
 * configuration and the replies; the folder is an in-memory one behind the
 * File System Access API's handles.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { windowsVm, windowsVmi } from '../../model/guestinfo.fixture';
import { Obj } from '../../model/types';
import { powerState } from '../../model/vm';
import type { IronRdp } from '../ironrdp';
import { NT } from './ntstatus';
import { RdpConsole } from './RdpConsole';
import type { DriveReply, DriveRequest } from './sharedFolder';
import { memoryFolder } from './sharedFolder.fixture';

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
  headlampSocket: async (path: string) => ({ url: `wss://headlamp.example/clusters/main${path}`, protocols: ['base64.binary.k8s.io'] }),
  watchSocket: () => ({ close: () => undefined, closed: () => undefined, traffic: () => ({ received: 0, sent: 0 }) }),
}));

type Ext = { drives?: { deviceId: number; name: string }[]; driveRequestCallback?: (r: DriveRequest) => void; gfxH264?: boolean };

/** What the fake IronRDP was asked: one entry per connection. */
let connections: { extensions: Ext[] }[] = [];
/** The drive replies the page sent through invokeExtension. */
let replies: DriveReply[] = [];
let endSession: (() => void) | null = null;

function fakeUserInteraction() {
  const extensions: Ext[] = [];
  const builder: Record<string, unknown> = {};
  for (const m of ['withDestination', 'withProxyAddress', 'withWebSocketProtocols', 'withAuthToken', 'withUsername', 'withPassword', 'withDesktopSize']) {
    builder[m] = () => builder;
  }
  builder.withExtension = (e: Ext) => {
    extensions.push(e);
    return builder;
  };
  builder.build = () => ({ extensions });
  return {
    configBuilder: () => builder,
    connect: async (config: { extensions: Ext[] }) => {
      connections.push(config);
      return {
        initialDesktopSize: { width: 1280, height: 800 },
        run: () =>
          new Promise<{ reason(): string }>(resolve => {
            endSession = () => resolve({ reason: () => 'user initiated disconnect' });
          }),
      };
    },
    setVisibility: () => undefined,
    setScale: () => undefined,
    resize: () => undefined,
    ctrlAltDel: () => undefined,
    shutdown: () => endSession?.(),
    invokeExtension: (e: { driveReply?: DriveReply }) => {
      if (e.driveReply) replies.push(e.driveReply);
    },
  };
}

if (!customElements.get('iron-remote-desktop')) {
  customElements.define(
    'iron-remote-desktop',
    class extends HTMLElement {
      connectedCallback() {
        setTimeout(() => this.dispatchEvent(new CustomEvent('ready', { detail: { irgUserInteraction: fakeUserInteraction() } })));
      }
    }
  );
}

const ironrdp: IronRdp = {
  backend: {
    init: async () => undefined,
    Backend: {},
    gfxH264: (on: boolean) => ({ gfxH264: on }),
    drives: (list: unknown) => ({ drives: list }),
    driveRequestCallback: (cb: unknown) => ({ driveRequestCallback: cb }),
    driveReply: (r: unknown) => ({ driveReply: r }),
  },
};

function vmWith(annotations: Record<string, string> = {}) {
  const vm = windowsVm();
  vm.metadata.annotations = { ...vm.metadata.annotations, ...annotations };
  vm.metadata.name = 'win';
  watch.vm = vm;
}
const sharedFolderOn = () => vmWith({ 'hangar.magesgate.com/rdp-defaults': '{"sharedFolder": true}' });

async function signIn(n = 1) {
  fireEvent.change(screen.getByLabelText('User name'), { target: { value: 'alice' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(connections.length).toBe(n));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Disconnect' })).toHaveProperty('disabled', false));
}

const driveOf = (c: { extensions: Ext[] }) => c.extensions.find(e => e.drives)?.drives;
const callbackOf = (c: { extensions: Ext[] }) => c.extensions.find(e => e.driveRequestCallback)!.driveRequestCallback!;
const shareButton = () => screen.queryByRole('button', { name: 'Share folder' }) as HTMLButtonElement | null;

/** The VM asks; the page's reply. */
let nextId = 1;
async function ask(cb: (r: DriveRequest) => void, r: Record<string, unknown>): Promise<DriveReply> {
  const id = nextId++;
  act(() => cb({ id, deviceId: 100, fileId: 0, ...r } as DriveRequest));
  let found: DriveReply | undefined;
  await waitFor(() => {
    found = replies.find(x => x.id === id);
    expect(found).toBeDefined();
  });
  return found!;
}
const openRoot = { op: 'create', path: '\\', desiredAccess: 1, disposition: 1, options: 1, attributes: 0, shareAccess: 7 };

beforeEach(() => {
  localStorage.clear();
  connections = [];
  replies = [];
  endSession = null;
  watch.vmi = windowsVmi();
  watch.vmi.metadata.name = 'win';
  vmWith();
});

const requestFullscreen = HTMLElement.prototype.requestFullscreen;

afterEach(() => {
  localStorage.clear();
  delete (window as any).showDirectoryPicker;
  HTMLElement.prototype.requestFullscreen = requestFullscreen;
  Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
});

describe('the shared folder', () => {
  it('in a browser without the File System Access API (Firefox, Safari): no button, the setting unavailable, no drive', async () => {
    sharedFolderOn();
    render(<RdpConsole namespace="vms" name="win" cluster="main" ironrdp={ironrdp} />);
    await signIn();
    expect(shareButton()).toBeNull();
    expect(driveOf(connections[0])).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByRole('checkbox', { name: 'Shared folder' })).toHaveProperty('disabled', true);
    expect(screen.getByText('Chrome and Edge only')).toBeTruthy();
  });

  it('off by default: no drive and no button', async () => {
    (window as any).showDirectoryPicker = vi.fn();
    render(<RdpConsole namespace="vms" name="win" cluster="main" ironrdp={ironrdp} />);
    await signIn();
    expect(driveOf(connections[0])).toBeUndefined();
    expect(shareButton()).toBeNull();
  });

  it('on: the drive is announced; the folder the user chooses answers the VM, for this session only', async () => {
    const fs = memoryFolder({ Projects: { 'plan.txt': 'step one', src: {} } });
    const picker = vi.fn(async () => fs.handle('Projects'));
    (window as any).showDirectoryPicker = picker;
    sharedFolderOn();
    render(<RdpConsole namespace="vms" name="win" cluster="main" ironrdp={ironrdp} />);
    // Before a session there is nothing to share with.
    expect(shareButton()!.disabled).toBe(true);
    await signIn();
    expect(driveOf(connections[0])).toEqual([{ deviceId: 100, name: 'Hangar' }]);
    const vm = callbackOf(connections[0]);

    // The drive is there before a folder is chosen, not ready.
    expect((await ask(vm, openRoot)).status).toBe(NT.DEVICE_NOT_READY);

    fireEvent.click(shareButton()!);
    fireEvent.click(screen.getByRole('button', { name: 'Choose a folder…' }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Shared folder' }).textContent).toContain('“Projects” is shared with win'));
    expect(picker).toHaveBeenCalledWith({ id: 'hangar-shared-folder', mode: 'readwrite' });

    const root = await ask(vm, openRoot);
    expect(root.status).toBe(NT.SUCCESS);
    const listing = await ask(vm, { op: 'list', fileId: root.fileId, path: '\\*' });
    expect(listing.entries!.map(e => e.name)).toEqual(['plan.txt', 'src']);
    // A file the VM writes lands in the folder.
    const created = await ask(vm, { ...openRoot, path: '\\notes.txt', disposition: 2, options: 0x40 });
    await ask(vm, { op: 'write', fileId: created.fileId, offset: 0, data: new TextEncoder().encode('from the VM') });
    act(() => vm({ id: 0, deviceId: 100, fileId: created.fileId!, op: 'close' }));
    await waitFor(() => expect(fs.text('Projects/notes.txt')).toBe('from the VM'));

    fireEvent.click(screen.getByRole('button', { name: 'Stop sharing' }));
    expect((await ask(vm, openRoot)).status).toBe(NT.DEVICE_NOT_READY);
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Shared folder' }), { key: 'Escape' });

    // A new session starts without a folder.
    fireEvent.click(shareButton()!);
    fireEvent.click(screen.getByRole('button', { name: 'Choose a folder…' }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Shared folder' }).textContent).toContain('“Projects” is shared'));
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Shared folder' }), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Disconnect' })).toHaveProperty('disabled', true));
    expect(shareButton()!.disabled).toBe(true);
  });

  it('in fullscreen, its panel opens inside the fullscreen console, like Clipboard and Settings', async () => {
    (window as any).showDirectoryPicker = vi.fn();
    sharedFolderOn();
    HTMLElement.prototype.requestFullscreen = function (this: HTMLElement) {
      Object.defineProperty(document, 'fullscreenElement', { value: this, configurable: true });
      document.dispatchEvent(new Event('fullscreenchange'));
      return Promise.resolve();
    };
    render(<RdpConsole namespace="vms" name="win" cluster="main" ironrdp={ironrdp} />);
    await signIn();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }));
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeTruthy());
    fireEvent.click(shareButton()!);
    const shell = screen.getByRole('region', { name: 'Remote desktop of win', hidden: true });
    expect(shell.contains(screen.getByRole('dialog', { name: 'Shared folder' }))).toBe(true);
  });

  it('turned on during a session: the button waits for the next connection', async () => {
    (window as any).showDirectoryPicker = vi.fn();
    render(<RdpConsole namespace="vms" name="win" cluster="main" ironrdp={ironrdp} />);
    await signIn();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Shared folder' }));
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Remote desktop settings' }), { key: 'Escape' });
    expect(shareButton()!.disabled).toBe(true);
    expect(driveOf(connections[0])).toBeUndefined();
  });
});
