/*
 * IronRDP's web client for one remote desktop: its <iron-remote-desktop>
 * element in a host element of the console, and the sessions it opens
 * through the guest bridge (bridge/internal/rdp). The element draws the
 * desktop on a canvas, scaled to fit, and sends the keyboard (while it has
 * the focus) and the mouse (absolute positions). A captured mouse is
 * Pointer Lock on that canvas; the console then moves the VM's pointer
 * itself (useMouseCapture.tsx).
 */

import type { RdpConsoleSettings } from '../../model/rdpOptions';
import type { IronRdp, IronRdpBackend } from '../ironrdp';
import { ClipboardChannel, ClipboardHooks, IronBackendModule, withClipboard } from './clipboardChannel';
import type { PointerGeometry } from './pointer';
import type { DesktopSize } from './signIn';

/** The websocket subprotocol of the guest bridge's rdp subresource. */
export const RDP_PROTOCOL = 'rdcleanpath.hangar.magesgate.com';

/** The mouse moves the console makes itself (moveMouse), to tell them from the user's. */
const consoleMoves = new WeakSet<Event>();

/** A mouse move the console made (RemoteDesktop.moveMouse), not the user. */
export const isConsoleMove = (e: Event) => consoleMoves.has(e);

/** The proxy credential IronRDP requires; the bridge has the API server's and ignores it. */
const AUTH_TOKEN = 'kubernetes';

export interface ConnectOptions {
  /** The rdp websocket, as Headlamp opens it (socket.ts). */
  url: string;
  protocols: string[];
  /** The VM's name; the bridge dials the VM's own address whatever this says. */
  destination: string;
  username: string;
  password: string;
  desktopSize: DesktopSize;
  /**
   * The console's settings when the session opens (model/rdpOptions.ts):
   * the options negotiated at connection time are read here.
   */
  settings: RdpConsoleSettings;
  /**
   * The VM moved its pointer to (x, y), desktop pixels: a captured mouse
   * follows it (pointer.ts). Needs Hangar's IronRDP patch 0002.
   */
  onPointerPosition?: (x: number, y: number) => void;
}

/** The parts of IronRDP's ConfigBuilder the console uses. */
interface ConfigBuilder {
  withDestination(v: string): ConfigBuilder;
  withProxyAddress(v: string): ConfigBuilder;
  withWebSocketProtocols(v: readonly string[]): ConfigBuilder;
  withAuthToken(v: string): ConfigBuilder;
  withUsername(v: string): ConfigBuilder;
  withPassword(v: string): ConfigBuilder;
  withDesktopSize(v: DesktopSize): ConfigBuilder;
  withExtension(v: unknown): ConfigBuilder;
  build(): unknown;
}

type Extensions = Partial<{
  gfxH264: (enable: boolean) => unknown;
  pointerPosition: (callback: (x: number, y: number) => void) => unknown;
}>;

/**
 * The configuration of a session: through Headlamp to the guest bridge, as
 * the user (CredSSP runs in the browser with the guest), at a fixed size,
 * asking for H.264 through WebCodecs when the H.264 setting is on. IronRDP
 * offers H.264 only where the browser decodes it, and the graphics
 * pipeline's other codecs otherwise. The one place where the settings
 * negotiated at connection time reach IronRDP. Where the build has
 * Hangar's patch 0002, the console hears where the VM moves its pointer.
 */
export function sessionConfig(builder: ConfigBuilder, backend: Extensions, o: ConnectOptions): unknown {
  let b = builder
    .withProxyAddress(o.url)
    .withWebSocketProtocols(o.protocols)
    .withDestination(o.destination)
    .withAuthToken(AUTH_TOKEN)
    .withUsername(o.username)
    .withPassword(o.password)
    .withDesktopSize(o.desktopSize);
  if (typeof backend.gfxH264 === 'function') b = b.withExtension(backend.gfxH264(o.settings.h264));
  if (o.onPointerPosition && typeof backend.pointerPosition === 'function') {
    b = b.withExtension(backend.pointerPosition(o.onPointerPosition));
  }
  return b.build();
}

/** A session that is up. */
export interface OpenSession {
  desktopSize: DesktopSize;
  /** Runs it; resolves with IronRDP's reason when it ends, rejects on an error. */
  run(): Promise<string>;
}

/** One <iron-remote-desktop> element. */
export interface RemoteDesktop {
  /** Opens a session; rejects with IronRDP's error. */
  connect(o: ConnectOptions): Promise<OpenSession>;
  ctrlAltDel(): void;
  /** Ends the session: its run() resolves. */
  shutdown(): void;
  /** Gives it the keyboard. */
  focus(): void;
  /** Removes the element. */
  dispose(): void;
  /** The running session's clipboard and keyboard (clipboardChannel.ts); null when mounted without clipboard hooks. */
  clipboard: ClipboardChannel | null;
  /** The desktop's picture: its pixels and where it is in the page; null before IronRDP draws it. */
  geometry(): PointerGeometry | null;
  /**
   * Captures the mouse: Pointer Lock on the picture (a click or key press
   * must have just happened). `unadjustedMovement` asks for the mouse's
   * raw movement, without the system's acceleration, where the browser has it.
   */
  lockPointer(options?: { unadjustedMovement?: boolean }): Promise<void>;
  /** The mouse is captured by this desktop. */
  pointerLocked(): boolean;
  /** Moves the VM's pointer to (x, y), desktop pixels, as a mouse move over the picture does. */
  moveMouse(x: number, y: number): void;
  /** Calls `cb` with the CSS cursor IronRDP shows for the VM's pointer (pointer.ts), now and at each change. */
  watchPointer(cb: (css: string) => void): () => void;
}

/** IronRDP's UserInteraction, as far as the console uses it. */
interface UserInteraction {
  configBuilder(): ConfigBuilder;
  connect(config: unknown): Promise<{ initialDesktopSize: DesktopSize; run: () => Promise<{ reason(): string }> }>;
  setVisibility(visible: boolean): void;
  ctrlAltDel(): void;
  shutdown(): void;
}

/**
 * Puts an <iron-remote-desktop> in host and waits until it is ready to
 * connect. With clipboard hooks, its sessions share the clipboard through
 * Hangar (clipboardChannel.ts).
 */
export function mountRemoteDesktop(
  host: HTMLElement,
  ironrdp: IronRdp,
  { clipboard, timeoutMs = 15000 }: { clipboard?: ClipboardHooks; timeoutMs?: number } = {}
): Promise<RemoteDesktop> {
  const el = document.createElement('iron-remote-desktop') as HTMLElement & { module?: unknown };
  const wrapped = clipboard ? withClipboard(ironrdp.backend.Backend as IronBackendModule, clipboard) : null;
  el.module = wrapped ? wrapped.module : ironrdp.backend.Backend;
  el.setAttribute('scale', 'fit');
  el.setAttribute('flexcenter', 'true');
  el.setAttribute('verbose', 'false');
  el.style.display = 'block';
  el.style.width = '100%';
  el.style.height = '100%';
  return new Promise<RemoteDesktop>((resolve, reject) => {
    const timer = setTimeout(() => {
      el.remove();
      reject(new Error('the remote desktop client did not start'));
    }, timeoutMs);
    el.addEventListener(
      'ready',
      e => {
        clearTimeout(timer);
        const ui = (e as CustomEvent<{ irgUserInteraction: UserInteraction }>).detail.irgUserInteraction;
        resolve(remoteDesktop(el, ui, ironrdp.backend, wrapped?.channel ?? null));
      },
      { once: true }
    );
    host.appendChild(el);
  });
}

function remoteDesktop(
  el: HTMLElement,
  ui: UserInteraction,
  backend: IronRdpBackend,
  clipboard: ClipboardChannel | null
): RemoteDesktop {
  // The picture: the canvas in the element's (open) shadow root.
  const canvas = () => el.shadowRoot?.querySelector('canvas') ?? null;
  return {
    clipboard,
    async connect(o) {
      const info = await ui.connect(sessionConfig(ui.configBuilder(), backend as Extensions, o));
      ui.setVisibility(true);
      return {
        desktopSize: { width: info.initialDesktopSize.width, height: info.initialDesktopSize.height },
        run: async () => (await info.run()).reason(),
      };
    },
    ctrlAltDel: () => ui.ctrlAltDel(),
    shutdown: () => ui.shutdown(),
    focus: () => el.focus({ preventScroll: true }),
    dispose: () => el.remove(),
    geometry() {
      const c = canvas();
      const r = c?.getBoundingClientRect();
      if (!c || !r || !c.width || !c.height || !r.width || !r.height) return null;
      return { desktop: { width: c.width, height: c.height }, shown: { left: r.left, top: r.top, width: r.width, height: r.height } };
    },
    async lockPointer(options) {
      const c = canvas();
      if (!c) throw new Error('the remote desktop is not shown');
      // A promise in current browsers; older ones say no through pointerlockerror only.
      const lock = (o?: object) => (c.requestPointerLock as (o?: object) => Promise<void> | undefined).call(c, o);
      try {
        await lock(options);
      } catch (e) {
        if (!options?.unadjustedMovement) throw e;
        await lock();
      }
    },
    // Retargeted: the page sees the element, the shadow root the canvas.
    pointerLocked: () => !!canvas() && (document.pointerLockElement === el || el.shadowRoot?.pointerLockElement === canvas()),
    moveMouse(x, y) {
      const c = canvas();
      const r = c?.getBoundingClientRect();
      if (!c || !r || !c.width || !c.height) return;
      // IronRDP's handler maps the point back: round((clientX - left) * width / shown width).
      const move = new MouseEvent('mousemove', {
        clientX: r.left + (x * r.width) / c.width,
        clientY: r.top + (y * r.height) / c.height,
        bubbles: true,
        composed: true,
      });
      consoleMoves.add(move);
      c.dispatchEvent(move);
    },
    watchPointer(cb) {
      const c = canvas();
      if (!c) return () => undefined;
      cb(c.style.cursor);
      const observer = new MutationObserver(() => cb(c.style.cursor));
      observer.observe(c, { attributes: true, attributeFilter: ['style'] });
      return () => observer.disconnect();
    },
  };
}
