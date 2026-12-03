import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RDP_OPTION_KEYS, RDP_OPTIONS, RdpConsoleSettings, reconnectNeeded } from '../../model/rdpOptions';
import { RdpSettingsMenu } from './RdpSettingsMenu';
import { settingsKey } from './settings';
import { useRdpSettings } from './useRdpSettings';

const KEY = settingsKey('main', 'demo', 'win11');

afterEach(() => localStorage.clear());

/** The console's part: its settings for the VM, the session's, the menu open. */
function Harness({
  vmDefaults,
  connectedWith = null,
  onReconnect = () => undefined,
  diagnostics = false,
  onDiagnostics = () => undefined,
}: {
  vmDefaults?: string;
  connectedWith?: RdpConsoleSettings | null;
  onReconnect?: () => void;
  diagnostics?: boolean;
  onDiagnostics?: (on: boolean) => void;
}) {
  const settings = useRdpSettings(KEY, vmDefaults);
  const [anchor, setAnchor] = React.useState<HTMLElement | null>(null);
  return (
    <>
      <button ref={el => el && !anchor && setAnchor(el)}>Settings</button>
      <RdpSettingsMenu
        anchorEl={anchor}
        onClose={() => undefined}
        settings={settings}
        pending={reconnectNeeded(connectedWith, settings.values)}
        onReconnect={onReconnect}
        diagnostics={diagnostics}
        onDiagnostics={onDiagnostics}
      />
    </>
  );
}

const option = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
const stored = () => JSON.parse(localStorage.getItem(KEY) ?? 'null');

describe("the remote desktop's settings menu", () => {
  it("shows the effective values: the VM's defaults, else the built-in ones", () => {
    render(<Harness vmDefaults='{"h264": false}' />);
    expect(screen.getByRole('dialog', { name: 'Remote desktop settings' })).toBeTruthy();
    expect(option('H.264 video').checked).toBe(false);
    expect(screen.getByText("This VM's default")).toBeTruthy();
    // Options the console does not do yet are not listed.
    for (const k of RDP_OPTION_KEYS.filter(o => !RDP_OPTIONS[o].offered)) {
      expect(screen.queryByRole('checkbox', { name: RDP_OPTIONS[k].label })).toBeNull();
    }
  });

  it('keeps a change for this VM in this browser, and says it is the user’s', () => {
    render(<Harness />);
    fireEvent.click(option('H.264 video'));
    expect(option('H.264 video').checked).toBe(false);
    expect(stored()).toEqual({ h264: false });
    expect(screen.getByText("Your choice; this VM's default is on")).toBeTruthy();
  });

  it("keeps a choice equal to the VM's default when the VM's default changes later", () => {
    const { rerender } = render(<Harness vmDefaults='{"h264": false}' />);
    // Off, as the VM says, then on and off again: the user's own choice now.
    fireEvent.click(option('H.264 video'));
    fireEvent.click(option('H.264 video'));
    expect(stored()).toEqual({ h264: false });
    rerender(<Harness vmDefaults='{"h264": true}' />);
    expect(option('H.264 video').checked).toBe(false);
    expect(screen.getByText("Your choice; this VM's default is on")).toBeTruthy();
  });

  it('starts from what this browser kept', () => {
    localStorage.setItem(KEY, '{"h264": false}');
    render(<Harness />);
    expect(option('H.264 video').checked).toBe(false);
  });

  it("goes back to the VM's defaults", () => {
    localStorage.setItem(KEY, '{"h264": true}');
    render(<Harness vmDefaults='{"h264": false}' />);
    expect(option('H.264 video').checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: "Reset to the VM's defaults" }));
    expect(option('H.264 video').checked).toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect((screen.getByRole('button', { name: "Reset to the VM's defaults" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('follows a change made in another window of this browser', () => {
    render(<Harness />);
    act(() => {
      localStorage.setItem(KEY, '{"h264": false}');
      window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: '{"h264": false}' }));
    });
    expect(option('H.264 video').checked).toBe(false);
  });

  it('during a session, marks a change that applies at the next connection and offers to reconnect now', () => {
    const onReconnect = vi.fn();
    const connectedWith = { autoResolution: true, h264: true, relativeMouse: true, audio: true, fileTransfer: true, printer: true, sharedFolder: false, captureFullscreen: true };
    render(<Harness connectedWith={connectedWith} onReconnect={onReconnect} />);
    expect(screen.queryByRole('button', { name: 'Reconnect now' })).toBeNull();
    fireEvent.click(option('H.264 video'));
    expect(screen.getByText('Applies at the next connection')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect now' }));
    expect(onReconnect).toHaveBeenCalledTimes(1);
    // Undone: the session has it already.
    fireEvent.click(option('H.264 video'));
    expect(screen.queryByRole('button', { name: 'Reconnect now' })).toBeNull();
  });

  it('has the Diagnostics switch, off by default', () => {
    const onDiagnostics = vi.fn();
    render(<Harness onDiagnostics={onDiagnostics} />);
    expect(option('Diagnostics').checked).toBe(false);
    fireEvent.click(option('Diagnostics'));
    expect(onDiagnostics).toHaveBeenCalledWith(true);
  });
});
