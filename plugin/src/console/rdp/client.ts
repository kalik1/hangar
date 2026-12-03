/*
 * IronRDP's web client for one remote desktop: its <iron-remote-desktop>
 * element in a host element of the console, and the sessions it opens
 * through the guest bridge (bridge/internal/rdp). The element draws the
 * desktop on a canvas, scaled to fit, and sends the keyboard (while it has
 * the focus) and the mouse (absolute positions). With the File transfer
 * setting on, each session gets IronRDP's file transfer provider
 * (fileProvider.ts).
 */

import type { RdpConsoleSettings } from '../../model/rdpOptions';
import type { IronRdp, IronRdpBackend } from '../ironrdp';
import { ClipboardChannel, ClipboardHooks, IronBackendModule, withClipboard } from './clipboardChannel';
import type { FileTransferProvider, IronStorage } from './fileProvider';
import type { DesktopSize } from './signIn';

/** The websocket subprotocol of the guest bridge's rdp subresource. */
export const RDP_PROTOCOL = 'rdcleanpath.hangar.magesgate.com';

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

type Extensions = Partial<Record<'gfxH264', (enable: boolean) => unknown>>;

/**
 * The configuration of a session: through Headlamp to the guest bridge, as
 * the user (CredSSP runs in the browser with the guest), at a fixed size,
 * asking for H.264 through WebCodecs when the H.264 setting is on. IronRDP
 * offers H.264 only where the browser decodes it, and the graphics
 * pipeline's other codecs otherwise. The one place where the settings
 * negotiated at connection time reach IronRDP.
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
  /** Removes the element. */
  dispose(): void;
  /** The running session's clipboard and keyboard (clipboardChannel.ts); null when mounted without clipboard hooks. */
  clipboard: ClipboardChannel | null;
}

/** IronRDP's UserInteraction, as far as the console uses it. */
interface UserInteraction {
  configBuilder(): ConfigBuilder;
  enableFileTransfer?(provider: unknown): unknown;
  connect(config: unknown): Promise<{ initialDesktopSize: DesktopSize; run: () => Promise<{ reason(): string }> }>;
  setVisibility(visible: boolean): void;
  ctrlAltDel(): void;
  shutdown(): void;
}

/**
 * Puts an <iron-remote-desktop> in host and waits until it is ready to
 * connect. With clipboard hooks, its sessions share the clipboard through
 * Hangar (clipboardChannel.ts); with file hooks, they copy files when the
 * File transfer setting is on.
 */
export function mountRemoteDesktop(
  host: HTMLElement,
  ironrdp: IronRdp,
  {
    clipboard,
    files,
    timeoutMs = 15000,
  }: { clipboard?: ClipboardHooks; files?: FileTransferHooks; timeoutMs?: number } = {}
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
        resolve(remoteDesktop(el, ui, ironrdp.backend, wrapped?.channel ?? null, files));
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

function remoteDesktop(
  el: HTMLElement,
  ui: UserInteraction,
  backend: IronRdpBackend,
  clipboard: ClipboardChannel | null,
  fileHooks: FileTransferHooks | undefined
): RemoteDesktop {
  return {
    clipboard,
    async connect(o) {
      const files = enableFiles(ui, backend, o.settings.fileTransfer, fileHooks);
      const info = await ui.connect(sessionConfig(ui.configBuilder(), backend as Extensions, o));
      ui.setVisibility(true);
      return {
        desktopSize: { width: info.initialDesktopSize.width, height: info.initialDesktopSize.height },
        run: async () => (await info.run()).reason(),
        files,
      };
    },
    ctrlAltDel: () => ui.ctrlAltDel(),
    shutdown: () => ui.shutdown(),
    focus: () => el.focus({ preventScroll: true }),
    dispose: () => el.remove(),
  };
}
