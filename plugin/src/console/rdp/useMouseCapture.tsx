/*
 * Mouse capture for the remote desktop: Pointer Lock on IronRDP's picture,
 * so the pointer cannot leave it and every movement goes to the VM. The
 * browser hides its own pointer and freezes its position, so the console
 * moves the VM's pointer itself from the mouse's movement (absolute
 * positions, kept in step with the VM's own pointer moves: pointer.ts) and
 * draws the VM's pointer shape where it is. While the VM hides its pointer
 * (a 3D application's camera), a guest that announced relative mouse gets
 * the movement and the buttons as relative events instead (relativeMouse.ts).
 * Right Ctrl + Right Alt releases the mouse (releaseKeys.ts); the keys never
 * reach the VM.
 *
 * Capture and fullscreen are independent: the captureFullscreen setting
 * makes Capture mouse go fullscreen too, and releasing then leaves the
 * fullscreen it entered. In fullscreen, a capture the browser ended (the
 * window lost the focus) comes back with a click on the desktop.
 */

import Box from '@mui/material/Box';
import React from 'react';
import { useTokens } from '../../ui/useTokens';
import type { Fullscreen } from '../useFullscreen';
import { isConsoleMove, RemoteDesktop } from './client';
import { EmulatedPointer, Point, pointerImageBlank, pointerOfCss } from './pointer';
import {
  RELATIVE_UNSUPPORTED,
  RelativeMouse,
  RelativeMouseSupport,
  relativeMouseSupport,
} from './relativeMouse';
import { KeyChange, keyStrokes, releaseKeys } from './releaseKeys';

/** How long a key of the release combination waits for its partner before the VM gets it. */
export const HOLD_MS = 300;
/** How long a hint stays; a longer one longer. */
const HINT_MS = 3500;
const LONG_HINT_MS = 6000;

export const CAPTURED_HINT = 'Mouse captured. Right Ctrl + Right Alt releases it.';
export const RECAPTURE_HINT = 'Click the remote desktop to capture the mouse again.';
export const REFUSED_HINT = 'Click the remote desktop to capture the mouse.';

/** The arrow drawn for the VM's default pointer. */
const ARROW = {
  url:
    'data:image/svg+xml,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="20"><path d="M1 1v16l4-4 3 6 2.2-1-3-6H13z" fill="#fff" stroke="#000"/></svg>'
    ),
  x: 1,
  y: 1,
};

/** A pointer image and its hot spot. */
interface Drawn {
  url: string;
  x: number;
  y: number;
}

export interface MouseCapture {
  /** The mouse is captured. */
  captured: boolean;
  /** Captures it (the toolbar's button: a click). */
  capture(): void;
  /** A short line over the screen, null when none. */
  hint: string | null;
  /** The VM hides its pointer (a game's camera, GLFW's blank cursor). */
  pointerHidden: boolean;
  /** The VM moved its pointer (IronRDP patch pointer-position, through sessionConfig). */
  onPointerPosition(x: number, y: number): void;
  /** The image the VM's pointer is drawn with while captured (CapturedPointer). */
  cursorRef: React.RefObject<HTMLImageElement>;
  /** The session's relative mouse (relativeMouse.ts); null without a session. */
  relativeMouse: RelativeMouseSupport | null;
}

export function useMouseCapture(o: {
  desktop: () => RemoteDesktop | null;
  /** The console's screen: where the pointer is drawn and a click captures again. */
  screenRef: React.RefObject<HTMLElement>;
  connected: boolean;
  fullscreen: Fullscreen;
  /** Capturing goes fullscreen too. */
  captureFullscreen: boolean;
  /** The relativeMouse setting the session opened with. */
  relativeMouse: boolean;
}): MouseCapture {
  const live = React.useRef(o);
  live.current = o;
  const [captured, setCaptured] = React.useState(false);
  const [hint, setHint] = React.useState<string | null>(null);
  const [pointerHidden, setPointerHidden] = React.useState(false);
  const [relative, setRelative] = React.useState<RelativeMouseSupport | null>(null);
  const cursorRef = React.useRef<HTMLImageElement>(null);

  const s = React.useRef({
    captured: false,
    /** Where the real pointer last was, in the page. */
    lastClient: null as Point | null,
    /** This capture made the console fullscreen. */
    enteredFullscreen: false,
    /** A click on the desktop captures again. */
    armed: false,
    /** The user released the mouse (the keys). */
    byUser: false,
    /** The click that captured again: its button's release stays here too. */
    swallowUp: false,
    hold: undefined as number | undefined,
    hintTimer: undefined as number | undefined,
    /** The VM's pointer as drawn; null when it is hidden. */
    shape: ARROW as Drawn | null,
    /** The session's relative mouse, as the guest's input flags said when last read. */
    relative: 'off' as RelativeMouseSupport,
  });
  const emulated = React.useRef(
    new EmulatedPointer(() => live.current.desktop()?.geometry() ?? null)
  );
  const keys = React.useRef(releaseKeys());
  const rel = React.useRef(new RelativeMouse());

  const showHint = React.useCallback((text: string | null, ms = HINT_MS) => {
    window.clearTimeout(s.current.hintTimer);
    setHint(text);
    if (text) s.current.hintTimer = window.setTimeout(() => setHint(null), ms);
  }, []);

  /** Reads the guest's input flags again: a reactivation (a new desktop size) brings new ones. */
  const readRelative = React.useCallback(() => {
    const flags = live.current.desktop()?.serverInputFlags() ?? null;
    s.current.relative = relativeMouseSupport(live.current.relativeMouse, flags);
    setRelative(s.current.relative);
  }, []);

  /** The VM's pointer, where it is, while captured. */
  const draw = React.useCallback(() => {
    const img = cursorRef.current;
    if (!img) return;
    const p = emulated.current.position;
    const shape = s.current.shape;
    const g = live.current.desktop()?.geometry();
    const screen = live.current.screenRef.current?.getBoundingClientRect();
    if (!s.current.captured || !p || !shape || !g || !screen) {
      img.style.display = 'none';
      return;
    }
    const left = g.shown.left - screen.left + (p.x * g.shown.width) / g.desktop.width - shape.x;
    const top = g.shown.top - screen.top + (p.y * g.shown.height) / g.desktop.height - shape.y;
    if (img.getAttribute('src') !== shape.url) img.setAttribute('src', shape.url);
    img.style.transform = `translate(${left}px, ${top}px)`;
    img.style.display = 'block';
  }, []);

  const lock = React.useCallback(() => {
    const d = live.current.desktop();
    if (!d) return;
    d.focus();
    // Raw movement for relative events (a game's camera); the system's pointer movement otherwise.
    d.lockPointer(s.current.relative === 'on' ? { unadjustedMovement: true } : undefined).catch(
      () => {
        s.current.armed = true;
        showHint(REFUSED_HINT);
      }
    );
  }, [showHint]);

  const capture = React.useCallback(async () => {
    const l = live.current;
    const d = l.desktop();
    if (!l.connected || !d || d.pointerLocked()) return;
    if (l.captureFullscreen && !l.fullscreen.on)
      s.current.enteredFullscreen = await l.fullscreen.enter();
    lock();
  }, [lock]);

  const onPointerPosition = React.useCallback(
    (x: number, y: number) => {
      emulated.current.vmMoved(x, y);
      draw();
    },
    [draw]
  );

  // The VM's pointer shape, from the CSS cursor IronRDP sets.
  React.useEffect(() => {
    const d = o.connected ? live.current.desktop() : null;
    if (!d) return;
    const blank = new Map<string, boolean>();
    let current = '';
    const apply = (css: string) => {
      current = css;
      const shape = pointerOfCss(css);
      if (shape.kind === 'hidden') s.current.shape = null;
      else if (shape.kind === 'arrow') s.current.shape = ARROW;
      else {
        const known = blank.get(shape.url);
        s.current.shape = known ? null : shape;
        if (known === undefined) {
          pointerImageBlank(shape.url).then(b => {
            blank.set(shape.url, b);
            if (current === css) apply(css);
          });
        }
      }
      setPointerHidden(s.current.shape === null);
      draw();
    };
    const stop = d.watchPointer(apply);
    return () => {
      stop();
      s.current.shape = ARROW;
      setPointerHidden(false);
    };
  }, [o.connected, draw]);

  // The capture's events, while connected.
  React.useEffect(() => {
    if (!o.connected) return;
    const st = s.current;
    readRelative();
    /**
     * The movement and the buttons go as relative events now: the guest takes
     * them and hides its pointer (a 3D application's camera). With the pointer
     * shown, absolute positions keep the drawn pointer where the VM has it.
     */
    const relativeNow = () => st.captured && st.relative === 'on' && st.shape === null;
    const send = (changes: KeyChange[]) => {
      if (changes.length) live.current.desktop()?.clipboard?.keys(keyStrokes(changes));
    };
    /** A button that goes as a relative event (relativeMouse.ts) is sent, and kept from IronRDP. */
    const buttonRelative = (e: MouseEvent, pressed: boolean) => {
      if (!rel.current.button(e.button, pressed, relativeNow())) return;
      e.stopPropagation();
      e.preventDefault();
      live.current.desktop()?.relativeButton(e.button, pressed);
    };
    /** The capture ended: the buttons still down through relative events go up. */
    const releaseRelative = () => {
      for (const b of rel.current.held()) live.current.desktop()?.relativeButton(b, false);
      rel.current.reset();
    };
    const sendHeld = () => {
      window.clearTimeout(st.hold);
      send(keys.current.flush());
    };

    const onLockChange = () => {
      const d = live.current.desktop();
      const locked = !!d?.pointerLocked();
      if (locked === st.captured) return;
      st.captured = locked;
      setCaptured(locked);
      // After the release keys, their own release is still to come: kept from the VM.
      if (!st.byUser) keys.current.reset();
      window.clearTimeout(st.hold);
      if (locked) {
        st.armed = !!document.fullscreenElement;
        readRelative();
        rel.current.reset();
        const start = emulated.current.start(st.lastClient);
        if (start) d!.moveMouse(start.x, start.y);
        if (st.relative === 'unsupported')
          showHint(`${CAPTURED_HINT} ${RELATIVE_UNSUPPORTED}`, LONG_HINT_MS);
        else showHint(CAPTURED_HINT);
      } else {
        releaseRelative();
        emulated.current.stop();
        if (st.byUser || !document.fullscreenElement) st.armed = false;
        if (st.byUser && st.enteredFullscreen) live.current.fullscreen.exit();
        if (st.byUser) st.enteredFullscreen = false;
        st.byUser = false;
        showHint(st.armed ? RECAPTURE_HINT : null);
      }
      draw();
    };
    const onLockError = () => {
      st.armed = true;
      showHint(REFUSED_HINT);
    };
    const onMove = (e: MouseEvent) => {
      if (isConsoleMove(e)) return;
      if (!st.captured) {
        st.lastClient = { x: e.clientX, y: e.clientY };
        return;
      }
      // IronRDP would send the position the browser froze.
      e.stopPropagation();
      const d = live.current.desktop();
      // Kept up to date in both modes: where the pointer is when the VM shows it again.
      const p = emulated.current.move(e.movementX, e.movementY);
      if (relativeNow()) {
        const r = rel.current.move(e.movementX, e.movementY);
        if (!r || d?.moveMouseBy(r.dx, r.dy)) return;
        // The session dropped it: the guest's flags changed (a reactivation). Positions from now on.
        readRelative();
      }
      if (p) d?.moveMouse(p.x, p.y);
      draw();
    };
    const onDown = (e: MouseEvent) => {
      if (st.captured) {
        sendHeld();
        buttonRelative(e, true);
        return;
      }
      if (
        st.armed &&
        e.button === 0 &&
        live.current.screenRef.current?.contains(e.target as Node)
      ) {
        e.stopPropagation();
        e.preventDefault();
        st.swallowUp = true;
        lock();
      }
    };
    const onUp = (e: MouseEvent) => {
      if (!st.swallowUp) {
        buttonRelative(e, false);
        return;
      }
      st.swallowUp = false;
      e.stopPropagation();
      e.preventDefault();
    };
    const onWheel = () => {
      if (st.captured) sendHeld();
    };
    const onKey = (e: KeyboardEvent) => {
      if (!st.captured && !keys.current.swallowing()) return;
      const d = keys.current.key({
        type: e.type === 'keyup' ? 'keyup' : 'keydown',
        code: e.code,
        repeat: e.repeat,
      });
      send(d.send);
      if (d.stop) {
        e.stopPropagation();
        e.preventDefault();
      }
      window.clearTimeout(st.hold);
      if (keys.current.holding()) st.hold = window.setTimeout(sendHeld, HOLD_MS);
      if (d.release) {
        st.byUser = true;
        document.exitPointerLock();
      }
    };
    const onBlur = () => {
      window.clearTimeout(st.hold);
      keys.current.reset();
    };

    document.addEventListener('pointerlockchange', onLockChange);
    document.addEventListener('pointerlockerror', onLockError);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('mouseup', onUp, true);
    window.addEventListener('wheel', onWheel, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKey, true);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('pointerlockchange', onLockChange);
      document.removeEventListener('pointerlockerror', onLockError);
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('mouseup', onUp, true);
      window.removeEventListener('wheel', onWheel, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onKey, true);
      window.removeEventListener('blur', onBlur);
      window.clearTimeout(st.hold);
      // The session ended: what the capture did goes away with it.
      rel.current.reset();
      st.relative = 'off';
      setRelative(null);
      if (st.captured && document.pointerLockElement) document.exitPointerLock();
      if (st.enteredFullscreen) live.current.fullscreen.exit();
      st.captured = false;
      st.armed = false;
      st.byUser = false;
      st.swallowUp = false;
      st.enteredFullscreen = false;
      emulated.current.stop();
      keys.current.reset();
      setCaptured(false);
      showHint(null);
      draw();
    };
  }, [o.connected, draw, lock, showHint, readRelative]);

  // Leaving fullscreen ends what it armed.
  React.useEffect(() => {
    if (o.fullscreen.on) return;
    s.current.armed = false;
    s.current.enteredFullscreen = false;
    setHint(h => (h === RECAPTURE_HINT ? null : h));
  }, [o.fullscreen.on]);

  React.useEffect(() => () => window.clearTimeout(s.current.hintTimer), []);

  return {
    captured,
    capture: () => void capture(),
    hint,
    pointerHidden,
    onPointerPosition,
    cursorRef,
    relativeMouse: relative,
  };
}

/** The VM's pointer while the mouse is captured, in the console's screen. */
export function CapturedPointer({ capture }: { capture: MouseCapture }) {
  return (
    <img
      ref={capture.cursorRef}
      alt=""
      aria-hidden
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        zIndex: 3,
        display: 'none',
        pointerEvents: 'none',
        imageRendering: 'pixelated',
      }}
    />
  );
}

/** The capture's hint, at the top of the screen. */
export function CaptureHint({ text }: { text: string | null }) {
  const t = useTokens();
  return (
    <Box
      role="status"
      sx={{
        position: 'absolute',
        top: 12,
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 4,
        maxWidth: 'calc(100% - 24px)',
        px: 1.5,
        py: 0.75,
        borderRadius: `${t.radius.small}px`,
        background: 'rgba(12,14,13,0.86)',
        color: t.chassisText,
        fontSize: 13,
        lineHeight: 1.45,
        pointerEvents: 'none',
        opacity: text ? 1 : 0,
        transition: 'opacity 400ms',
      }}
    >
      {text}
    </Box>
  );
}
