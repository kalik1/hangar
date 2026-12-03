/*
 * The keys that release a captured mouse: Right Ctrl + Right Alt, by
 * physical key (KeyboardEvent.code), in either order. They never reach
 * the VM. On Windows, AltGr arrives as Left Ctrl + Right Alt: it does not
 * release, and types as usual.
 */

import type { KeyStroke } from './clipboard';

/** A key event, as far as the release combination looks at it. */
export interface KeyPress {
  type: 'keydown' | 'keyup';
  /** The physical key (KeyboardEvent.code). */
  code: string;
  repeat?: boolean;
}

/** A key going down or up in the VM, by physical key. */
export interface KeyChange {
  code: string;
  down: boolean;
}

/** What to do with one key event while the mouse is captured. */
export interface KeyDecision {
  /** Keep the event from the VM. */
  stop: boolean;
  /** Key changes the VM gets first, in order: a key held back until now. */
  send: KeyChange[];
  /** The user pressed the release combination. */
  release: boolean;
}

const COMBINATION = ['ControlRight', 'AltRight'];

/** IronRDP's scan codes of the combination's keys (extended: 0xE0xx). */
const SCANCODES: Record<string, number> = { ControlRight: 0xe01d, AltRight: 0xe038 };

/** Key changes of the combination's keys, for the session's keyboard (ClipboardChannel.keys). */
export function keyStrokes(changes: KeyChange[]): KeyStroke[] {
  return changes.map(c => ({ scancode: SCANCODES[c.code], down: c.down }));
}

/**
 * The release combination's filter for the key events of a captured
 * mouse. A key of the combination is held back when it goes down, until
 * its partner follows (a release: neither reaches the VM) or anything else
 * happens (then the VM gets it first, so Right Ctrl + C and AltGr type as
 * usual). A partner the VM already got (the wait ran out) is released for
 * it: the combination always works.
 */
export interface ReleaseKeys {
  key(e: KeyPress): KeyDecision;
  /** Something else goes to the VM (a click, the wheel) or the wait ran out: the key held back goes first. */
  flush(): KeyChange[];
  /** A key of the combination waits for its partner. */
  holding(): boolean;
  /** Keys of a release are still down: their events stay away from the VM (also once the mouse is free). */
  swallowing(): boolean;
  /** The console lost the keyboard (the VM's keys were released): start again. */
  reset(): void;
}

export function releaseKeys(): ReleaseKeys {
  /** A key of the combination, down but not sent yet: its partner may follow. */
  let held: string | null = null;
  /** Keys of the combination the VM has down. */
  const sent = new Set<string>();
  /** Keys of a release: their repeats and their release stay away from the VM too. */
  const swallowed = new Set<string>();
  const pass = (send: KeyChange[] = []): KeyDecision => ({ stop: false, send, release: false });
  const stop = (send: KeyChange[] = [], release = false): KeyDecision => ({
    stop: true,
    send,
    release,
  });
  const flush = (): KeyChange[] => {
    if (held === null) return [];
    const send = [{ code: held, down: true }];
    sent.add(held);
    held = null;
    return send;
  };

  return {
    key(e) {
      if (swallowed.has(e.code)) {
        if (e.type === 'keyup') swallowed.delete(e.code);
        return stop();
      }
      if (!COMBINATION.includes(e.code)) return pass(flush());
      if (e.type === 'keyup') {
        const send = held === e.code ? flush() : [];
        sent.delete(e.code);
        return pass(send);
      }
      if (held === e.code) return stop();
      if (sent.has(e.code)) return pass();
      const partner = COMBINATION.find(c => c !== e.code)!;
      if (held === partner || sent.has(partner)) {
        const send = sent.delete(partner) ? [{ code: partner, down: false }] : [];
        held = null;
        swallowed.add(partner);
        swallowed.add(e.code);
        return stop(send, true);
      }
      held = e.code;
      return stop();
    },
    flush,
    holding: () => held !== null,
    swallowing: () => swallowed.size > 0,
    reset() {
      held = null;
      sent.clear();
      swallowed.clear();
    },
  };
}
