/*
 * The remote desktop's printer, end to end in the page: the setting
 * announces "Hangar (browser)" at the connection, the jobs IronRDP streams
 * from the VM show in the Files panel, and each PDF opens in a new tab or
 * is saved. IronRDP is a fake <iron-remote-desktop> that records the
 * configuration (its printer is tested upstream); the test plays the VM
 * through the callbacks the console gave it.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IronRdp } from '../ironrdp';
import { PRINT_START, PrintEvent, PrintJobStreamCallbacks, printNotice, printReducer } from './printJobs';
import { PrintNotice } from './PrintNotice';
import { RdpConsole } from './RdpConsole';
import { defineFakeIronRdp, FakeConnection, fakeIronRdp, resetFakeIronRdp, signIn, windowsVmNamed } from './RdpConsole.fixture';

vi.mock('../useVmStatus', async () => (await import('./RdpConsole.fixture')).vmStatusModule());
vi.mock('./socket', async () => (await import('./RdpConsole.fixture')).socketModule());

type Ext = { printer?: PrintJobStreamCallbacks; printerName?: string; printerDriverName?: string; printerDeviceId?: number };

defineFakeIronRdp();

const printerFactories = {
  printJobStreamCallbacks: (cb: PrintJobStreamCallbacks) => ({ printer: cb }),
  printerName: (name: string) => ({ printerName: name }),
  printerDriverName: (driver: string) => ({ printerDriverName: driver }),
  printerDeviceId: (id: number) => ({ printerDeviceId: id }),
};
const ironrdp: IronRdp = { backend: { init: async () => undefined, Backend: {}, ...printerFactories } };

const vmWith = (defaults?: object) => windowsVmNamed('win', defaults ? { 'hangar.magesgate.com/rdp-defaults': JSON.stringify(defaults) } : {});

function show(rdp: IronRdp = ironrdp) {
  return render(<RdpConsole namespace="vms" name="win" cluster="main" ironrdp={rdp} />);
}

/** The printer the console announced in a connection, and the callbacks the VM's jobs go to. */
const printerOf = (c: FakeConnection<Ext>) => {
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
/** The notice about a print job, in the console itself (what shows in fullscreen); `hidden`: also behind the open Files panel. */
const notice = () =>
  within(screen.getByRole('region', { name: 'Remote desktop of win', hidden: true })).queryByRole('group', {
    name: 'Print job from the VM',
    hidden: true,
  });

let created: Blob[] = [];
const createObjectURL = URL.createObjectURL;
const revokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  localStorage.clear();
  resetFakeIronRdp();
  created = [];
  vmWith();
  URL.createObjectURL = vi.fn((b: Blob) => {
    created.push(b);
    return `blob:https://headlamp.example/${created.length}`;
  });
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = revokeObjectURL;
  vi.restoreAllMocks();
});

describe('the printer', () => {
  it('on by default: the VM gets the printer "Hangar (browser)" with the Microsoft Print to PDF driver', async () => {
    show();
    await signIn();
    const p = printerOf(fakeIronRdp.connections[0]);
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
    const vm = printerOf(fakeIronRdp.connections[0]).vm!;

    print(vm, 1, [PDF.subarray(0, 10), PDF.subarray(10)]);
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

  it('a notice on the screen offers the job as it arrives, until the user acts; the keyboard stays with the VM', async () => {
    const opened = vi.spyOn(window, 'open').mockReturnValue({ opener: window } as unknown as Window);
    show();
    await signIn();
    const vm = printerOf(fakeIronRdp.connections[0]).vm!;
    expect(notice()).toBeNull();
    const inVm = document.activeElement;

    print(vm, 1, [PDF], false);
    expect(notice()!.textContent).toContain('Printing in the VM');
    act(() => vm.onJobComplete(1));
    expect(notice()!.textContent).toMatch(/win print \d{4}-\d\d-\d\d \d{6}\.pdf/);
    expect(document.activeElement).toBe(inVm);

    const open = within(notice()!).getByRole('button', { name: /^Open: win print/ });
    // A press of the mouse would take the keyboard from the VM: it is prevented.
    expect(fireEvent.mouseDown(open)).toBe(false);
    fireEvent.click(open);
    expect(opened).toHaveBeenCalledWith('blob:https://headlamp.example/1', '_blank');
    expect(notice()).toBeNull();
  });

  it('several jobs: the notice has the newest, and opens the Files panel for the rest', async () => {
    show();
    await signIn();
    const vm = printerOf(fakeIronRdp.connections[0]).vm!;
    print(vm, 1);
    print(vm, 2);
    fireEvent.click(within(notice()!).getByRole('button', { name: '1 more in Files' }));
    const panel = await screen.findByRole('presentation');
    expect(within(panel).getAllByRole('listitem', { name: /^win print/ })).toHaveLength(2);
    expect(notice()).toBeNull();
    // A job that arrives while the panel is open is seen there.
    print(vm, 3);
    expect(within(panel).getAllByRole('listitem', { name: /^win print/ })).toHaveLength(3);
    fireEvent.keyDown(panel, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('presentation')).toBeNull());
    expect(notice()).toBeNull();
  });

  it('a job that did not arrive: the notice says why, until it is closed', async () => {
    show();
    await signIn();
    const vm = printerOf(fakeIronRdp.connections[0]).vm!;
    print(vm, 1, [PDF], false);
    act(() => vm.onJobError?.(1));
    expect(notice()!.textContent).toContain('Larger than 128 MiB, the limit per print job');
    fireEvent.click(within(notice()!).getByRole('button', { name: 'Close' }));
    expect(notice()).toBeNull();
  });

  it('a tab the browser did not open: the notice stays, and says to save', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    show();
    await signIn();
    print(printerOf(fakeIronRdp.connections[0]).vm!, 1);
    fireEvent.click(within(notice()!).getByRole('button', { name: /^Open/ }));
    expect(notice()!.textContent).toContain('The browser did not open a tab: use Save');
  });

  it('with the mouse captured, the notice says how to reach it', () => {
    const job: PrintEvent[] = [
      { type: 'started', at: 0, vm: 'win' },
      { type: 'printed', id: 1, file: new Blob([PDF]), format: 'pdf' },
    ];
    const props = { notice: printNotice(job.reduce(printReducer, PRINT_START)), onAction: vi.fn(), onFiles: vi.fn(), onClose: vi.fn() };
    const { rerender } = render(<PrintNotice {...props} captured={false} />);
    const release = 'Right Ctrl + Right Alt releases the mouse';
    expect(screen.queryByText(release)).toBeNull();
    rerender(<PrintNotice {...props} captured />);
    expect(screen.getByText(release)).toBeTruthy();
  });

  it('a job over the limit is reported in the panel', async () => {
    show();
    await signIn();
    const vm = printerOf(fakeIronRdp.connections[0]).vm!;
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
    print(printerOf(fakeIronRdp.connections[0]).vm!, 1, [PDF], false);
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
    print(printerOf(fakeIronRdp.connections[0]).vm!, 1);
    const panel = await openFiles();
    expect(within(panel).getByRole('listitem', { name: JOB_NAME })).toBeTruthy();
    expect(within(panel).queryByRole('region', { name: 'To the VM' })).toBeNull();
    expect(panel.textContent).toContain('Print to “Hangar (browser)” in the VM');
  });

  it("off by the VM's defaults: no printer; with File transfer off too, no Files button", async () => {
    vmWith({ printer: false, fileTransfer: false });
    show();
    await signIn();
    expect(printerOf(fakeIronRdp.connections[0])).toEqual({ name: undefined, driver: undefined, deviceId: undefined, vm: undefined });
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
    act(() => printerOf(fakeIronRdp.connections[0]).vm!.onPrinterAnnounced?.(2, false, 0xc0000001));
    const panel = await openFiles();
    expect(panel.textContent).toContain('The VM did not take the “Hangar (browser)” printer in this session');
  });
});
