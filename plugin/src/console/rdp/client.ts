/*
 * IronRDP's web client for one remote desktop: its <iron-remote-desktop>
 * element in a host element of the console, and the sessions it opens
 * through the guest bridge (bridge/internal/rdp). The element draws the
 * desktop on a canvas, scaled to fit, and sends the keyboard (while it has
 * the focus) and the mouse (absolute positions).
 */

import type { RdpConsoleSettings } from '../../model/rdpOptions';
import type { IronRdp, IronRdpBackend } from '../ironrdp';
import type { DesktopTarget } from './autoResolution';
import { ClipboardChannel, ClipboardHooks, IronBackendModule, withClipboard } from './clipboardChannel';
import type { DriveReply, DriveRequest } from './sharedFolder';
import type { DesktopSize } from './signIn';

/** The websocket subprotocol of the guest bridge's rdp subresource. */
export const RDP_PROTOCOL = 'rdcleanpath.hangar.magesgate.com';

/** The proxy credential IronRDP requires; the bridge has the API server's and ignores it. */
const AUTH_TOKEN = 'kubernetes';

/** The shared folder's RDPDR device (unique among the session's drives and printers). */
export const SHARED_FOLDER_DEVICE_ID = 100;

/** The shared folder's drive for a session (useSharedFolder.ts). */
export interface DriveHooks {
  /** Its name in the VM ("<name> on <this computer's name>"). */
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
  /** The shared folder's drive, where this browser can share a folder; announced when the setting is on. */
  drive?: DriveHooks;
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
  Record<'gfxH264' | 'displayControl', (enable: boolean) => unknown> &
    Record<'desktopScaleFactor', (percent: number) => unknown> &
    Record<'audioPlayback', (callback: (message: unknown) => void) => unknown> & {
      drives: (list: { deviceId: number; name: string }[]) => unknown;
      driveRequestCallback: (cb: (req: DriveRequest) => void) => unknown;
      driveReply: (reply: DriveReply) => unknown;
    }
>;

/**
 * The configuration of a session: through Headlamp to the guest bridge, as
 * the user (CredSSP runs in the browser with the guest), at the console's
 * size and scale, asking for H.264 through WebCodecs when the H.264 setting
 * is on. IronRDP offers H.264 only where the browser decodes it, and the
 * graphics pipeline's other codecs otherwise. Display Control is always
 * asked for: automatic resolution can be turned on during the session.
 * With the sound setting on, the guest's sound (uncompressed PCM) goes to
 * the console's player. With the shared folder setting on (and a drive to
 * serve it), the drive is announced to the VM. The one place where the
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
  if (typeof backend.gfxH264 === 'function') b = b.withExtension(backend.gfxH264(o.settings.h264));
  if (typeof backend.displayControl === 'function') b = b.withExtension(backend.displayControl(true));
  if (o.scale !== undefined && typeof backend.desktopScaleFactor === 'function') {
    b = b.withExtension(backend.desktopScaleFactor(o.scale));
  }
  // Without it IronRDP asks the guest for no sound at all (RDPSND off).
  if (o.settings.audio && o.audio && typeof backend.audioPlayback === 'function') {
    b = b.withExtension(backend.audioPlayback(o.audio));
  }
  if (o.settings.sharedFolder && o.drive && typeof backend.drives === 'function' && typeof backend.driveRequestCallback === 'function') {
    b = b
      .withExtension(backend.drives([{ deviceId: SHARED_FOLDER_DEVICE_ID, name: o.drive.name }]))
      .withExtension(backend.driveRequestCallback(o.drive.request));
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
  /** Answers a request of the shared folder's drive; false when IronRDP did not take it. */
  driveReply(reply: DriveReply): boolean;
}

/** IronRDP's UserInteraction, as far as the console uses it. */
interface UserInteraction {
  configBuilder(): ConfigBuilder;
  connect(config: unknown): Promise<{ initialDesktopSize: DesktopSize; run: () => Promise<{ reason(): string }> }>;
  setVisibility(visible: boolean): void;
  /** ScreenScale: 1 fit, 2 full, 3 real. */
  setScale(scale: number): void;
  /** Display Control: a new monitor layout of one monitor; scale in percent. */
  resize(width: number, height: number, scale?: number): void;
  ctrlAltDel(): void;
  shutdown(): void;
  invokeExtension(ext: unknown): unknown;
}

/** IronRDP's ScreenScale.Fit: the picture scaled to the element, its aspect kept. */
const FIT = 1;

export interface MountOptions {
  /** Its sessions share the clipboard through Hangar (clipboardChannel.ts). */
  clipboard?: ClipboardHooks;
  /** The running session's desktop changed size (the guest took a new resolution). */
  onDesktopSize?: (size: DesktopSize) => void;
  timeoutMs?: number;
}

/** Puts an <iron-remote-desktop> in host and waits until it is ready to connect. */
export function mountRemoteDesktop(
  host: HTMLElement,
  ironrdp: IronRdp,
  { clipboard, onDesktopSize, timeoutMs = 15000 }: MountOptions = {}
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
        resolve(remoteDesktop(el, ui, ironrdp.backend, wrapped?.channel ?? null, onDesktopSize));
      },
      { once: true }
    );
    host.appendChild(el);
  });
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
  return {
    clipboard,
    async connect(o) {
      const info = await ui.connect(sessionConfig(ui.configBuilder(), backend as Extensions, o));
      ui.setVisibility(true);
      canvasWatch?.disconnect();
      canvasWatch = watchCanvas(el, size => {
        fit();
        onDesktopSize?.(size);
      });
      return {
        desktopSize: { width: info.initialDesktopSize.width, height: info.initialDesktopSize.height },
        run: async () => (await info.run()).reason(),
      };
    },
    ctrlAltDel: () => ui.ctrlAltDel(),
    shutdown: () => ui.shutdown(),
    driveReply(reply) {
      const ext = backend as Extensions;
      if (typeof ext.driveReply !== 'function') return false;
      try {
        // Without a running session IronRDP drops it (undefined); a reply it cannot read throws.
        ui.invokeExtension(ext.driveReply(reply));
        return true;
      } catch (e) {
        console.warn('Hangar shared folder: the reply did not reach the remote desktop', e);
        return false;
      }
    },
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
  };
}
