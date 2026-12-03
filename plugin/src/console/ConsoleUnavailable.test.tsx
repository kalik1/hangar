import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Obj } from '../model/types';
import { ConsoleUnavailable } from './ConsoleUnavailable';

// The dialog itself: rdp/GuestSetup.test.tsx.
vi.mock('./rdp/GuestSetup', () => ({
  TurnOnRemoteDesktop: (p: { namespace: string; name: string; instance: string | null; onClose: () => void }) => (
    <div>
      <p>{`the dialog of ${p.namespace}/${p.name}, instance ${p.instance}`}</p>
      <button onClick={p.onClose}>close it</button>
    </div>
  ),
}));

describe('ConsoleUnavailable', () => {
  it('says why the VM does not offer this console, and gives the action it points to', () => {
    const onAction = vi.fn();
    render(
      <ConsoleUnavailable
        reason={{ state: 'unavailable', icon: 'mdi:monitor-off', title: 'web-01 runs headless', detail: 'It has no graphics card.', action: { label: 'Open the serial console', kind: 'serial' } }}
        onAction={onAction}
      />
    );
    expect(screen.getByText('web-01 runs headless')).toBeTruthy();
    expect(screen.getByText('It has no graphics card.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open the serial console' }));
    expect(onAction).toHaveBeenCalledWith({ label: 'Open the serial console', kind: 'serial' });
  });

  it('links to the settings that would make it available', () => {
    const onAction = vi.fn();
    const action = { label: 'Open the RDP settings', configure: 'rdp' };
    render(
      <ConsoleUnavailable
        reason={{ state: 'unavailable', icon: 'mdi:lan-disconnect', title: 'Nothing answers on port 3389 of win-01', detail: 'Turn on Remote Desktop.', action }}
        onAction={onAction}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open the RDP settings' }));
    expect(onAction).toHaveBeenCalledWith(action);
  });

  it('says what it is checking, as a status', () => {
    render(<ConsoleUnavailable reason={{ state: 'checking', icon: 'mdi:lan-pending', title: 'Checking whether win-01 answers remote desktop' }} onAction={() => undefined} />);
    expect(screen.getByRole('status').textContent).toContain('Checking whether win-01 answers remote desktop');
  });

  it('offers to turn on Remote Desktop in Windows here, next to the settings', async () => {
    const onAction = vi.fn();
    render(
      <ConsoleUnavailable
        reason={{
          state: 'unavailable',
          icon: 'mdi:lan-disconnect',
          title: 'Nothing answers on port 3389 of win-01',
          detail: 'Remote Desktop may be off in Windows.',
          action: { label: 'Open the RDP settings', configure: 'rdp' },
          turnOnRemoteDesktop: true,
        }}
        vm={{ metadata: { namespace: 'vms', name: 'win-01' } } as Obj}
        vmi={{ metadata: { name: 'win-01', uid: 'uid-1' }, status: { phase: 'Running', nodeName: 'node-a' } } as unknown as Obj}
        onAction={onAction}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Turn on Remote Desktop' }));
    expect(await screen.findByText('the dialog of vms/win-01, instance uid-1')).toBeTruthy();
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'close it' }));
    expect(screen.queryByText(/the dialog of/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open the RDP settings' }));
    expect(onAction).toHaveBeenCalledWith({ label: 'Open the RDP settings', configure: 'rdp' });
  });

  it('has no button when there is nothing to switch to', () => {
    render(<ConsoleUnavailable reason={{ state: 'unavailable', icon: 'mdi:lan-disconnect', title: 'Not available', detail: 'Why.' }} onAction={() => undefined} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
