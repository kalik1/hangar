import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, Route } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { consoleKind, KindConsoleProps } from '../../console';
import { linuxVm } from '../../model/guestinfo.fixture';
import { Obj } from '../../model/types';
import { PowerState } from '../../model/vm';
import { ConsoleTab } from './ConsoleTab';

const state = vi.hoisted(() => ({ access: {} as Record<string, boolean>, path: '' }));

// The real kinds, switch and notice; the consoles themselves and the cluster stay out.
vi.mock('../../console', async () => ({
  ...(await import('../../console/kinds')),
  ConsoleKindToggle: (await import('../../console/ConsoleKindToggle')).ConsoleKindToggle,
  ConsoleUnavailable: (await import('../../console/ConsoleUnavailable')).ConsoleUnavailable,
  KindConsole: (p: KindConsoleProps) => <p>{`${typeof p.kind === 'string' ? p.kind : p.kind.id} console of ${p.name}`}</p>,
  useConsoleAccess: () => state.access,
  useConsolePopupOpen: () => false,
  closePopup: vi.fn(),
  consolePopupKey: () => 'main/demo/web-01',
  resolveCluster: () => 'main',
}));
vi.mock('../../api/actions', () => ({ powerOn: vi.fn(), resume: vi.fn() }));
vi.mock('../../shell/nav', () => ({ hrefFor: (...parts: string[]) => `/${parts.join('/')}` }));
vi.mock('./hooks', () => ({ useOpenConsole: () => vi.fn() }));

const ON: PowerState = { kind: 'on', label: 'Powered on', tone: 'on', printable: 'Running' };

function show(kind: string, vm: Obj = linuxVm()) {
  return render(
    <MemoryRouter initialEntries={['/start']}>
      <ConsoleTab vm={vm} p={ON} kind={consoleKind(kind)} />
      <Route path="*" render={({ location }) => ((state.path = location.pathname), null)} />
    </MemoryRouter>
  );
}

const headless = (): Obj => {
  const vm = linuxVm();
  vm.spec.template.spec.domain.devices.autoattachGraphicsDevice = false;
  return vm;
};

beforeEach(() => {
  state.access = {};
  state.path = '';
});

describe('Console tab', () => {
  it('shows the kind of its path, and switches kind through the path', () => {
    show('serial');
    expect(screen.getByText(`serial console of ${linuxVm().metadata.name}`)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Serial' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Graphical' }));
    expect(state.path).toBe(`/vm/${linuxVm().metadata.namespace}/${linuxVm().metadata.name}/console`);
  });

  it('disables in the switch the kinds the role does not allow', () => {
    state.access = { vnc: true, serial: false };
    show('vnc');
    expect((screen.getByRole('button', { name: 'Serial' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Graphical' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('explains a headless VM on the graphical console and offers the serial one', () => {
    const vm = headless();
    show('vnc', vm);
    expect(screen.getByText(`${vm.metadata.name} runs headless`)).toBeTruthy();
    expect(screen.queryByText(/console of/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open the serial console' }));
    expect(state.path).toBe(`/vm/${vm.metadata.namespace}/${vm.metadata.name}/serial`);
  });
});
