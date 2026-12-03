/*
 * The remote desktop console with its settings, end to end in the page: the
 * VM's defaults and the user's choices reach IronRDP's configuration when
 * the user connects. IronRDP is a fake <iron-remote-desktop> recording the
 * configuration it is given; the VM watch is a fixed running Windows VM.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { windowsVm, windowsVmi } from '../../model/guestinfo.fixture';
import { Obj } from '../../model/types';
import { powerState } from '../../model/vm';
import type { IronRdp } from '../ironrdp';
import { RdpConsole } from './RdpConsole';
import { settingsKey } from './settings';

const watch = vi.hoisted(() => ({ vm: null as Obj | null, vmi: null as Obj | null }));

// (The real module reads the cluster through Headlamp's resource classes.)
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
// Headlamp's websocket URL and IronRDP's socket: not part of these tests.
vi.mock('./socket', () => ({
  headlampSocket: async (path: string) => ({ url: `wss://headlamp.example/clusters/main${path}`, protocols: ['base64.binary.k8s.io'] }),
  watchSocket: () => ({ close: () => undefined, closed: () => undefined }),
}));

/** What the fake IronRDP was asked: one entry per connection. */
let connections: { extensions: unknown[] }[] = [];
/** Ends the running session as IronRDP would after shutdown(). */
let endSession: (() => void) | null = null;

function fakeUserInteraction() {
  const extensions: unknown[] = [];
  const builder: Record<string, unknown> = {};
  for (const m of ['withDestination', 'withProxyAddress', 'withWebSocketProtocols', 'withAuthToken', 'withUsername', 'withPassword', 'withDesktopSize']) {
    builder[m] = () => builder;
  }
  builder.withExtension = (e: unknown) => {
    extensions.push(e);
    return builder;
  };
  builder.build = () => ({ extensions });
  return {
    configBuilder: () => builder,
    connect: async (config: { extensions: unknown[] }) => {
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
    ctrlAltDel: () => undefined,
    shutdown: () => endSession?.(),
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
  backend: { init: async () => undefined, Backend: {}, gfxH264: (on: boolean) => ({ gfxH264: on }) },
};

const KEY = settingsKey('main', 'vms', 'win');

function vmWith(annotations: Record<string, string> = {}) {
  const vm = windowsVm();
  vm.metadata.annotations = { ...vm.metadata.annotations, ...annotations };
  watch.vm = vm;
}

function show() {
  return render(<RdpConsole namespace="vms" name={watch.vm!.metadata.name} cluster="main" ironrdp={ironrdp} />);
}

async function signIn() {
  fireEvent.change(screen.getByLabelText('User name'), { target: { value: 'alice' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(connections.length).toBe(1));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Disconnect' })).toHaveProperty('disabled', false));
}

const openSettings = () => fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
const option = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;

beforeEach(() => {
  // Also what the last test's console kept when it unmounted (the cool-down after a session).
  localStorage.clear();
  connections = [];
  endSession = null;
  watch.vmi = windowsVmi();
  watch.vmi.metadata.name = 'win';
  vmWith();
  watch.vm!.metadata.name = 'win';
});

afterEach(() => {
  localStorage.clear();
});

describe('H.264 through the settings, end to end', () => {
  it('on by default: the connection asks IronRDP for H.264', async () => {
    show();
    await signIn();
    expect(connections[0].extensions).toEqual([{ gfxH264: true }]);
  });

  it("off by the VM's defaults (Configure): the connection does not ask for it", async () => {
    vmWith({ 'hangar.magesgate.com/rdp-defaults': '{"h264": false}' });
    show();
    await signIn();
    expect(connections[0].extensions).toEqual([{ gfxH264: false }]);
  });

  it("the user's choice in the settings menu wins over the VM's, and is kept for this VM", async () => {
    vmWith({ 'hangar.magesgate.com/rdp-defaults': '{"h264": false}' });
    show();
    openSettings();
    fireEvent.click(option('H.264 video'));
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}')).toEqual({ h264: true });
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Remote desktop settings' }), { key: 'Escape' });
    await signIn();
    expect(connections[0].extensions).toEqual([{ gfxH264: true }]);
  });

  it('a change during a session waits for the next connection; Reconnect now ends the session and leads to the sign-in', async () => {
    show();
    await signIn();
    openSettings();
    fireEvent.click(option('H.264 video'));
    expect(screen.getByText('Applies at the next connection')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect now' }));
    });
    await waitFor(() => expect(screen.getByRole('form', { name: 'Sign in to win' })).toBeTruthy());
    expect(screen.queryByText('Session ended')).toBeNull();
    expect(connections.length).toBe(1);
  });
});
