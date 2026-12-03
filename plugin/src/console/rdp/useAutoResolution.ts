/*
 * The console's side of automatic resolution (autoResolution.ts): it
 * watches the console's area (ResizeObserver: the window, the popup,
 * fullscreen, a panel opening) and the screen's scale (devicePixelRatio:
 * browser zoom, another monitor), keeps the picture fitted to the console,
 * and has the open session's desktop follow while the setting is on.
 */

import React from 'react';
import { connectionDesktop, DesktopFollower, DesktopTarget, desktopTargetFor } from './autoResolution';
import type { RemoteDesktop } from './client';
import type { DesktopSize } from './signIn';

/** The size of the console's screen in CSS pixels; null while hidden. */
function screenOf(el: HTMLElement | null): DesktopSize | null {
  const r = el?.getBoundingClientRect();
  return r && r.width > 0 && r.height > 0 ? { width: r.width, height: r.height } : null;
}

const ratio = () => (typeof window !== 'undefined' ? window.devicePixelRatio : 1);

/** Calls back when devicePixelRatio changes; returns the stop. */
function watchRatio(changed: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => undefined;
  let query: MediaQueryList | null = null;
  const onChange = () => {
    listen();
    changed();
  };
  // A query for the current ratio stops matching when it changes: ask again for the new one.
  const listen = () => {
    query?.removeEventListener?.('change', onChange);
    query = window.matchMedia(`(resolution: ${ratio()}dppx)`);
    query.addEventListener?.('change', onChange);
  };
  listen();
  return () => query?.removeEventListener?.('change', onChange);
}

export interface AutoResolution {
  /** The desktop a connection opens with now. */
  connectionDesktop(): DesktopTarget;
  /**
   * The session on this desktop opened, asking for `asked`: from now on it
   * follows the console while the setting is on. Returns the stop (the
   * session ended).
   */
  follow(desktop: RemoteDesktop, asked: DesktopTarget): () => void;
}

export function useAutoResolution(screenRef: React.RefObject<HTMLElement>, on: boolean): AutoResolution {
  const current = React.useRef<{ follower: DesktopFollower; desktop: RemoteDesktop } | null>(null);
  const onRef = React.useRef(on);
  onRef.current = on;

  React.useEffect(() => {
    const el = screenRef.current;
    if (!el) return;
    const changed = () => {
      current.current?.desktop.fit();
      current.current?.follower.changed();
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(changed) : null;
    observer?.observe(el);
    const stopRatio = watchRatio(changed);
    return () => {
      observer?.disconnect();
      stopRatio();
    };
  }, [screenRef]);

  React.useEffect(() => {
    current.current?.follower.setEnabled(on);
  }, [on]);

  return React.useMemo(
    () => ({
      connectionDesktop: () => connectionDesktop(screenOf(screenRef.current), ratio()),
      follow(desktop, asked) {
        const follower = new DesktopFollower({
          wanted: () => desktopTargetFor(screenOf(screenRef.current), ratio()),
          send: target => desktop.resize(target),
        });
        follower.setEnabled(onRef.current);
        follower.opened(asked);
        const entry = { follower, desktop };
        current.current = entry;
        return () => {
          follower.dispose();
          if (current.current === entry) current.current = null;
        };
      },
    }),
    [screenRef]
  );
}
