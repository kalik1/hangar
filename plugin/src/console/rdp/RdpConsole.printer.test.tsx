/*
 * The remote desktop's printer, end to end in the page: the setting
 * announces "Hangar (browser)" at the connection, the jobs IronRDP streams
 * from the VM show in the Files panel, and each PDF opens in a new tab or
 * is saved. IronRDP is a fake <iron-remote-desktop> that records the
 * configuration (its printer is tested upstream); the test plays the VM
 * through the callbacks the console gave it.
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { windowsVm, windowsVmi } from '../../model/guestinfo.fixture';
import { Obj } from '../../model/types';
import { powerState } from '../../model/vm';
import type { IronRdp } from '../ironrdp';
import type { PrintJobStreamCallbacks } from './printJobs';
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

type Ext = { printer?: PrintJobStreamCallbacks; printerName?: string; printerDriverName?: string; printerDeviceId?: number };

/** What the fake IronRDP was asked: one entry per connection. */
let connections: { extensions: Ext[] }[] = [];
let endSession: (() => void) | null = null;

function fakeUserInteraction() {
  const builder: Record<string, unknown> = {};
  let extensions: Ext[] = [];
  for (const m of ['withDestination', 'withProxyAddress', 'withWebSocketProtocols', 'withAuthToken', 'withUsername', 'withPassword', 'withDesktopSize']) {
    builder[m] = () => builder;
  }
  builder.withExtension = (e: Ext) => {
    extensions.push(e);
    return builder;
  };
  builder.build = () => {
    const config = { extensions };
    extensions = [];
    return config;
  };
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
    invokeExtension: () => undefined,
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

const printerFactories = {
  printJobStreamCallbacks: (cb: PrintJobStreamCallbacks) => ({ printer: cb }),
  printerName: (name: string) => ({ printerName: name }),
  printerDriverName: (driver: string) => ({ printerDriverName: driver }),
  printerDeviceId: (id: number) => ({ printerDeviceId: id }),
};
const ironrdp: IronRdp = { backend: { init: async () => undefined, Backend: {}, ...printerFactories } };

function vmWith(defaults?: object) {
  const vm = windowsVm();
  if (defaults) vm.metadata.annotations = { ...vm.metadata.annotations, 'hangar.magesgate.com/rdp-defaults': JSON.stringify(defaults) };
  vm.metadata.name = 'win';
  watch.vm = vm;
}

function show(rdp: IronRdp = ironrdp) {
  return render(<RdpConsole namespace="vms" name="win" cluster="main" ironrdp={rdp} />);
}

async function signIn(n = 1) {
  fireEvent.change(screen.getByLabelText('User name'), { target: { value: 'alice' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(connections.length).toBe(n));
  await waitFor(() => expect(screen.getByText('Connected')).toBeTruthy());
}

/** The printer the console announced in a connection, and the callbacks the VM's jobs go to. */
const printerOf = (c: { extensions: Ext[] }) => {
  const find = <K extends keyof Ext>(k: K) => c.extensions.find(e => e[k] !== undefined)?.[k];
  return { name: find('printerName'), driver: find('printerDriverName'), deviceId: find('printerDeviceId'), vm: find('printer') };
};

const PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj << >> endobj\n%%EOF\n');
const JOB_NAME = /^win print \d{4}-\d\d-\d\d \d{6}\.pdf$/;

/** The VM prints one job through the console's callbacks. */
function print(vm: PrintJobStreamCallbacks, fileId: number, chunks: Uint8Array[] = [PDF], complete = true) {
  act(() => {
    vm.onJobStart?.(fileId, 2);
    for (const c of chunks) vm.onJobData(fileId, c);
    if (complete) vm.onJobComplete(fileId);
  });
}

async function openFiles() {
  fireEvent.click(screen.getByRole('button', { name: 'Files' }));
  return screen.findByRole('presentation');
}
const consoleRegion = () => screen.getByRole('region', { name: 'Remote desktop of win' });

let created: Blob[] = [];
const createObjectURL = URL.createObjectURL;
const revokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  localStorage.clear();
  connections = [];
  endSession = null;
  created = [];
  watch.vmi = windowsVmi();
  watch.vmi.metadata.name = 'win';
  vmWith();
  URL.createObjectURL = vi.fn((b: Blob) => {
    created.push(b);
    return `blob:https://headlamp.example/${created.length}`;
  });
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  localStorage.clear();
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = revokeObjectURL;
  vi.restoreAllMocks();
});

describe('the printer', () => {
  it('on by default: the VM gets the printer "Hangar (browser)" with the Microsoft Print to PDF driver', async () => {
    show();
    await signIn();
    const p = printerOf(connections[0]);
    expect(p).toMatchObject({ name: 'Hangar (browser)', driver: 'Microsoft Print to PDF', deviceId: 2 });
    expect(typeof p.vm?.onJobData).toBe('function');
  });

  it('a job printed in the VM is offered in the Files panel: Open shows the PDF in a new tab, Save downloads it', async () => {
    const opened = vi.spyOn(window, 'open').mockReturnValue({ opener: window } as unknown as Window);
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    show();
    await signIn();
    const vm = printerOf(connections[0]).vm!;

    print(vm, 1, [PDF.subarray(0, 10), PDF.subarray(10)]);
    expect(consoleRegion().textContent).toContain('Printed: open Files for the PDF');

    const panel = await openFiles();
    const job = within(panel).getByRole('listitem', { name: JOB_NAME });
    const title = job.getAttribute('aria-label')!;
    expect(job.textContent).toContain(`Printed in the VM · ${PDF.length} B`);

    fireEvent.click(within(job).getByRole('button', { name: `Open: ${title}` }));
    expect(opened).toHaveBeenCalledWith('blob:https://headlamp.example/1', '_blank');
    expect(created[0].type).toBe('application/pdf');
    expect(created[0].size).toBe(PDF.length);

    await act(async () => {
      fireEvent.click(within(job).getByRole('button', { name: `Save: ${title}` }));
    });
    expect(downloads).toEqual([title]);
    await waitFor(() => expect(job.textContent).toContain(`Saved in the browser's downloads · ${PDF.length} B`));

    fireEvent.click(within(job).getByRole('button', { name: `Remove: ${title}` }));
    await waitFor(() => expect(within(panel).queryByRole('listitem', { name: JOB_NAME })).toBeNull());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:https://headlamp.example/1');
  });

  it('a job over the limit is reported in the panel', async () => {
    show();
    await signIn();
    const vm = printerOf(connections[0]).vm!;
    // IronRDP takes up to 128 MiB per job and drops the rest of a larger one.
    print(vm, 1, [PDF], false);
    act(() => vm.onJobError?.(1));
    const panel = await openFiles();
    const job = within(panel).getByRole('listitem', { name: JOB_NAME });
    expect(job.textContent).toContain('Larger than 128 MiB, the limit per print job');
    expect(within(job).queryByRole('button', { name: /^Open/ })).toBeNull();
  });

  it('a job still printing when the session ends says it did not arrive', async () => {
    show();
    await signIn();
    print(printerOf(connections[0]).vm!, 1, [PDF], false);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    });
    await waitFor(() => expect(screen.getByText('Reconnect')).toBeTruthy());
    const panel = await openFiles();
    expect(within(panel).getByRole('listitem', { name: JOB_NAME }).textContent).toContain('The session ended before the print job arrived');
  });

  it('with File transfer off, the Files panel still brings the print jobs', async () => {
    vmWith({ fileTransfer: false });
    show();
    await signIn();
    print(printerOf(connections[0]).vm!, 1);
    const panel = await openFiles();
    expect(within(panel).getByRole('listitem', { name: JOB_NAME })).toBeTruthy();
    expect(within(panel).queryByRole('region', { name: 'To the VM' })).toBeNull();
    expect(panel.textContent).toContain('Print to “Hangar (browser)” in the VM');
  });

  it("off by the VM's defaults: no printer; with File transfer off too, no Files button", async () => {
    vmWith({ printer: false, fileTransfer: false });
    show();
    await signIn();
    expect(printerOf(connections[0])).toEqual({ name: undefined, driver: undefined, deviceId: undefined, vm: undefined });
    expect(screen.queryByRole('button', { name: 'Files' })).toBeNull();
  });

  it('is an option of the settings menu, and unavailable in a build of the client without the printer', async () => {
    show({ backend: { init: async () => undefined, Backend: {} } });
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByRole('checkbox', { name: 'Printer' })).toHaveProperty('disabled', true);
    expect(screen.getByText('Not in this build of the remote desktop client')).toBeTruthy();
  });

  it('the VM did not take the printer: the panel says so', async () => {
    show();
    await signIn();
    act(() => printerOf(connections[0]).vm!.onPrinterAnnounced?.(2, false, 0xc0000001));
    const panel = await openFiles();
    expect(panel.textContent).toContain('The VM did not take the “Hangar (browser)” printer in this session');
  });
});
