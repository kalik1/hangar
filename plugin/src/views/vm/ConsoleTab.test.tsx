import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, Route } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { consoleKind, KindConsoleProps } from '../../console';
import { linuxVm } from '../../model/guestinfo.fixture';
import { Obj } from '../../model/types';
import { PowerState } from '../../model/vm';
import { ConsoleTab } from './ConsoleTab';

const state = vi.hoisted(() => ({ access: {} as Record<string, boolean>, path: '', hash: '', rdpCheck: undefined as unknown, rdpServed: true }));

// The real kinds, switch and notice; the consoles themselves, the cluster
// and the guest bridge stay out: the remote desktop's check answers
// state.rdpCheck.
vi.mock('../../console', async () => {
  const kinds = await import('../../console/kinds');
  return {
    ...kinds,
    ConsoleKindToggle: (await import('../../console/ConsoleKindToggle')).ConsoleKindToggle,
    ConsoleUnavailable: (await import('../../console/ConsoleUnavailable')).ConsoleUnavailable,
    useShownAvailability: (await import('../../console/useAvailability')).useShownAvailability,
    useConsoleAvailability: (vm: Obj, vmi: Obj | null) =>
      Object.fromEntries(kinds.CONSOLE_KINDS.map(k => [k.id, kinds.kindAvailability(k, vm, { vmi, check: k.id === 'rdp' ? state.rdpCheck : undefined })])),
    KindConsole: (p: KindConsoleProps) => <p>{`${typeof p.kind === 'string' ? p.kind : p.kind.id} console of ${p.name}`}</p>,
    useConsoleAccess: () => state.access,
    // The cluster serves the remote desktop unless state.rdpServed says not (no guest bridge).
    useServedKinds: () => kinds.CONSOLE_KINDS.filter(k => k.id !== 'rdp' || state.rdpServed),
    useConsolePopupOpen: () => false,
    closePopup: vi.fn(),
    consolePopupKey: () => 'main/demo/web-01',
    resolveCluster: () => 'main',
  };
});
vi.mock('../../api/actions', () => ({ powerOn: vi.fn(), resume: vi.fn() }));
vi.mock('../../shell/nav', () => ({ hrefFor: (...parts: string[]) => `/${parts.join('/')}` }));
vi.mock('./hooks', () => ({ useOpenConsole: () => vi.fn() }));

const ON: PowerState = { kind: 'on', label: 'Powered on', tone: 'on', printable: 'Running' };

function show(kind: string, vm: Obj = linuxVm()) {
  return render(
    <MemoryRouter initialEntries={['/start']}>
      <ConsoleTab vm={vm} p={ON} kind={consoleKind(kind)} />
      <Route path="*" render={({ location }) => ((state.path = location.pathname), (state.hash = location.hash), null)} />
    </MemoryRouter>
  );
}

const headless = (): Obj => {
  const vm = linuxVm();
  vm.spec.template.spec.domain.devices.autoattachGraphicsDevice = false;
  return vm;
};

const windowsVm = (annotations: Record<string, string> = {}): Obj => {
  const vm = linuxVm();
  vm.metadata.name = 'win-01';
  vm.metadata.annotations = { 'hangar.magesgate.com/os': 'windows', ...annotations };
  return vm;
};

const answer = (reason: string, more: Record<string, unknown> = {}) => ({
  kind: 'answer',
  probe: { available: reason === 'ok', reason, address: '10.0.0.5', port: 3389, protocols: [], nla: false, checkedAt: '', ...more },
});

beforeEach(() => {
  state.access = {};
  state.path = '';
  state.hash = '';
  state.rdpCheck = undefined;
  state.rdpServed = true;
});

describe('Console tab', () => {
  it('without the guest bridge the remote desktop disappears: not in the switch, and its path shows the graphical console', () => {
    state.rdpServed = false;
    show('rdp', windowsVm());
    expect(screen.queryByRole('button', { name: /Remote desktop/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Graphical' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('vnc console of win-01')).toBeTruthy();
    expect(screen.queryByText(/guest bridge/)).toBeNull();
  });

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

  it('says the remote desktop is off for a VM whose settings switch it off, and links to them', () => {
    show('rdp', windowsVm({ 'hangar.magesgate.com/rdp': 'off' }));
    expect(screen.getByText('Remote desktop is off for win-01')).toBeTruthy();
    expect(screen.queryByText(/console of/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open the RDP settings' }));
    expect(state.path).toBe(`/vm/${linuxVm().metadata.namespace}/win-01/configure`);
    expect(state.hash).toBe('#rdp');
  });

  it('checks whether the VM answers before it shows the remote desktop, and says why not', () => {
    const { rerender } = show('rdp', windowsVm());
    expect(screen.getByRole('status').textContent).toContain('Checking whether win-01 answers remote desktop');
    state.rdpCheck = answer('refused');
    rerender(
      <MemoryRouter>
        <ConsoleTab vm={windowsVm()} p={ON} kind={consoleKind('rdp')} />
      </MemoryRouter>
    );
    expect(screen.getByText('Nothing answers on port 3389 of win-01')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open the RDP settings' })).toBeTruthy();
  });

  it('shows the remote desktop of a VM that answers, and lights it up in the switch', () => {
    state.rdpCheck = answer('ok', { nla: true });
    show('rdp', windowsVm());
    expect(screen.getByText('rdp console of win-01')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Answers at 10.0.0.5:3389, with Network Level Authentication' })).toBeTruthy();
  });

  it('keeps a remote desktop it has shown when a later check fails', () => {
    state.rdpCheck = answer('ok');
    const { rerender } = show('rdp', windowsVm());
    state.rdpCheck = answer('timeout');
    rerender(
      <MemoryRouter>
        <ConsoleTab vm={windowsVm()} p={ON} kind={consoleKind('rdp')} />
      </MemoryRouter>
    );
    expect(screen.getByText('rdp console of win-01')).toBeTruthy();
  });

  it('tells a viewer, who may not connect, whether the VM answers remote desktop', () => {
    state.access = { rdp: false };
    state.rdpCheck = answer('refused');
    show('vnc', windowsVm());
    expect((screen.getByRole('button', { name: /Remote desktop/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('img', { name: 'Nothing answers on port 3389 of win-01' })).toBeTruthy();
  });
});
