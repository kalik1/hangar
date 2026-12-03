import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ConsoleUnavailable } from './ConsoleUnavailable';

describe('ConsoleUnavailable', () => {
  it('says why the VM does not offer this console, and switches to the kind it points to', () => {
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
    expect(onAction).toHaveBeenCalledWith('serial');
  });

  it('has no button when there is nothing to switch to', () => {
    render(<ConsoleUnavailable reason={{ state: 'unavailable', icon: 'mdi:lan-disconnect', title: 'Not available', detail: 'Why.' }} onAction={() => undefined} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
