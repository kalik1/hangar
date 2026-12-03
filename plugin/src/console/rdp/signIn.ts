/*
 * What the remote desktop's sign-in keeps. The user name is remembered per
 * VM in this browser, next to the console's other per-VM choices; the
 * password is never stored anywhere. (The size a connection asks for:
 * autoResolution.ts.)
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

export const coolDownKey = (cluster: string, namespace: string, name: string) =>
  `hangar.console.rdp-cool-until/${cluster}/${namespace}/${name}`;

/** A cool-down is never longer than this from now, whatever the storage says. */
const MAX_COOL_DOWN_MS = 60000;

/**
 * When the cool-down after the last session of this VM in this browser
 * ends (ms), if it has not yet: a page reloaded, or another tab, waits for
 * the guest to close that session too.
 */
export function readCoolUntil(key: string, now: number, s: KeyValue | null = storage()): number | undefined {
  try {
    const until = Number(s?.getItem(key) ?? NaN);
    if (Number.isFinite(until) && until > now && until <= now + MAX_COOL_DOWN_MS) return until;
    s?.removeItem(key);
  } catch {
    /* storage unavailable: no cool-down across pages */
  }
  return undefined;
}

export function writeCoolUntil(key: string, until: number, s: KeyValue | null = storage()) {
  try {
    s?.setItem(key, String(until));
  } catch {
    /* storage unavailable */
  }
}

/** A desktop's size in pixels. */
export interface DesktopSize {
  width: number;
  height: number;
}
