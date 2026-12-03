import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GuestSetup, SetupState } from '../../model/guestsetup';
import { TurnOnRemoteDesktop } from './GuestSetup';

const guest = vi.hoisted(() => ({ read: vi.fn(), change: vi.fn() }));
vi.mock('../../api/guestsetup', () => ({ readGuestSetup: guest.read, changeGuestSetup: guest.change }));

const off: GuestSetup = {
  actions: [
    { name: 'remote-desktop', state: 'off', settings: [{ name: 'connections', value: 'refused', apply: 'allowed' }] },
    { name: 'frame-rate', state: 'off', settings: [{ name: 'frame-interval', value: 'default', apply: '15' }] },
  ],
};
const on: GuestSetup = { actions: [{ name: 'remote-desktop', state: 'on', settings: [{ name: 'connections', value: 'allowed', undo: 'refused' }] }, off.actions[1]] };
const ok = (setup: GuestSetup, more: Partial<SetupState> = {}) => ({ kind: 'ok', setup, canApply: true, canUndo: true, ...more });

const show = (instance: string | null = 'uid-1', onClose = vi.fn()) => {
  render(<TurnOnRemoteDesktop namespace="vms" name="win-01" instance={instance} onClose={onClose} />);
  return onClose;
};
const button = (name: string) => screen.queryByRole('button', { name }) as HTMLButtonElement | null;

beforeEach(() => {
  guest.read.mockReset().mockResolvedValue(ok(off));
  guest.change.mockReset().mockResolvedValue(on);
});

describe('turning on Remote Desktop from the console', () => {
  it('shows what changes in Windows, and changes it only when confirmed', async () => {
    const onClose = show();
    expect(await screen.findByText('Remote Desktop connections: refused → allowed')).toBeTruthy();
    expect(guest.change).not.toHaveBeenCalled();
    fireEvent.click(button('Turn on Remote Desktop')!);
    expect(await screen.findByText(/Remote Desktop is on\./)).toBeTruthy();
    expect(guest.change.mock.calls).toEqual([['vms', 'win-01', 'remote-desktop', false]]);
    expect(button('Turn on Remote Desktop')).toBeNull();
    fireEvent.click(button('Close')!);
    expect(onClose).toHaveBeenCalled();
  });

  it('cancelled, changes nothing', async () => {
    const onClose = show();
    await screen.findByText(/refused → allowed/);
    fireEvent.click(button('Cancel')!);
    expect(onClose).toHaveBeenCalled();
    expect(guest.change).not.toHaveBeenCalled();
  });

  it('says why it failed, and can try again', async () => {
    guest.change.mockRejectedValueOnce(new Error('Windows answered: the service cannot be started'));
    show();
    await screen.findByText(/refused → allowed/);
    fireEvent.click(button('Turn on Remote Desktop')!);
    expect((await screen.findByRole('alert')).textContent).toContain('the service cannot be started');
    fireEvent.click(button('Turn on Remote Desktop')!);
    expect(await screen.findByText(/Remote Desktop is on\./)).toBeTruthy();
  });

  it('says why it cannot, instead of failing', async () => {
    show(null);
    expect(await screen.findByText(/The VM is not running/)).toBeTruthy();
    expect(guest.read).not.toHaveBeenCalled();
    expect(button('Turn on Remote Desktop')).toBeNull();
  });

  it('a role without it', async () => {
    guest.read.mockResolvedValue({ kind: 'forbidden' });
    show();
    expect(await screen.findByText(/Your role does not allow this on this VM/)).toBeTruthy();
    expect(button('Turn on Remote Desktop')).toBeNull();
  });

  it('a role that only reads sees the changes, not the button', async () => {
    guest.read.mockResolvedValue(ok(off, { canApply: false } as Partial<SetupState>));
    show();
    expect(await screen.findByText(/Your role does not allow this on this VM/)).toBeTruthy();
    expect(button('Turn on Remote Desktop')).toBeNull();
  });

  it('Windows Home', async () => {
    guest.read.mockResolvedValue(ok({ actions: [{ ...off.actions[0], state: 'unavailable', reason: 'edition' }] }));
    show();
    expect(await screen.findByText(/Windows Home has no Remote Desktop server/)).toBeTruthy();
    expect(button('Turn on Remote Desktop')).toBeNull();
  });

  it('on already: something else keeps it from answering', async () => {
    guest.read.mockResolvedValue(ok(on));
    show();
    expect(await screen.findByText(/Remote Desktop is on in Windows already/)).toBeTruthy();
    await waitFor(() => expect(button('Turn on Remote Desktop')).toBeNull());
  });
});
