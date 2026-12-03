/*
 * The page around a remote desktop console in its end-to-end tests
 * (RdpConsole.*.test.tsx): a fixed running Windows VM instead of the VM
 * watch, Headlamp's websocket left out, and IronRDP as a fake
 * <iron-remote-desktop> that records the configuration of each connection
 * and runs a session until the console shuts it down.
 *
 * A test file mocks the two modules with these factories (vi.mock is
 * per file):
 *
 *   vi.mock('../useVmStatus', async () => (await import('./RdpConsole.fixture')).vmStatusModule());
 *   vi.mock('./socket', async () => (await import('./RdpConsole.fixture')).socketModule());
 *
 * then defines the element once (defineFakeIronRdp) and resets the fake
 * in its beforeEach (resetFakeIronRdp, windowsVmNamed). This module must
 * not import the console (RdpConsole): the mocks' factories import it, and
 * the console imports the mocked modules.
 */

import { fireEvent, screen, waitFor } from '@testing-library/react';
import { expect } from 'vitest';
import { windowsVm, windowsVmi } from '../../model/guestinfo.fixture';
import type { Obj } from '../../model/types';
import { powerState } from '../../model/vm';

/** The VM and its instance the console sees (the VM watch's answer). */
export const vmWatch = { vm: null as Obj | null, vmi: null as Obj | null };

/** The mock of console/useVmStatus: the watch answers vmWatch. */
export function vmStatusModule() {
  return {
    isConsoleAvailable: (vmi: Obj | null) => vmi?.status?.phase === 'Running',
    useVmStatus: () => ({
      loaded: true,
      missing: false,
      vm: vmWatch.vm,
      vmi: vmWatch.vmi,
      vmiUid: vmWatch.vmi?.metadata.uid,
      available: true,
      power: vmWatch.vm ? powerState(vmWatch.vm as any, vmWatch.vmi as any) : null,
    }),
  };
}

/** The mock of rdp/socket: Headlamp's websocket URL and the watched socket, with `traffic` as its byte counts. */
export function socketModule(o: { protocols?: string[]; traffic?: { received: number; sent: number } } = {}) {
  return {
    headlampSocket: async (path: string) => ({ url: `wss://headlamp.example/clusters/main${path}`, protocols: o.protocols ?? [] }),
    watchSocket: () => ({ close: () => undefined, closed: () => undefined, traffic: () => o.traffic ?? { received: 0, sent: 0 } }),
  };
}

/** One connection the fake IronRDP opened: the extensions and the desktop size it was configured with. */
export interface FakeConnection<E = any> {
  extensions: E[];
  desktopSize?: unknown;
}

/** What the fake IronRDP did: its connections, the resizes asked of the running session, and how that session ends. */
export const fakeIronRdp = {
  connections: [] as FakeConnection[],
  resizes: [] as unknown[][],
  /** Ends the running session as IronRDP does after shutdown(). */
  endSession: null as (() => void) | null,
};

export function resetFakeIronRdp() {
  fakeIronRdp.connections = [];
  fakeIronRdp.resizes = [];
  fakeIronRdp.endSession = null;
}

/** The extensions of the last connection. */
export const lastExtensions = <E = any>(): E[] => (fakeIronRdp.connections.at(-1)?.extensions ?? []) as E[];

/**
 * IronRDP's UserInteraction: a config builder recording the extensions
 * and the desktop size, a connect() recording them and opening a session
 * that runs until shutdown(); `more` adds or replaces members
 * (invokeExtension, enableFileTransfer, connect).
 */
export function fakeUserInteraction(more: Record<string, unknown> = {}) {
  const builder: Record<string, unknown> = {};
  let extensions: unknown[] = [];
  let desktopSize: unknown;
  for (const m of ['withDestination', 'withProxyAddress', 'withWebSocketProtocols', 'withAuthToken', 'withUsername', 'withPassword']) {
    builder[m] = () => builder;
  }
  builder.withDesktopSize = (size: unknown) => {
    desktopSize = size;
    return builder;
  };
  builder.withExtension = (e: unknown) => {
    extensions.push(e);
    return builder;
  };
  builder.build = () => {
    const config = { extensions, desktopSize };
    extensions = [];
    return config;
  };
  return {
    configBuilder: () => builder,
    connect: async (config: FakeConnection) => {
      fakeIronRdp.connections.push(config);
      return { initialDesktopSize: { width: 1280, height: 800 }, run: runningSession };
    },
    setVisibility: () => undefined,
    setScale: () => undefined,
    resize: (...args: unknown[]) => void fakeIronRdp.resizes.push(args),
    ctrlAltDel: () => undefined,
    shutdown: () => fakeIronRdp.endSession?.(),
    invokeExtension: () => undefined,
    ...more,
  };
}

/** A session's run(): it ends when the console shuts it down. */
export const runningSession = () =>
  new Promise<{ reason(): string }>(resolve => {
    fakeIronRdp.endSession = () => resolve({ reason: () => 'user initiated disconnect' });
  });

/**
 * Defines the fake <iron-remote-desktop> of this test file: `ui` makes its
 * UserInteraction, `setUp` adds to the element first (a canvas).
 */
export function defineFakeIronRdp(ui: (el: HTMLElement & { module?: any }) => object = () => fakeUserInteraction(), setUp?: (el: HTMLElement) => void) {
  if (customElements.get('iron-remote-desktop')) return;
  customElements.define(
    'iron-remote-desktop',
    class extends HTMLElement {
      connectedCallback() {
        setUp?.(this);
        setTimeout(() => this.dispatchEvent(new CustomEvent('ready', { detail: { irgUserInteraction: ui(this) } })));
      }
    }
  );
}

/** The VM the console shows: a running Windows VM named `name`, with these annotations. */
export function windowsVmNamed(name = 'win', annotations: Record<string, string> = {}) {
  const vm = windowsVm();
  vm.metadata.name = name;
  vm.metadata.annotations = { ...vm.metadata.annotations, ...annotations };
  vmWatch.vm = vm;
  vmWatch.vmi = windowsVmi();
  vmWatch.vmi.metadata.name = name;
}

/** Signs in as alice and waits for the `n`th connection to be up (Disconnect enabled). */
export async function signIn(n = 1) {
  fireEvent.change(screen.getByLabelText('User name'), { target: { value: 'alice' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(fakeIronRdp.connections.length).toBe(n));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Disconnect' })).toHaveProperty('disabled', false));
}
