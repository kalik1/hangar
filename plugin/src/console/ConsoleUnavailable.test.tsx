import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ConsoleUnavailable } from './ConsoleUnavailable';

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

  it('has no button when there is nothing to switch to', () => {
    render(<ConsoleUnavailable reason={{ state: 'unavailable', icon: 'mdi:lan-disconnect', title: 'Not available', detail: 'Why.' }} onAction={() => undefined} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
