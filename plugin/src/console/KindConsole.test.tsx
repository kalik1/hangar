import { act, render, screen } from '@testing-library/react';
import React from 'react';
import { describe, expect, it } from 'vitest';
import { KindConsole } from './KindConsole';
import { CONSOLE_KINDS, ConsoleKind } from './kinds';

const kind = (load: ConsoleKind['load']): ConsoleKind => ({ ...CONSOLE_KINDS[0], id: 'test', label: 'Test', load });

describe('KindConsole', () => {
  it('draws the console of the kind, with the props it was given', async () => {
    const k = kind(async () => p => <p>{`console of ${p.name} in ${p.namespace}, ${p.minHeight}px`}</p>);
    await act(async () => {
      render(<KindConsole kind={k} namespace="demo" name="web-01" minHeight={180} />);
    });
    expect(screen.getByText('console of web-01 in demo, 180px')).toBeTruthy();
  });

  it('shows an empty console unit while the kind loads', async () => {
    let done: (c: React.ComponentType<any>) => void = () => undefined;
    const k = kind(() => new Promise(r => (done = r)));
    render(<KindConsole kind={k} namespace="demo" name="web-01" />);
    expect(screen.getByRole('region', { name: 'Test console' }).textContent).toBe('');
    await act(async () => done(() => <p>ready</p>));
    expect(screen.getByText('ready')).toBeTruthy();
  });

  it('says what it loads, for a kind that says so', async () => {
    let done: (c: React.ComponentType<any>) => void = () => undefined;
    const k = { ...kind(() => new Promise(r => (done = r))), loading: 'Loading the client' };
    render(<KindConsole kind={k} namespace="demo" name="web-01" />);
    expect(screen.getByRole('region', { name: 'Test console' }).textContent).toBe('Loading the client');
    await act(async () => done(() => <p>ready</p>));
    expect(screen.getByText('ready')).toBeTruthy();
  });

  it('says when the kind cannot be loaded, instead of breaking the page', async () => {
    const k = kind(async () => {
      throw new Error('The remote desktop client did not download');
    });
    await act(async () => {
      render(<KindConsole kind={k} namespace="demo" name="web-01" />);
    });
    const unit = screen.getByRole('region', { name: 'Test console' });
    expect(unit.textContent).toContain('This console could not be loaded');
    expect(unit.textContent).toContain('The remote desktop client did not download. Reload the page to try again.');
  });
});
