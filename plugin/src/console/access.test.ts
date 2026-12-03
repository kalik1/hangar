import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Attrs } from '../api/permissions';
import { useConsoleAccess } from './access';
import { CONSOLE_KINDS, ConsoleKind } from './kinds';

const asked: Attrs[] = [];
const refused = new Set<string>();

vi.mock('../api/permissions', () => ({
  can: async (a: Attrs) => {
    asked.push(a);
    return !refused.has(a.subresource ?? '');
  },
}));

beforeEach(() => {
  asked.length = 0;
  refused.clear();
});

describe('useConsoleAccess', () => {
  it('asks for each kind the subresource KubeVirt checks, in the VM folder', async () => {
    const { result } = renderHook(() => useConsoleAccess('demo'));
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(asked).toEqual([
      { verb: 'get', group: 'subresources.kubevirt.io', resource: 'virtualmachineinstances', subresource: 'vnc', namespace: 'demo' },
      { verb: 'get', group: 'subresources.kubevirt.io', resource: 'virtualmachineinstances', subresource: 'console', namespace: 'demo' },
    ]);
    expect(result.current).toEqual({ vnc: true, serial: true });
  });

  it('allows every kind until the answers come, then says which the role refuses', async () => {
    refused.add('console');
    const { result } = renderHook(() => useConsoleAccess('demo'));
    expect(result.current).toEqual({ vnc: true, serial: true });
    await waitFor(() => expect(result.current).toEqual({ vnc: true, serial: false }));
  });

  it('checks the kinds it is given', async () => {
    const extra: ConsoleKind = {
      ...CONSOLE_KINDS[0],
      id: 'test',
      access: { group: 'subresources.example.com', resource: 'virtualmachineinstances', subresource: 'test' },
    };
    refused.add('test');
    const { result } = renderHook(() => useConsoleAccess('demo', [...CONSOLE_KINDS, extra]));
    await waitFor(() => expect(result.current).toEqual({ vnc: true, serial: true, test: false }));
    expect(asked[2]).toMatchObject({ group: 'subresources.example.com', subresource: 'test', namespace: 'demo' });
  });
});
