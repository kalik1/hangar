import { fireEvent, render, screen, within } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ConsoleKindToggle } from './ConsoleKindToggle';
import { CONSOLE_KINDS } from './kinds';

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const kindsShown = () =>
  within(screen.getByRole('group', { name: 'Console type' }))
    .getAllByRole('button')
    .map(b => b.textContent?.trim());

describe('the console type toggle', () => {
  it('offers Graphical and Serial, with the current one pressed', () => {
    render(<ConsoleKindToggle value="serial" onChange={() => undefined} />);
    expect(kindsShown()).toEqual(['Graphical', 'Serial']);
    expect(button('Serial').getAttribute('aria-pressed')).toBe('true');
    expect(button('Graphical').getAttribute('aria-pressed')).toBe('false');
  });

  it('switches to the kind clicked', () => {
    const onChange = vi.fn();
    render(<ConsoleKindToggle value="vnc" onChange={onChange} />);
    fireEvent.click(button('Serial'));
    expect(onChange).toHaveBeenCalledWith(CONSOLE_KINDS[1]);
    fireEvent.click(button('Graphical'));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('disables the kinds the role does not allow, and says why', () => {
    const onChange = vi.fn();
    render(<ConsoleKindToggle value="vnc" onChange={onChange} allowed={{ vnc: true, serial: false }} />);
    expect(button('Graphical').disabled).toBe(false);
    expect(button('Serial').disabled).toBe(true);
    expect(screen.getByLabelText('Your role does not allow this')).toBeTruthy();
    fireEvent.click(button('Serial'));
    expect(onChange).not.toHaveBeenCalled();
  });
});
