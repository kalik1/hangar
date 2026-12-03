import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IronRdp, IronRdpUnavailableError } from '../ironrdp';
import { loadRdpConsole, SignInForm } from './RdpConsole';
import { userNameKey } from './signIn';

// The console's VM watch needs a cluster: these tests draw the parts that do not.
vi.mock('../useConsoleSession', () => ({ resolveCluster: (c?: string) => c ?? 'main', useConsoleSession: vi.fn() }));

const KEY = userNameKey('main', 'demo', 'win11');

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;

describe('the remote desktop sign-in', () => {
  it('signs in with the user name and password, remembers the user name for this VM, and never stores the password', () => {
    const onSignIn = vi.fn();
    render(<SignInForm vm="win11" userKey={KEY} onSignIn={onSignIn} />);
    expect(screen.getByRole('form', { name: 'Sign in to win11' })).toBeTruthy();
    fireEvent.change(field('User name'), { target: { value: ' CORP\\alice ' } });
    fireEvent.change(field('Password'), { target: { value: 'Pa55-word!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(onSignIn).toHaveBeenCalledWith({ username: 'CORP\\alice', password: 'Pa55-word!' });
    expect(localStorage.getItem(KEY)).toBe('CORP\\alice');
    const stored = [localStorage, sessionStorage].flatMap(s =>
      Array.from({ length: s.length }, (_, i) => `${s.key(i)}=${s.getItem(s.key(i) ?? '')}`)
    );
    expect(stored.join('\n')).not.toContain('Pa55-word!');
    expect(field('Password').value).toBe('');
  });

  it('fills in the user name remembered for this VM and gives the password field the keyboard', () => {
    localStorage.setItem(KEY, 'alice');
    localStorage.setItem(userNameKey('main', 'demo', 'other'), 'bob');
    render(<SignInForm vm="win11" userKey={KEY} takeFocus onSignIn={() => undefined} />);
    expect(field('User name').value).toBe('alice');
    expect(document.activeElement).toBe(field('Password'));
  });

  it('needs a user name', () => {
    const onSignIn = vi.fn();
    render(<SignInForm vm="win11" userKey={KEY} takeFocus onSignIn={onSignIn} />);
    expect(document.activeElement).toBe(field('User name'));
    const connect = screen.getByRole('button', { name: 'Connect' }) as HTMLButtonElement;
    expect(connect.disabled).toBe(true);
    fireEvent.submit(screen.getByRole('form', { name: 'Sign in to win11' }));
    expect(onSignIn).not.toHaveBeenCalled();
  });

  it('waits while the VM closes the last session, keeping what was typed', () => {
    const onSignIn = vi.fn();
    const { rerender } = render(<SignInForm vm="win11" userKey={KEY} wait onSignIn={onSignIn} />);
    fireEvent.change(field('User name'), { target: { value: 'alice' } });
    fireEvent.change(field('Password'), { target: { value: 'Pa55-word!' } });
    const connect = screen.getByRole('button', { name: 'Connect' }) as HTMLButtonElement;
    expect(connect.disabled).toBe(true);
    expect(screen.getByText('The VM is still closing the last session. Connect in a moment.')).toBeTruthy();
    fireEvent.submit(screen.getByRole('form', { name: 'Sign in to win11' }));
    expect(onSignIn).not.toHaveBeenCalled();
    expect(field('Password').value).toBe('Pa55-word!');

    rerender(<SignInForm vm="win11" userKey={KEY} onSignIn={onSignIn} />);
    expect(screen.queryByText('The VM is still closing the last session. Connect in a moment.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(onSignIn).toHaveBeenCalledWith({ username: 'alice', password: 'Pa55-word!' });
  });
});

describe('loading IronRDP for the console', () => {
  it('at its usual log level, or in more detail while Diagnostics is on in this browser', async () => {
    const load = vi.fn<(level?: string) => Promise<IronRdp>>(async () => ({ backend: { init: async () => undefined, Backend: {} } }));
    await loadRdpConsole(load);
    expect(load).toHaveBeenLastCalledWith(undefined);
    localStorage.setItem('hangar.console.rdp-diagnostics', 'on');
    await loadRdpConsole(load);
    expect(load).toHaveBeenLastCalledWith('INFO');
  });
});

describe('a Headlamp that cannot run IronRDP', () => {
  it('says the remote desktop is unavailable here', async () => {
    const C = await loadRdpConsole(() =>
      Promise.reject(new IronRdpUnavailableError('IronRDP did not load from http://127.0.0.1:4466/plugins/x.js'))
    );
    await act(async () => {
      render(<C namespace="demo" name="win11" />);
    });
    const unit = screen.getByRole('region', { name: 'Remote desktop of win11' });
    expect(unit.textContent).toContain('Remote desktop is unavailable here');
    expect(unit.textContent).toContain('Use the graphical console, or open Hangar in a web browser.');
  });
});
