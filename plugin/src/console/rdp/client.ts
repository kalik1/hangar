/*
 * IronRDP's web client for one remote desktop: its <iron-remote-desktop>
 * element in a host element of the console, and the sessions it opens
 * through the guest bridge (bridge/internal/rdp). The element draws the
 * desktop on a canvas, scaled to fit, and sends the keyboard (while it has
 * the focus) and the mouse (absolute positions). A captured mouse is
 * Pointer Lock on that canvas; the console then moves the VM's pointer
 * itself (useMouseCapture.tsx), with absolute positions or, where the
 * guest takes them, relative events (relativeMouse.ts). With the File
 * transfer setting on, each session gets IronRDP's file transfer provider
 * (fileProvider.ts); with the Printer setting on, the VM gets the printer
 * "Hangar (browser)", whose jobs come to the console (printJobs.ts).
 */

import type { RdpConsoleSettings } from '../../model/rdpOptions';
import type { IronRdp, IronRdpBackend } from '../ironrdp';
import type { DesktopTarget } from './autoResolution';
import { ClipboardChannel, ClipboardHooks, IronBackendModule, withClipboard } from './clipboardChannel';
import type { GraphicsCodecs, VideoStats } from './diagnostics';
import type { FileTransferProvider, IronStorage } from './fileProvider';
import type { PointerGeometry } from './pointer';
import { PRINTER_DRIVER, PRINTER_NAME, PrintJobStreamCallbacks } from './printJobs';
import type { DriveReply, DriveRequest } from './sharedFolder';
import type { DesktopSize } from './signIn';

/** The websocket subprotocol of the guest bridge's rdp subresource. */
export const RDP_PROTOCOL = 'rdcleanpath.hangar.magesgate.com';

/** The mouse moves the console makes itself (moveMouse), to tell them from the user's. */
const consoleMoves = new WeakSet<Event>();

/** A mouse move the console made (RemoteDesktop.moveMouse), not the user. */
export const isConsoleMove = (e: Event) => consoleMoves.has(e);

/** The proxy credential IronRDP requires; the bridge has the API server's and ignores it. */
const AUTH_TOKEN = 'kubernetes';

/**
 * The client's name the VM sees (IronRDP's default is "ironrdp-web"): in
 * the shared folder's name ("Shared on Hangar", \\tsclient\Shared) and
 * Windows' CLIENTNAME. At most 15 characters (MS-RDPBCGR 2.2.1.3.2).
 */
export const CLIENT_NAME = 'Hangar';

/** The shared folder's RDPDR device (unique among the session's drives and printers). */
export const SHARED_FOLDER_DEVICE_ID = 100;

/** The printer's RDPDR device (IronRDP's default for its one printer). */
export const PRINTER_DEVICE_ID = 2;

/** The shared folder's drive for a session (useSharedFolder.ts). */
export interface DriveHooks {
  /** Its name in the VM ("<name> on <the client's name>", CLIENT_NAME). */
  name: string;
  /** Each file request of the VM; the replies go back with RemoteDesktop.driveReply. */
  request(req: DriveRequest): void;
}

export interface ConnectOptions {
  /** The rdp websocket, as Headlamp opens it (socket.ts). */
  url: string;
  protocols: string[];
  /** The VM's name; the bridge dials the VM's own address whatever this says. */
  destination: string;
  username: string;
  password: string;
  /** The desktop's size in device pixels (autoResolution.ts). */
  desktopSize: DesktopSize;
  /** Its scale factor in percent (100–500); none: IronRDP's default. */
  scale?: number;
  /**
   * The console's settings when the session opens (model/rdpOptions.ts):
   * the options negotiated at connection time are read here.
   */
  settings: RdpConsoleSettings;
  /** The console's sound player (soundPlayer.ts), IronRDP's audio callback; none where the browser plays no sound. */
  audio?: (message: unknown) => void;
  /**
   * The VM moved its pointer to (x, y), desktop pixels: a captured mouse
   * follows it (pointer.ts). Needs Hangar's IronRDP patch pointer-position.
   */
  onPointerPosition?: (x: number, y: number) => void;
  /** The shared folder's drive, where this browser can share a folder; announced when the setting is on. */
  drive?: DriveHooks;
  /** The console's spooler for the printer's jobs (printJobs.ts); the printer is announced when the setting is on. */
  printer?: PrintJobStreamCallbacks;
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

type Extensions = Partial<
  Record<'gfxH264' | 'displayControl' | 'relativeMouse', (enable: boolean) => unknown> &
    Record<'desktopScaleFactor', (percent: number) => unknown> &
    Record<'audioPlayback', (callback: (message: unknown) => void) => unknown> &
    Record<'pointerPosition', (callback: (x: number, y: number) => void) => unknown> &
    Record<'relativeMouseMove', (dx: number, dy: number) => unknown> &
    Record<'relativeMouseButton', (button: number, pressed: boolean) => unknown> &
    Record<'serverInputFlags' | 'graphicsCodecs', () => unknown> & {
      videoStats: (on: boolean) => unknown;
      clientName: (name: string) => unknown;
      drives: (list: { deviceId: number; name: string }[]) => unknown;
      driveRequestCallback: (cb: (req: DriveRequest) => void) => unknown;
      driveReply: (reply: DriveReply) => unknown;
      printJobStreamCallbacks: (callbacks: PrintJobStreamCallbacks) => unknown;
      printerName: (name: string) => unknown;
      printerDriverName: (driver: string) => unknown;
      printerDeviceId: (id: number) => unknown;
    }
>;

/** IronRDP's extension factories the printer needs (iron-remote-desktop-rdp). */
export const PRINTER_EXTENSIONS = ['printJobStreamCallbacks', 'printerName', 'printerDriverName', 'printerDeviceId'] as const;

/**
 * The configuration of a session: through Headlamp to the guest bridge, as
 * the user (CredSSP runs in the browser with the guest), at the console's
 * size and scale, asking for H.264 through WebCodecs when the H.264 setting
 * is on. IronRDP offers H.264 only where the browser decodes it, and the
 * graphics pipeline's other codecs otherwise. Display Control is always
 * asked for: automatic resolution can be turned on during the session.
 * With the sound setting on, the guest's sound (uncompressed PCM) goes to
 * the console's player. Where the build has Hangar's patch
 * pointer-position, the console hears where the VM moves its pointer; with
 * patch relative-mouse, relative
 * mouse input is announced while the relative mouse setting is on (the
 * guest says in its input flags whether it takes it). With the shared
 * folder setting on (and a drive to serve it), the drive is announced to
 * the VM; with the printer setting on, the printer "Hangar (browser)" with
 * the "Microsoft Print to PDF" driver: the VM makes each job a PDF. The
 * client's name is Hangar in every session. The one place where the
 * settings negotiated at connection time reach IronRDP.
 */
export function sessionConfig(builder: ConfigBuilder, backend: Extensions, o: ConnectOptions): unknown {
  let b = builder
    .withProxyAddress(o.url)
    .withWebSocketProtocols(o.protocols)
    .withDestination(o.destination)
    .withAuthToken(AUTH_TOKEN)
    .withUsername(o.username)
    .withPassword(o.password)
    .withDesktopSize({ width: o.desktopSize.width, height: o.desktopSize.height });
  if (typeof backend.clientName === 'function') b = b.withExtension(backend.clientName(CLIENT_NAME));
  if (typeof backend.gfxH264 === 'function') b = b.withExtension(backend.gfxH264(o.settings.h264));
  if (typeof backend.displayControl === 'function') b = b.withExtension(backend.displayControl(true));
  if (o.scale !== undefined && typeof backend.desktopScaleFactor === 'function') {
    b = b.withExtension(backend.desktopScaleFactor(o.scale));
  }
  // Without it IronRDP asks the guest for no sound at all (RDPSND off).
  if (o.settings.audio && o.audio && typeof backend.audioPlayback === 'function') {
    b = b.withExtension(backend.audioPlayback(o.audio));
  }
  if (o.onPointerPosition && typeof backend.pointerPosition === 'function') {
    b = b.withExtension(backend.pointerPosition(o.onPointerPosition));
  }
  if (typeof backend.relativeMouse === 'function') {
    b = b.withExtension(backend.relativeMouse(o.settings.relativeMouse));
  }
  if (o.settings.sharedFolder && o.drive && typeof backend.drives === 'function' && typeof backend.driveRequestCallback === 'function') {
    b = b
      .withExtension(backend.drives([{ deviceId: SHARED_FOLDER_DEVICE_ID, name: o.drive.name }]))
      .withExtension(backend.driveRequestCallback(o.drive.request));
  }
  if (o.settings.printer && o.printer && PRINTER_EXTENSIONS.every(name => typeof backend[name] === 'function')) {
    const ext = backend as Required<Extensions>;
    b = b
      .withExtension(ext.printJobStreamCallbacks(o.printer))
      .withExtension(ext.printerName(PRINTER_NAME))
      .withExtension(ext.printerDriverName(PRINTER_DRIVER))
      .withExtension(ext.printerDeviceId(PRINTER_DEVICE_ID));
  }
  return b.build();
}

/** A session that is up. */
export interface OpenSession {
  desktopSize: DesktopSize;
  /** Runs it; resolves with IronRDP's reason when it ends, rejects on an error. */
  run(): Promise<string>;
  /** Its file transfer; null with the setting off, without file hooks, or in a build without it. Disposed when it ends. */
  files: FileTransferProvider | null;
}

/** What a session's file transfer needs from the console. */
export interface FileTransferHooks {
  /** Where downloads are written (fileProvider.ts DownloadStorage). */
  storage: IronStorage;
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
  /**
   * Asks the guest for this desktop through RDP Display Control (the
   * session must have opened with it, sessionConfig); the picture keeps
   * fitting the console until the guest takes it.
   */
  resize(target: DesktopTarget): void;
  /** Fits the picture to the console again (the console changed size). */
  fit(): void;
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
  /**
   * The input flags the guest announced for the running session
   * ([MS-RDPBCGR] 2.2.7.1.6; Hangar's IronRDP patch server-input-flags); null when unknown.
   */
  serverInputFlags(): number | null;
  /**
   * Moves the VM's pointer by (dx, dy) units of mouse movement, a relative
   * event (patch relative-mouse): whether it went out (the session drops it when the
   * guest's input flags leave relative mouse out).
   */
  moveMouseBy(dx: number, dy: number): boolean;
  /** Presses or releases a button (MouseEvent.button) as a relative event: whether it went out. */
  relativeButton(button: number, pressed: boolean): boolean;
  /**
   * The graphics the guest confirmed for the running session and the
   * codecs it sent since (Hangar's IronRDP patch graphics-codecs); null
   * before the guest confirms them, without a session or the patch.
   */
  graphicsCodecs(): GraphicsCodecs | null;
  /**
   * Measures how fast the running session shows H.264 video from now on, or
   * stops (Hangar's IronRDP patch video-stats): what it measured since the
   * last call; null when it was not measuring, without a session or the patch.
   */
  videoStats(on: boolean): VideoStats | null;
  /** Answers a request of the shared folder's drive; false when IronRDP did not take it. */
  driveReply(reply: DriveReply): boolean;
}

/** IronRDP's UserInteraction, as far as the console uses it. */
interface UserInteraction {
  configBuilder(): ConfigBuilder;
  enableFileTransfer?(provider: unknown): unknown;
  connect(config: unknown): Promise<{ initialDesktopSize: DesktopSize; run: () => Promise<{ reason(): string }> }>;
  setVisibility(visible: boolean): void;
  /** ScreenScale: 1 fit, 2 full, 3 real. */
  setScale(scale: number): void;
  /** Display Control: a new monitor layout of one monitor; scale in percent. */
  resize(width: number, height: number, scale?: number): void;
  ctrlAltDel(): void;
  shutdown(): void;
  /** A session extension; returns its answer. */
  invokeExtension(ext: unknown): unknown;
}

/** What a session extension call gives when the build has no such extension or IronRDP threw. */
const NOT_TAKEN = Symbol('not taken');

/** IronRDP's ScreenScale.Fit: the picture scaled to the element, its aspect kept. */
const FIT = 1;

export interface MountOptions {
  /** Its sessions share the clipboard through Hangar (clipboardChannel.ts). */
  clipboard?: ClipboardHooks;
  /** Its sessions copy files when the File transfer setting is on (fileProvider.ts). */
  files?: FileTransferHooks;
  /** The running session's desktop changed size (the guest took a new resolution). */
  onDesktopSize?: (size: DesktopSize) => void;
  timeoutMs?: number;
}

/** Puts an <iron-remote-desktop> in host and waits until it is ready to connect. */
export function mountRemoteDesktop(
  host: HTMLElement,
  ironrdp: IronRdp,
  { clipboard, files, onDesktopSize, timeoutMs = 15000 }: MountOptions = {}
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
        resolve(remoteDesktop(el, ui, ironrdp.backend, wrapped?.channel ?? null, files, onDesktopSize));
      },
      { once: true }
    );
    host.appendChild(el);
  });
}

type ProviderClass = new (options: { storageBackend: IronStorage }) => FileTransferProvider;

/**
 * IronRDP's file transfer for the next session, when the setting is on:
 * its provider registers its clipboard callbacks at connect (and turns
 * IronRDP's clipboard on, which Hangar's wrapped module replaces anyway).
 */
export function enableFiles(
  ui: Pick<UserInteraction, 'enableFileTransfer'>,
  backend: { [name: string]: unknown },
  on: boolean,
  hooks: FileTransferHooks | undefined
): FileTransferProvider | null {
  const Provider = backend.RdpFileTransferProvider as ProviderClass | undefined;
  if (!on || !hooks || typeof Provider !== 'function' || typeof ui.enableFileTransfer !== 'function') return null;
  const provider = new Provider({ storageBackend: hooks.storage });
  ui.enableFileTransfer(provider);
  return provider;
}

/**
 * IronRDP resizes its canvas when the guest takes a new desktop size but
 * never tells its element (its canvas-resized callback is unused), so the
 * picture would keep the old size's proportions: the console watches the
 * canvas (in the element's open shadow root) itself.
 */
function watchCanvas(el: HTMLElement, changed: (size: DesktopSize) => void): MutationObserver | null {
  const canvas = el.shadowRoot?.querySelector('canvas');
  if (!canvas) return null;
  const observer = new MutationObserver(() => changed({ width: canvas.width, height: canvas.height }));
  observer.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
  return observer;
}

function remoteDesktop(
  el: HTMLElement,
  ui: UserInteraction,
  backend: IronRdpBackend,
  clipboard: ClipboardChannel | null,
  fileHooks: FileTransferHooks | undefined,
  onDesktopSize?: (size: DesktopSize) => void
): RemoteDesktop {
  let canvasWatch: MutationObserver | null = null;
  const fit = () => {
    try {
      ui.setScale(FIT);
    } catch {
      /* the element is gone */
    }
  };
  // The picture: the canvas in the element's (open) shadow root.
  const canvas = () => el.shadowRoot?.querySelector('canvas') ?? null;
  const ext = backend as Extensions;
  /**
   * A session extension's answer: NOT_TAKEN without the extension (an
   * older build) or when IronRDP throws (`failed` hears why); undefined
   * when IronRDP answers nothing (no session, or nothing to answer).
   */
  const ask = <K extends 'serverInputFlags' | 'graphicsCodecs' | 'videoStats' | 'relativeMouseMove' | 'relativeMouseButton' | 'driveReply'>(
    name: K,
    args: Parameters<NonNullable<Extensions[K]>>,
    failed?: (e: unknown) => void
  ): unknown => {
    const make = ext[name] as ((...a: unknown[]) => unknown) | undefined;
    if (typeof make !== 'function') return NOT_TAKEN;
    try {
      return ui.invokeExtension(make(...args));
    } catch (e) {
      failed?.(e);
      return NOT_TAKEN;
    }
  };
  return {
    clipboard,
    async connect(o) {
      const files = enableFiles(ui, backend, o.settings.fileTransfer, fileHooks);
      const info = await ui.connect(sessionConfig(ui.configBuilder(), ext, o));
      ui.setVisibility(true);
      canvasWatch?.disconnect();
      canvasWatch = watchCanvas(el, size => {
        fit();
        onDesktopSize?.(size);
      });
      return {
        desktopSize: { width: info.initialDesktopSize.width, height: info.initialDesktopSize.height },
        run: async () => (await info.run()).reason(),
        files,
      };
    },
    ctrlAltDel: () => ui.ctrlAltDel(),
    shutdown: () => ui.shutdown(),
    // Without a running session IronRDP drops it (undefined); a reply it cannot read throws.
    driveReply: reply =>
      ask('driveReply', [reply], e => console.warn('Hangar shared folder: the reply did not reach the remote desktop', e)) !== NOT_TAKEN,
    focus: () => el.focus({ preventScroll: true }),
    resize: ({ width, height, scale }) => {
      try {
        ui.resize(width, height, scale);
      } catch {
        // The session is gone: nothing to resize.
        return;
      }
      // IronRDP's element sets its picture to the requested size in CSS pixels; fit it again.
      fit();
    },
    fit,
    dispose: () => {
      canvasWatch?.disconnect();
      canvasWatch = null;
      el.remove();
    },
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
    serverInputFlags() {
      const flags = ask('serverInputFlags', []);
      return typeof flags === 'number' ? flags : null;
    },
    graphicsCodecs() {
      const g = ask('graphicsCodecs', []) as GraphicsCodecs | null | undefined;
      return g && typeof g === 'object' && typeof g.version === 'string' ? g : null;
    },
    videoStats(on) {
      const v = ask('videoStats', [on]) as VideoStats | null | undefined;
      return v && typeof v === 'object' && typeof v.seconds === 'number' ? v : null;
    },
    moveMouseBy: (dx, dy) => ask('relativeMouseMove', [dx, dy]) === true,
    relativeButton: (button, pressed) => ask('relativeMouseButton', [button, pressed]) === true,
  };
}
