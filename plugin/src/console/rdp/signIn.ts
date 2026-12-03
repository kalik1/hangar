/*
 * What the remote desktop's sign-in keeps, and the size it asks for. The
 * user name is remembered per VM in this browser, next to the console's
 * other per-VM choices; the password is never stored anywhere.
 */

type KeyValue = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function storage(): KeyValue | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export const userNameKey = (cluster: string, namespace: string, name: string) =>
  `hangar.console.rdp-user/${cluster}/${namespace}/${name}`;

/** The user name last used for this VM in this browser; '' when none. */
export function readUserName(key: string, s: KeyValue | null = storage()): string {
  try {
    return s?.getItem(key) ?? '';
  } catch {
    return '';
  }
}

/** Remembers the user name (a blank one forgets it). */
export function writeUserName(key: string, user: string, s: KeyValue | null = storage()) {
  try {
    if (user.trim()) s?.setItem(key, user);
    else s?.removeItem(key);
  } catch {
    /* storage unavailable: the name is typed again next time */
  }
}

export interface DesktopSize {
  width: number;
  height: number;
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/**
 * The desktop size a connection asks for, kept for its whole life: the
 * console's screen in CSS pixels, 640–8192 × 480–8192, with an even width
 * (RDP's monitor layout wants one); 1280 × 800 while the screen has no size.
 */
export function connectionDesktopSize(screen: DesktopSize | null): DesktopSize {
  if (!screen || screen.width <= 0 || screen.height <= 0) return { width: 1280, height: 800 };
  const width = clamp(Math.round(screen.width), 640, 8192);
  return { width: width - (width % 2), height: clamp(Math.round(screen.height), 480, 8192) };
}
