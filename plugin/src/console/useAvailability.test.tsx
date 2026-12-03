import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Obj } from '../model/types';
import { CHECK_EVERY_MS, ConsoleKind, KindAvailability } from './kinds';
import { useConsoleAvailability, useServedKinds, useShownAvailability } from './useAvailability';

const vm = (port = '3389'): Obj => ({ metadata: { name: 'vm-1', namespace: 'vms', uid: 'u1', annotations: { port } } });

/** A test kind whose check answers what `answers` holds for its key (a port annotation). */
function testKind(run: (vm: Obj) => Promise<unknown>): ConsoleKind {
  return {
    id: 'probe-test',
    label: 'Test',
    icon: 'mdi:test-tube',
    tab: 'test',
    openLabel: 'Open test',
    access: { group: '', resource: 'pods', subresource: '' },
    session: { canPreserve: false },
    closedDetail: '',
    windowSize: [100, 100],
    windowTitle: v => v,
    activityTitle: v => v,
    load: () => Promise.reject(new Error('not drawn')),
    availability: (_vm, ctx) =>
      ctx.check === undefined ? { state: 'checking', icon: 'mdi:lan-pending', title: 'Checking' } : { state: 'available', note: String(ctx.check) },
    check: { key: v => (v.metadata.annotations?.port === 'none' ? null : `${v.metadata.uid}/${v.metadata.annotations?.port}`), run },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('a kind with a check', () => {
  it('is being checked, then has the answer, asked again every CHECK_EVERY_MS', async () => {
    let n = 0;
    const run = vi.fn(async () => `answer ${++n}`);
    const kind = testKind(run);
    const { result } = renderHook(() => useConsoleAvailability(vm(), null, [kind]));
    expect(result.current['probe-test']).toEqual({ state: 'checking', icon: 'mdi:lan-pending', title: 'Checking' });
    await act(async () => undefined);
    expect(result.current['probe-test']).toEqual({ state: 'available', note: 'answer 1' });
    await act(async () => {
      vi.advanceTimersByTime(CHECK_EVERY_MS);
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.current['probe-test']).toEqual({ state: 'available', note: 'answer 2' });
  });

  it('is checked again at once when what the answer depends on changes, and an old answer is not shown for it', async () => {
    const run = vi.fn(async (v: Obj) => `port ${v.metadata.annotations?.port}`);
    const kind = testKind(run);
    const { result, rerender } = renderHook(({ v }) => useConsoleAvailability(v, null, [kind]), { initialProps: { v: vm('3389') } });
    await act(async () => undefined);
    expect(result.current['probe-test']).toMatchObject({ note: 'port 3389' });
    rerender({ v: vm('3390') });
    expect(result.current['probe-test']).toMatchObject({ state: 'checking' });
    await act(async () => undefined);
    expect(result.current['probe-test']).toMatchObject({ note: 'port 3390' });
    // A new copy of the same VM (a watch event) does not ask again.
    rerender({ v: vm('3390') });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('is not checked when the VM needs no check', async () => {
    const run = vi.fn(async () => 'x');
    renderHook(() => useConsoleAvailability(vm('none'), null, [testKind(run)]));
    await act(async () => {
      vi.advanceTimersByTime(CHECK_EVERY_MS * 2);
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('stops asking when the console goes away', async () => {
    const run = vi.fn(async () => 'x');
    const { unmount } = renderHook(() => useConsoleAvailability(vm(), null, [testKind(run)]));
    unmount();
    await act(async () => {
      vi.advanceTimersByTime(CHECK_EVERY_MS * 3);
    });
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('a console that has been shown', () => {
  const refused: KindAvailability = { state: 'unavailable', icon: 'mdi:lan-disconnect', title: 'Nothing answers', detail: '' };

  it('stays shown when a later check fails, so a live session is never taken away', () => {
    const { result, rerender } = renderHook(({ k, a }) => useShownAvailability(k, a), {
      initialProps: { k: 'rdp/u1/i1', a: refused as KindAvailability },
    });
    expect(result.current).toBe(refused);
    rerender({ k: 'rdp/u1/i1', a: { state: 'available', note: 'Answers' } });
    rerender({ k: 'rdp/u1/i1', a: refused });
    expect(result.current).toEqual({ state: 'available' });
  });

  it('is checked again for another kind, VM or instance (a restart)', () => {
    const { result, rerender } = renderHook(({ k, a }) => useShownAvailability(k, a), {
      initialProps: { k: 'rdp/u1/i1', a: { state: 'available' } as KindAvailability },
    });
    rerender({ k: 'rdp/u1/i2', a: refused });
    expect(result.current).toBe(refused);
  });
});

describe('the kinds the cluster serves', () => {
  const kind = (id: string, served?: () => Promise<boolean | null>): ConsoleKind => ({ ...testKind(async () => ''), id, served });

  it('leaves out a kind the cluster does not serve (the remote desktop without the guest bridge)', async () => {
    const always = kind('vnc');
    const rdp = kind('rdp', async () => false);
    const { result } = renderHook(() => useServedKinds([always, rdp]));
    // Kept until the cluster answers: a cluster with the bridge never loses it for a moment.
    expect(result.current.map(k => k.id)).toEqual(['vnc', 'rdp']);
    await act(async () => undefined);
    expect(result.current.map(k => k.id)).toEqual(['vnc']);
  });

  it('keeps a kind the cluster serves, and one it cannot tell about (the bridge does not answer, the call fails)', async () => {
    const kinds = [kind('a', async () => true), kind('b', async () => null), kind('c', () => Promise.reject(new Error('boom')))];
    const { result } = renderHook(() => useServedKinds(kinds));
    await act(async () => undefined);
    expect(result.current.map(k => k.id)).toEqual(['a', 'b', 'c']);
  });
});
