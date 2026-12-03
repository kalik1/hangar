/*
 * Fullscreen for a console unit: the element fills the display and, with
 * the Keyboard Lock API (Chromium), Esc, the Windows key and system
 * shortcuts go to the page (so to the VM); holding Esc leaves fullscreen.
 */

import React from 'react';

type KeyboardLock = { lock?: (keys?: string[]) => Promise<void>; unlock?: () => void };
const keyboardApi = () => (navigator as unknown as { keyboard?: KeyboardLock }).keyboard;

export interface Fullscreen {
  /** The element is fullscreen. */
  on: boolean;
  /** Makes it fullscreen (a click or key press must have just happened); false when the browser refuses. */
  enter(): Promise<boolean>;
  exit(): void;
  toggle(): void;
}

export function useFullscreen(ref: React.RefObject<HTMLElement>): Fullscreen {
  const [on, setOn] = React.useState(false);
  const locked = React.useRef(false);

  React.useEffect(() => {
    const unlock = () => {
      if (locked.current) keyboardApi()?.unlock?.();
      locked.current = false;
    };
    const onChange = () => {
      const now = !!ref.current && document.fullscreenElement === ref.current;
      setOn(now);
      const kb = keyboardApi();
      if (now && kb?.lock) {
        locked.current = true;
        kb.lock().catch(() => {
          locked.current = false;
        });
      } else if (!now) unlock();
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      unlock();
    };
  }, [ref]);

  const enter = React.useCallback(async () => {
    const el = ref.current;
    if (!el?.requestFullscreen) return false;
    if (document.fullscreenElement === el) return true;
    try {
      await el.requestFullscreen({ navigationUI: 'hide' });
      return true;
    } catch {
      return false;
    }
  }, [ref]);

  const exit = React.useCallback(() => {
    if (ref.current && document.fullscreenElement === ref.current)
      document.exitFullscreen().catch(() => undefined);
  }, [ref]);

  return { on, enter, exit, toggle: () => (on ? exit() : void enter()) };
}
