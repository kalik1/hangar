/*
 * IronRDP's web client for one remote desktop: its <iron-remote-desktop>
 * element in a host element of the console, and the sessions it opens
 * through the guest bridge (bridge/internal/rdp). The element draws the
 * desktop on a canvas, scaled to fit, and sends the keyboard (while it has
 * the focus) and the mouse (absolute positions).
 */

import type { RdpConsoleSettings } from '../../model/rdpOptions';
import type { IronRdp, IronRdpBackend } from '../ironrdp';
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
  desktopSize: DesktopSize;
  /**
   * The console's settings when the session opens (model/rdpOptions.ts):
   * the options negotiated at connection time are read here.
   */
  settings: RdpConsoleSettings;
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

interface Extensions {
  gfxH264?: (enable: boolean) => unknown;
  drives?: (list: { deviceId: number; name: string }[]) => unknown;
  driveRequestCallback?: (cb: (req: DriveRequest) => void) => unknown;
  driveReply?: (reply: DriveReply) => unknown;
}

/**
 * The configuration of a session: through Headlamp to the guest bridge, as
 * the user (CredSSP runs in the browser with the guest), at a fixed size,
 * asking for H.264 through WebCodecs when the H.264 setting is on. IronRDP
 * offers H.264 only where the browser decodes it, and the graphics
 * pipeline's other codecs otherwise. With the shared folder setting on (and
 * a drive to serve it), the drive is announced to the VM. The one place
 * where the settings negotiated at connection time reach IronRDP.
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
  ctrlAltDel(): void;
  shutdown(): void;
  invokeExtension(ext: unknown): unknown;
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
    dispose: () => el.remove(),
  };
}
