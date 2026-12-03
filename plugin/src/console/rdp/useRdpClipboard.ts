/*
 * The remote desktop's clipboard in the console: the state (clipboard.ts),
 * IronRDP's side (clipboardChannel.ts) and the browser's (hostClipboard.ts).
 *
 * This computer → the VM: Ctrl+V (Ctrl+Shift+V, Shift+Insert) in the
 * console is kept from IronRDP, the browser's paste lands in a hidden field
 * in the screen (every browser, plain http too, no permission), its text,
 * formatted text and picture go to the VM's clipboard when they changed,
 * then the VM gets the shortcut. In Chromium, once the browser lets Hangar
 * see the clipboard, IronRDP's own watch gives the VM what is copied at
 * once.
 *
 * The VM → this computer: what the VM copies shows in the Clipboard panel
 * and goes on this computer's clipboard when the browser allows it
 * (Chromium on https: always; Firefox and Safari: right after a key press;
 * plain http: text only, right after Ctrl+C/X in the console).
 */

import React from 'react';
import type { TrayPicture } from '../ClipboardTray';
import {
  announced,
  CLIPBOARD_START,
  clipboardReducer,
  ClipboardState,
  ClipboardStatus,
  clipboardStatus,
  ClipContent,
  ClipEvent,
  contentWords,
  htmlText,
  isEmpty,
  pasteKeys,
  pngSize,
  shouldSend,
  watchRead,
} from './clipboard';
import type { ClipboardChannel, ClipboardHooks } from './clipboardChannel';
import { clipboardAccess, copyToHost, pastedContent, readPermission } from './hostClipboard';

/** After Ctrl+C/X in the console, what the VM copies may go to this computer's clipboard on plain http (a user gesture lasts ~5 s). */
const COPY_GESTURE_MS = 4000;
/** If the browser fires no paste event, the shortcut still reaches the VM after this long. */
const PASTE_FALLBACK_MS = 400;
/** Time for the VM to take the new clipboard (its format list) before the paste shortcut. */
const PASTE_SETTLE_MS = 200;
/** How long a note about the clipboard stays in the status readout. */
const NOTE_MS = 5000;

const MODIFIERS = ['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'];

export interface RdpClipboard {
  state: ClipboardState;
  status: ClipboardStatus;
  /** A short note for the status readout ("Copied from the VM"). */
  note: string | null;
  /** Hangar's callbacks for IronRDP's sessions (mountRemoteDesktop). */
  hooks: ClipboardHooks;
  /** The hidden field in the screen that takes the browser's paste. */
  sinkRef: React.RefObject<HTMLTextAreaElement>;
  /** A connection starts / ends. */
  session(): void;
  ended(): void;
  /** What the VM copied last, for the Clipboard panel. */
  vmText: string | null;
  vmPicture: TrayPicture | null;
  /** The panel opened: what the VM copied is seen. */
  seen(): void;
  /** The panel's Copy to this computer (within the click). */
  copyVmToHost(): Promise<boolean>;
  /** The panel's Put on the VM's clipboard. */
  sendFromTray(text: string, png?: Uint8Array): void;
  /**
   * Files from this computer are on the VM's clipboard (true) or no longer
   * (false): meanwhile nothing else goes there (fileTransfer.ts).
   */
  holdFiles(on: boolean): void;
}

/**
 * The clipboard of one remote desktop console. screen holds IronRDP's
 * element and the paste field; desktop gives the running session's
 * channel and the keyboard focus.
 */
export function useRdpClipboard({
  screenRef,
  desktop,
  vmName,
}: {
  screenRef: React.RefObject<HTMLElement>;
  desktop: () => { clipboard: ClipboardChannel | null; focus(): void } | null;
  vmName: string;
}): RdpClipboard {
  const [state, setState] = React.useState<ClipboardState>(CLIPBOARD_START);
  // Read synchronously by IronRDP's callbacks and the paste.
  const stateRef = React.useRef(state);
  const dispatch = React.useCallback((e: ClipEvent) => {
    stateRef.current = clipboardReducer(stateRef.current, e);
    setState(stateRef.current);
  }, []);
  const [read, setRead] = React.useState<ReturnType<typeof clipboardAccess>['read']>('unsupported');
  React.useEffect(() => readPermission(setRead), []);
  const access = React.useMemo(() => clipboardAccess(read), [read]);

  const [note, setNote] = React.useState<string | null>(null);
  const noteTimer = React.useRef(0);
  const flash = React.useCallback((text: string) => {
    window.clearTimeout(noteTimer.current);
    setNote(text);
    noteTimer.current = window.setTimeout(() => setNote(null), NOTE_MS);
  }, []);
  React.useEffect(() => () => window.clearTimeout(noteTimer.current), []);

  const sinkRef = React.useRef<HTMLTextAreaElement>(null);
  const copyGestureUntil = React.useRef(0);
  const desktopRef = React.useRef(desktop);
  desktopRef.current = desktop;

  // What the VM copied: on this computer's clipboard when the browser allows it.
  const toHost = React.useCallback(
    async (content: ClipContent): Promise<boolean> => {
      const ok = await copyToHost(content);
      if (ok) dispatch({ type: 'host-written', content, at: Date.now() });
      return ok;
    },
    [dispatch]
  );

  const hooks = React.useMemo<ClipboardHooks>(
    () => ({
      vmCopied(content) {
        dispatch({ type: 'vm-copied', content, at: Date.now() });
        const what = contentWords(content);
        const gesture = Date.now() < copyGestureUntil.current;
        const secure = typeof window !== 'undefined' && window.isSecureContext;
        // Without the Clipboard API only a copy command within a key press works.
        if (!(secure && document.hasFocus()) && !gesture) {
          flash(`The VM copied ${what}: open Clipboard to take it`);
          return;
        }
        toHost(content).then(ok => flash(ok ? 'Copied from the VM' : `The VM copied ${what}: open Clipboard to take it`));
      },
      opened() {
        dispatch({ type: 'channel-open' });
        return announced(stateRef.current);
      },
      hostRead(content) {
        const r = watchRead(stateRef.current, content, Date.now());
        if (r.event) dispatch(r.event);
        return r.forward;
      },
    }),
    [dispatch, flash, toHost]
  );

  // The paste: Ctrl+V (Ctrl+Shift+V, Shift+Insert) in the screen.
  React.useEffect(() => {
    const el = screenRef.current;
    if (!el) return;
    const held = new Set<string>();
    let pending: { key: 'KeyV' | 'Insert'; held: string[]; ctrl: boolean; shift: boolean; timer: number } | null = null;
    let swallowUp: string | null = null;

    const finish = async (content: ClipContent | null) => {
      const p = pending;
      if (!p) return;
      pending = null;
      window.clearTimeout(p.timer);
      const d = desktopRef.current();
      d?.focus();
      const channel = d?.clipboard;
      if (!channel) return;
      const send = shouldSend(stateRef.current, content);
      const strokes = pasteKeys({ key: p.key, held: p.held, stillHeld: [...held], ctrl: p.ctrl, shift: p.shift });
      if (send) {
        dispatch({ type: 'host-sent', content: content! });
        await channel.send(content);
        window.setTimeout(() => channel.keys(strokes), PASTE_SETTLE_MS);
      } else {
        // The VM pastes the files from this computer: what was copied here is older.
        if (stateRef.current.files && content) dispatch({ type: 'host-seen', content });
        channel.keys(strokes);
      }
    };

    const isPaste = (e: KeyboardEvent) =>
      (e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyV') ||
      (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'Insert');
    const isCopy = (e: KeyboardEvent) =>
      (e.ctrlKey && !e.altKey && (e.code === 'KeyC' || e.code === 'KeyX')) || (e.ctrlKey && e.code === 'Insert');

    const onKeyDown = (e: KeyboardEvent) => {
      if (MODIFIERS.includes(e.code)) held.add(e.code);
      if (e.target === sinkRef.current) return;
      if (isCopy(e)) {
        copyGestureUntil.current = Date.now() + COPY_GESTURE_MS;
        return;
      }
      if (!isPaste(e) || stateRef.current.channel !== 'open' || !desktopRef.current()?.clipboard) return;
      // IronRDP must not see it: it would cancel the browser's paste.
      e.stopPropagation();
      swallowUp = e.code;
      if (pending || e.repeat) return;
      pending = {
        key: e.code as 'KeyV' | 'Insert',
        held: [...held].filter(c => c.startsWith('Control') || c.startsWith('Shift')),
        ctrl: e.ctrlKey,
        shift: e.shiftKey,
        timer: window.setTimeout(() => finish(null), PASTE_FALLBACK_MS),
      };
      sinkRef.current?.focus({ preventScroll: true });
    };
    const onKeyUp = (e: KeyboardEvent) => {
      held.delete(e.code);
      if (swallowUp && e.code === swallowUp) {
        e.stopPropagation();
        swallowUp = null;
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      if (!pending) return;
      e.preventDefault();
      e.stopPropagation();
      // Read while the event lasts: its clipboardData empties afterwards.
      pastedContent(e.clipboardData).then(finish, () => finish(null));
    };
    const onBlur = () => held.clear();
    el.addEventListener('keydown', onKeyDown, true);
    el.addEventListener('keyup', onKeyUp, true);
    el.addEventListener('paste', onPaste, true);
    window.addEventListener('blur', onBlur);
    return () => {
      el.removeEventListener('keydown', onKeyDown, true);
      el.removeEventListener('keyup', onKeyUp, true);
      el.removeEventListener('paste', onPaste, true);
      window.removeEventListener('blur', onBlur);
      if (pending) window.clearTimeout(pending.timer);
      pending = null;
    };
  }, [screenRef, dispatch]);

  // The picture the VM copied, as a URL for the panel.
  const png = state.vm?.content.png;
  const pictureUrl = React.useMemo(
    () => (png?.length && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(new Blob([png as BlobPart], { type: 'image/png' })) : null),
    [png]
  );
  React.useEffect(() => () => {
    if (pictureUrl) URL.revokeObjectURL(pictureUrl);
  }, [pictureUrl]);

  const vm = state.vm?.content;
  const vmText = vm?.text ?? (vm?.html ? htmlText(vm.html) : null);
  const at = state.vm?.at ?? 0;
  const vmPicture = React.useMemo<TrayPicture | null>(() => {
    if (!pictureUrl || !png) return null;
    const size = pngSize(png);
    const stamp = new Date(at).toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-');
    return {
      url: pictureUrl,
      label: size ? `Picture, ${size.width}×${size.height}` : 'Picture',
      fileName: `${vmName}-clipboard-${stamp}.png`,
    };
  }, [pictureUrl, png, at, vmName]);

  return {
    state,
    status: clipboardStatus(state.channel, access, state.files),
    note,
    hooks,
    sinkRef,
    session: () => dispatch({ type: 'session' }),
    ended: () => dispatch({ type: 'ended' }),
    vmText,
    vmPicture,
    seen: () => dispatch({ type: 'seen' }),
    copyVmToHost: () => {
      const content = stateRef.current.vm?.content;
      return content ? toHost(content) : Promise.resolve(false);
    },
    sendFromTray: (text, picture) => {
      const content: ClipContent = { ...(text ? { text } : {}), ...(picture?.length ? { png: picture } : {}) };
      const d = desktopRef.current();
      if (isEmpty(content) || !d?.clipboard) return;
      dispatch({ type: 'host-sent', content });
      d.clipboard.send(content).then(ok => flash(ok ? 'Sent to the VM clipboard: paste it there' : 'The remote desktop is not connected'));
      d.focus();
    },
    holdFiles: on => dispatch({ type: on ? 'files-offered' : 'files-done' }),
  };
}
