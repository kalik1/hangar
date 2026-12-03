/*
 * A console kind added in one place (a list entry) shows up everywhere
 * the list is read: the type toggle, the console window's route, size and
 * title, the window id and the Activity fallback, the VM page tab.
 */

import { act, render, screen, within } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ConsoleKindToggle } from './ConsoleKindToggle';
import { CONSOLE_KINDS, ConsoleKind, consoleKind, consoleKindOfTab,ConsoleProps } from './kinds';
import { openConsoleWindow } from './openConsoleWindow';
import { consoleWindowId } from './paths';
import { consolePopupFeatures, consolePopupTitle } from './popup';

const launched = vi.hoisted(() => [] as any[]);
vi.mock('@kinvolk/headlamp-plugin/lib', async orig => ({
  ...((await orig()) as object),
  Activity: { launch: (a: unknown) => launched.push(a), close: vi.fn() },
}));

function TestConsole(p: ConsoleProps) {
  return <div role="region" aria-label="Test console">{`${p.namespace}/${p.name} on ${p.cluster}`}</div>;
}

const TEST: ConsoleKind = {
  id: 'test',
  label: 'Test',
  icon: 'mdi:flask',
  tab: 'test-console',
  openLabel: 'Open test console',
  access: { group: 'subresources.example.com', resource: 'virtualmachineinstances', subresource: 'test' },
  session: { canPreserve: false },
  closedDetail: 'The test session ended.',
  windowSize: [800, 600],
  windowTitle: name => `${name} — Test console`,
  activityTitle: name => `${name} (test)`,
  load: async () => TestConsole,
};

// The one place.
const KINDS = [...CONSOLE_KINDS, TEST];

describe('a console kind added to the list', () => {
  it('is in the console type toggle', () => {
    render(<ConsoleKindToggle kinds={KINDS} value="test" onChange={() => undefined} />);
    const buttons = within(screen.getByRole('group', { name: 'Console type' })).getAllByRole('button');
    expect(buttons.map(b => b.textContent?.trim())).toEqual(['Graphical', 'Serial', 'Remote desktop (RDP)', 'Test']);
    expect(screen.getByRole('button', { name: 'Test' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('is a console window route, with its size and title', () => {
    expect(consoleKind('test', KINDS)).toBe(TEST);
    expect(consolePopupFeatures(TEST)).toBe('popup=yes,width=800,height=600');
    expect(consolePopupTitle('web-01', TEST)).toBe('web-01 — Test console');
  });

  it('is a VM page tab', () => {
    expect(consoleKindOfTab('test-console', KINDS)).toBe(TEST);
  });

  it('has its own window id, and its own window when pop-ups are blocked', async () => {
    expect(consoleWindowId('main', 'demo', 'web-01', TEST.id)).toBe('hangar-console/main/demo/web-01/test');
    const id = openConsoleWindow({ namespace: 'demo', name: 'web-01', cluster: 'main', kind: TEST });
    expect(id).toBe('hangar-console/main/demo/web-01/test');
    expect(launched.at(-1)).toMatchObject({ id, title: 'web-01 (test)', cluster: 'main', location: 'window' });
    await act(async () => {
      render(launched.at(-1).content);
    });
    expect(screen.getByRole('region', { name: 'Test console' }).textContent).toBe('demo/web-01 on main');
  });
});
