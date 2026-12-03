import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { linuxVm, linuxVmi } from '../../model/guestinfo.fixture';
import { GuestSetup, SetupState } from '../../model/guestsetup';
import { RDP_OPTION_KEYS, RDP_OPTIONS } from '../../model/rdpOptions';
import { Obj } from '../../model/types';
import { RdpPanel } from './RdpPanel';

const state = vi.hoisted(() => ({ canPatch: true, patches: [] as unknown[] }));

vi.mock('../../api/permissions', () => ({
  NOT_ALLOWED: 'Your role does not allow this',
  useCan: (a: { verb: string; resource: string }) => (a.verb === 'patch' && a.resource === 'virtualmachines' ? state.canPatch : true),
}));
vi.mock('../../api/actions', () => ({
  patchVm: vi.fn(async (_vm: Obj, _title: string, patch: unknown) => {
    state.patches.push(patch);
  }),
}));
const guest = vi.hoisted(() => ({ read: vi.fn(), change: vi.fn() }));
vi.mock('../../api/guestsetup', () => ({ readGuestSetup: guest.read, changeGuestSetup: guest.change }));
vi.mock('../../shell/settings', () => ({ useK8s: () => false }));
// configParts' other helpers save disks through the cluster.
vi.mock('../../api/protection', () => ({ labelDisks: vi.fn() }));
vi.mock('../../ui/dialogs', () => ({ openDialog: vi.fn(), confirm: vi.fn() }));

function vmWith(annotations: Record<string, string>): Obj {
  const vm = linuxVm() as Obj;
  vm.metadata.annotations = { ...vm.metadata.annotations, ...annotations };
  return vm;
}

const show = (vm: Obj, vmi: Obj | null = linuxVmi() as Obj) =>
  render(
    <MemoryRouter>
      <RdpPanel vm={vm} vmi={vmi} />
    </MemoryRouter>
  );

const modeButton = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const port = () => screen.getByRole('textbox', { name: 'RDP port' }) as HTMLInputElement;

beforeEach(() => {
  state.canPatch = true;
  state.patches = [];
  guest.read.mockReset().mockResolvedValue({ kind: 'absent' });
  guest.change.mockReset();
});

describe('Configure → Remote desktop (RDP)', () => {
  it('shows the mode and what it means for this guest: automatic is off for Linux', () => {
    show(vmWith({}));
    expect(modeButton('Automatic').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/Off: Hangar turns it on by itself for Windows guests only/)).toBeTruthy();
    expect(port().value).toBe('');
    expect(port().placeholder).toBe('3389');
  });

  it('automatic is on for a Windows guest', () => {
    show(vmWith({ 'hangar.magesgate.com/os': 'windows' }), null);
    expect(screen.getByText(/On: the guest runs Windows/)).toBeTruthy();
  });

  it('tips for a smoother desktop, for Windows guests: the keyboard reaches them too', async () => {
    show(vmWith({ 'hangar.magesgate.com/os': 'windows' }), null);
    const tips = screen.getByRole('button', { name: 'Tips for a smoother desktop' });
    act(() => tips.focus());
    const text = (await screen.findByRole('tooltip')).textContent;
    expect(text).toContain("the graphics card's driver");
    expect(text).toContain('60 frames per second, below');
  });

  it('no Windows tips for other guests', () => {
    show(vmWith({ 'hangar.magesgate.com/rdp': 'on' }));
    expect(screen.queryByRole('button', { name: 'Tips for a smoother desktop' })).toBeNull();
  });

  it('switches it on at another port, and saves the annotations', async () => {
    show(vmWith({}));
    fireEvent.click(modeButton('On'));
    fireEvent.change(port(), { target: { value: '3390' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await Promise.resolve();
    expect(state.patches).toEqual([{ metadata: { annotations: { 'hangar.magesgate.com/rdp': 'on', 'hangar.magesgate.com/rdp-port': '3390' } } }]);
  });

  it('back to the defaults removes the annotations', async () => {
    show(vmWith({ 'hangar.magesgate.com/rdp': 'off', 'hangar.magesgate.com/rdp-port': '3390' }));
    expect(modeButton('Off').getAttribute('aria-pressed')).toBe('true');
    expect(port().value).toBe('3390');
    fireEvent.click(modeButton('Automatic'));
    fireEvent.change(port(), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await Promise.resolve();
    expect(state.patches).toEqual([{ metadata: { annotations: { 'hangar.magesgate.com/rdp': null, 'hangar.magesgate.com/rdp-port': null } } }]);
  });

  it('refuses a port out of range', () => {
    show(vmWith({}));
    fireEvent.change(port(), { target: { value: '70000' } });
    expect(screen.getByText('A port from 1 to 65535')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('says when a value written by hand is not valid, and what Hangar uses, in plain words', () => {
    const { container } = show(vmWith({ 'hangar.magesgate.com/rdp': 'maybe', 'hangar.magesgate.com/rdp-port': 'rdp' }));
    expect(screen.getByText(/“maybe” is not Automatic, On or Off: Hangar uses Automatic/)).toBeTruthy();
    expect(screen.getByText(/“rdp” is not a port: Hangar uses 3389/)).toBeTruthy();
    // Kubernetes details only behind the Kubernetes switch (off here).
    expect(container.textContent).not.toMatch(/annotation/i);
  });

  it('is read-only for a user who cannot change the VM', () => {
    state.canPatch = false;
    show(vmWith({ 'hangar.magesgate.com/rdp': 'on', 'hangar.magesgate.com/rdp-port': '3390' }));
    expect(modeButton('On').getAttribute('aria-pressed')).toBe('true');
    expect(modeButton('Off').disabled).toBe(true);
    expect(port().value).toBe('3390');
    expect(port().disabled).toBe(true);
    expect(screen.getByText(/Your role does not allow changing them/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
});

const setup: GuestSetup = {
  actions: [
    { name: 'remote-desktop', state: 'on', settings: [{ name: 'connections', value: 'allowed', undo: 'refused' }] },
    { name: 'frame-rate', state: 'off', settings: [{ name: 'frame-interval', value: 'default', apply: '15' }] },
  ],
};
const answered: SetupState = { kind: 'ok', canApply: true, canUndo: true, setup };

describe('Configure → Remote desktop (RDP): what Hangar sets up in Windows', () => {
  const windows = () => vmWith({ 'hangar.magesgate.com/os': 'windows' });
  const win = (): Obj => {
    const vmi = linuxVmi() as Obj;
    vmi.status = { ...vmi.status, phase: 'Running', nodeName: 'node-a', guestOSInfo: { id: 'mswindows' } };
    return vmi;
  };
  const row = (name: string) => screen.getByRole('group', { name });

  it('shows each action with its state, applies one after saying what changes, and shows the result', async () => {
    guest.read.mockResolvedValue(answered);
    guest.change.mockResolvedValue({
      actions: [
        setup.actions[0],
        { name: 'frame-rate', state: 'on', restartNeeded: true, settings: [{ name: 'frame-interval', value: '15', undo: 'default' }] },
      ],
    });
    show(windows(), win());
    await screen.findByRole('group', { name: 'Remote Desktop in Windows' });
    expect(row('Remote Desktop in Windows').textContent).toContain('On');
    expect(row('60 frames per second').textContent).toContain('Off');

    fireEvent.click(screen.getByRole('button', { name: 'Set 60 frames per second' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('DWMFRAMEINTERVAL: not set (30 frames per second) → 15 (60 frames per second)');
    expect(dialog.textContent).toContain('It applies after Windows restarts. Hangar does not restart it.');
    expect(guest.change).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Set 60 frames per second' }));
    await within(dialog).findByRole('status');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(row('60 frames per second').textContent).toContain('Set. It applies after Windows restarts.');
    expect(guest.change.mock.calls).toEqual([[windows().metadata.namespace, windows().metadata.name, 'frame-rate', false]]);
  });

  it('undoes what Hangar set, after saying what it puts back', async () => {
    guest.read.mockResolvedValue(answered);
    guest.change.mockResolvedValue(setup);
    show(windows(), win());
    fireEvent.click(await screen.findByRole('button', { name: 'Undo: turn off Remote Desktop' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Remote Desktop connections: allowed → refused');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Undo' }));
    await within(dialog).findByRole('status');
    expect(guest.change.mock.calls[0].slice(2)).toEqual(['remote-desktop', true]);
  });

  it('says why when the VM is off, and asks the guest nothing', () => {
    show(windows(), null);
    expect(screen.getByText(/The VM is not running/)).toBeTruthy();
    expect(guest.read).not.toHaveBeenCalled();
  });

  it('says why without the role, and why a read failed, with a way to try again', async () => {
    guest.read.mockResolvedValue({ kind: 'forbidden' });
    const { unmount } = show(windows(), win());
    expect(await screen.findByText(/Your role does not allow this on this VM/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    unmount();
    guest.read.mockResolvedValueOnce({ kind: 'failed', message: 'The guest agent is not connected.' }).mockResolvedValue(answered);
    show(windows(), win());
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('group', { name: '60 frames per second' })).toBeTruthy();
  });

  it('is for Windows guests', () => {
    show(vmWith({ 'hangar.magesgate.com/rdp': 'on' }));
    expect(screen.queryByText('In Windows')).toBeNull();
    expect(guest.read).not.toHaveBeenCalled();
  });
});

const option = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
const DEFAULTS = 'hangar.magesgate.com/rdp-defaults';

describe("Configure → Remote desktop (RDP): the console's defaults", () => {
  it('shows the options the console has, at the built-in defaults when the VM sets none', () => {
    show(vmWith({}));
    expect(option('H.264 video').checked).toBe(true);
    // Options the console does not do yet are not offered.
    for (const k of RDP_OPTION_KEYS.filter(o => !RDP_OPTIONS[o].offered)) {
      expect(screen.queryByRole('checkbox', { name: RDP_OPTIONS[k].label })).toBeNull();
    }
  });

  it("shows the VM's defaults and saves a change as the rdp-defaults annotation, the rest untouched", async () => {
    show(vmWith({ [DEFAULTS]: '{"audio": false}' }));
    fireEvent.click(option('H.264 video'));
    expect(option('H.264 video').checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await Promise.resolve();
    expect(state.patches).toEqual([
      { metadata: { annotations: { 'hangar.magesgate.com/rdp': null, 'hangar.magesgate.com/rdp-port': null, [DEFAULTS]: '{"h264":false,"audio":false}' } } },
    ]);
  });

  it('back to the built-in defaults removes the annotation', async () => {
    show(vmWith({ [DEFAULTS]: '{"h264": false}' }));
    expect(option('H.264 video').checked).toBe(false);
    fireEvent.click(option('H.264 video'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await Promise.resolve();
    expect(state.patches).toEqual([{ metadata: { annotations: { 'hangar.magesgate.com/rdp': null, 'hangar.magesgate.com/rdp-port': null, [DEFAULTS]: null } } }]);
  });

  it('keeps the keys this Hangar does not know (a later version’s options)', async () => {
    show(vmWith({ [DEFAULTS]: '{"h264": false, "later": 1}' }));
    fireEvent.click(option('H.264 video'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await Promise.resolve();
    expect(state.patches).toEqual([{ metadata: { annotations: { 'hangar.magesgate.com/rdp': null, 'hangar.magesgate.com/rdp-port': null, [DEFAULTS]: '{"later":1}' } } }]);
  });

  it('a change of mode or port leaves the annotation as it is', async () => {
    show(vmWith({ [DEFAULTS]: 'written by hand' }));
    fireEvent.click(modeButton('On'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await Promise.resolve();
    expect(state.patches).toEqual([{ metadata: { annotations: { 'hangar.magesgate.com/rdp': 'on', 'hangar.magesgate.com/rdp-port': null } } }]);
  });

  it('says when the defaults written by hand cannot be read, and what Hangar uses, in plain words', () => {
    const { container } = show(vmWith({ [DEFAULTS]: '{h264: false}' }));
    expect(screen.getByText(/“\{h264: false\}” cannot be read: the console uses the built-in defaults/)).toBeTruthy();
    expect(option('H.264 video').checked).toBe(true);
    expect(container.textContent).not.toMatch(/annotation|JSON/);
  });

  it('says which options of the defaults are ignored, by their names', () => {
    const { container } = show(vmWith({ [DEFAULTS]: '{"h264": "no"}' }));
    expect(screen.getByText(/H\.264 video is not on or off: ignored/)).toBeTruthy();
    expect(container.textContent).not.toMatch(/annotation/);
  });

  it('is read-only for a user who cannot change the VM', () => {
    state.canPatch = false;
    show(vmWith({ [DEFAULTS]: '{"h264": false}' }));
    expect(option('H.264 video').checked).toBe(false);
    expect(option('H.264 video').disabled).toBe(true);
  });
});
