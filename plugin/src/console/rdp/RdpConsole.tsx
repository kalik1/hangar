/*
 * The remote desktop console: IronRDP's web client (client.ts) on the
 * guest bridge's rdp subresource, through Headlamp's proxy and auth. The
 * user signs in with the guest's own account in a form on the screen; the
 * user name is remembered per VM in this browser, the password is never
 * stored. One connection at a time; while automatic resolution is on, the
 * guest's desktop follows the console's size (useAutoResolution.ts). When
 * a session ends, an overlay says why and offers Reconnect, which leads
 * back to the sign-in: nothing reconnects on its own (session.ts,
 * manualConnect).
 * Connect waits a few seconds after a session ended (the guest is still
 * closing it), also across a reload or in another tab of this browser; a
 * connection whose websocket gets nothing for a while is closed.
 * The clipboard is shared both ways: text, formatted text and pictures
 * (useRdpClipboard.ts). The settings menu holds the console's options,
 * built-in, then the VM's defaults, then the user's choices for this VM in
 * this browser (useRdpSettings.ts): a connection opens with the settings of
 * the moment, and a change it cannot take offers to reconnect.
 * The guest's sound plays through Web Audio (useRdpSound.ts), started by
 * the Connect click, with Mute in the toolbar. Files and folders go both
 * ways through the VM's clipboard (useRdpFiles.ts): dropped on the screen
 * or sent from the Files panel, and saved from there.
 * Fullscreen fills the display with the desktop (the toolbar slides in at
 * the top edge), and the mouse can be captured (useMouseCapture.tsx), with
 * relative mouse on guests that take it (relativeMouse.ts).
 * With the Shared folder option on, in Chrome and Edge, a folder of this
 * computer is shared with the VM for the session (useSharedFolder.ts).
 * With the Printer option on, the VM has the printer "Hangar (browser)":
 * its jobs come here as PDFs, to open or save from a notice on the screen
 * (PrintNotice.tsx) and from the Files panel (useRdpPrinter.ts).
 */

import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import React from 'react';
import { A_RDP_DEFAULTS } from '../../model/rdp';
import { RdpConsoleSettings, reconnectNeeded } from '../../model/rdpOptions';
import { LED } from '../../ui/tokens';
import { useTokens } from '../../ui/useTokens';
import { ClipboardTray } from '../ClipboardTray';
import { IronRdp, loadIronRdp } from '../ironrdp';
import { type ConsoleProps, resolveKind } from '../kinds';
import {
  Bezel,
  CHASSIS_FOCUS,
  ConsoleShell,
  ConsoleToolbar,
  KeyboardIndicator,
  ScreenBanner,
  ScreenNotice,
  StatusReadout,
  ToolbarDivider,
  ToolbarSpacer,
  ToolButton,
  ToolTextButton,
} from '../parts';
import { rdpPath } from '../paths';
import { resolveCluster, useConsoleSession } from '../useConsoleSession';
import { useFullscreen } from '../useFullscreen';
import { mountRemoteDesktop, RDP_PROTOCOL, RemoteDesktop } from './client';
import { DiagnosticsPanel } from './DiagnosticsPanel';
import { connectError, sessionEnd } from './endReason';
import { ironStorage } from './fileProvider';
import { FilesPanel } from './FilesPanel';
import { pastedPicture } from './hostClipboard';
import { printUnseen } from './printJobs';
import { PrintNotice } from './PrintNotice';
import { RdpSettingsMenu } from './RdpSettingsMenu';
import { RELATIVE_UNSUPPORTED_SETTING } from './relativeMouse';
import { DIAGNOSTICS_LOG_LEVEL, readDiagnostics, settingsKey, writeDiagnostics } from './settings';
import { SharedFolderButton } from './SharedFolderButton';
import {
  coolDownKey,
  DesktopSize,
  readCoolUntil,
  readUserName,
  userNameKey,
  writeCoolUntil,
  writeUserName,
} from './signIn';
import { headlampSocket, SocketWatch, watchSocket } from './socket';
import { useAutoResolution } from './useAutoResolution';
import { CapturedPointer, CaptureHint, useMouseCapture } from './useMouseCapture';
import { useRdpClipboard } from './useRdpClipboard';
import { useRdpFiles } from './useRdpFiles';
import { printerUnavailable, useRdpPrinter } from './useRdpPrinter';
import { useRdpSettings } from './useRdpSettings';
import { useRdpSound } from './useRdpSound';
import { useSharedFolder } from './useSharedFolder';

/** The remote desktop's session options (kinds.ts): cool-down and stall timeout. */
const SESSION = resolveKind('rdp').session;
/** How long the IronRDP session has to say goodbye before its socket is closed. */
const GOODBYE_MS = 2000;
const CAPTURE_TOOLTIP = 'Capture the mouse: every movement goes to the VM. Right Ctrl + Right Alt releases it';

/** What a connection needs from the sign-in; dropped once IronRDP has it. */
export interface Credentials {
  username: string;
  password: string;
}

/**
 * The RDP console kind's component, once IronRDP is loaded; where it
 * cannot load (Headlamp desktop, a build without it), a console that says
 * the remote desktop is unavailable.
 */
export async function loadRdpConsole(
  load: (logLevel?: string) => Promise<IronRdp> = loadIronRdp
): Promise<React.ComponentType<ConsoleProps>> {
  try {
    // IronRDP's log level is set once per page: Diagnostics on asks for more.
    const ironrdp = await load(readDiagnostics() ? DIAGNOSTICS_LOG_LEVEL : undefined);
    return function RemoteDesktopConsole(props: ConsoleProps) {
      return <RdpConsole {...props} ironrdp={ironrdp} />;
    };
  } catch (err) {
    return function RemoteDesktopUnavailable(props: ConsoleProps) {
      return <RdpUnavailable name={props.name} minHeight={props.minHeight} error={err} />;
    };
  }
}

export function RdpUnavailable({ name, minHeight, error }: { name: string; minHeight?: number; error?: unknown }) {
  const why = String((error as Error)?.message ?? '').trim();
  return (
    <ConsoleShell label={`Remote desktop of ${name}`} minHeight={minHeight}>
      <Box sx={{ position: 'relative', flex: 1 }}>
        <ScreenNotice
          message={{
            tone: 'off',
            title: 'Remote desktop is unavailable here',
            detail: `This Headlamp cannot run the remote desktop client${
              why ? ` (${why})` : ''
            }. Use the graphical console, or open Hangar in a web browser.`,
          }}
          actions={{}}
        />
      </Box>
    </ConsoleShell>
  );
}

export interface RdpConsoleProps extends ConsoleProps {
  ironrdp: IronRdp;
}

export function RdpConsole(props: RdpConsoleProps) {
  const { namespace, name, autoFocus = false, onRequestPowerOn, onRequestResume, ironrdp } = props;
  const cluster = resolveCluster(props.cluster);
  const { vm: status, session, dispatch, reconnect, view } = useConsoleSession(namespace, name, cluster, 'rdp');
  const settings = useRdpSettings(settingsKey(cluster, namespace, name), status.vm?.metadata.annotations?.[A_RDP_DEFAULTS]);
  /** The settings the open connection started with; null without one. */
  const [sessionSettings, setSessionSettings] = React.useState<RdpConsoleSettings | null>(null);
  const [settingsAnchor, setSettingsAnchor] = React.useState<HTMLElement | null>(null);
  const [diagnostics, setDiagnostics] = React.useState(readDiagnostics);
  /** Reconnect now: once this session has ended, back to the sign-in. */
  const reconnectAfter = React.useRef(false);
  /** The current or last connection's websocket, for Diagnostics. */
  const socketWatch = React.useRef<SocketWatch | null>(null);

  const shellRef = React.useRef<HTMLDivElement>(null);
  const screenRef = React.useRef<HTMLDivElement>(null);
  const dropRef = React.useRef<HTMLDivElement>(null);
  const desktopRef = React.useRef<RemoteDesktop | null>(null);
  const credentials = React.useRef<Credentials | null>(null);
  /** The user pressed Disconnect on this connection. */
  const byUser = React.useRef(false);
  const [focused, setFocused] = React.useState(false);
  const [resolution, setResolution] = React.useState<DesktopSize | null>(null);
  const [disconnecting, setDisconnecting] = React.useState(false);
  /** The sign-in takes the keyboard when the console has it, or after Reconnect. */
  const [focusSignIn, setFocusSignIn] = React.useState(autoFocus);
  const live = React.useRef({ autoFocus, settings: settings.values });
  live.current = { autoFocus, settings: settings.values };
  const [clipAnchor, setClipAnchor] = React.useState<HTMLElement | null>(null);
  const [sharePanel, setSharePanel] = React.useState(false);
  const clip = useRdpClipboard({ screenRef, desktop: () => desktopRef.current, vmName: name });
  const sound = useRdpSound();
  const autoResolution = useAutoResolution(screenRef, settings.values.autoResolution);
  const [filesAnchor, setFilesAnchor] = React.useState<HTMLElement | null>(null);
  const files = useRdpFiles({
    dropRef,
    desktop: () => desktopRef.current,
    channelOpen: clip.state.channel === 'open',
    holdFiles: clip.holdFiles,
    vmCopiedAt: clip.state.vm?.at,
    ownStorage: () => ironStorage(ironrdp.backend),
  });
  const share = useSharedFolder(ironrdp.backend);
  const printer = useRdpPrinter({ vmName: name });

  const active = session.phase === 'connecting' || session.phase === 'connected';
  const connected = session.phase === 'connected';
  const coolKey = coolDownKey(cluster, namespace, name);
  const activeRef = React.useRef(active);
  activeRef.current = active;
  const fullscreen = useFullscreen(shellRef);
  const mouse = useMouseCapture({
    desktop: () => desktopRef.current,
    screenRef,
    connected,
    fullscreen,
    captureFullscreen: settings.values.captureFullscreen,
    relativeMouse: !!sessionSettings?.relativeMouse,
  });

  // A session of this VM that ended a moment ago in another page of this
  // browser (before a reload, another tab): the guest may still close it.
  React.useEffect(() => {
    const until = readCoolUntil(coolKey, Date.now());
    if (until !== undefined) dispatch({ type: 'cool', until });
  }, [coolKey, dispatch]);
  React.useEffect(() => {
    if (session.coolUntil !== undefined) writeCoolUntil(coolKey, session.coolUntil);
  }, [coolKey, session.coolUntil]);
  // Leaving with a connection open (reload, tab closed, another page) ends it now.
  React.useEffect(() => {
    const leave = () => {
      if (activeRef.current && SESSION.coolDownMs) writeCoolUntil(coolKey, Date.now() + SESSION.coolDownMs);
    };
    window.addEventListener('pagehide', leave);
    return () => {
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, [coolKey]);

  // One IronRDP session per connection (epoch), in its own element.
  React.useEffect(() => {
    const host = screenRef.current;
    if (!active || !host) return;
    const epoch = session.epoch;
    const creds = credentials.current;
    const options = live.current.settings;
    setSessionSettings(options);
    let disposed = false;
    let opened = false;
    let desktop: RemoteDesktop | null = null;
    let watch: SocketWatch | null = null;
    let stopFollowing: (() => void) | undefined;
    byUser.current = false;
    setDisconnecting(false);
    clip.session();
    // The shared folder's drive, announced when the session opens with the setting on.
    const drive = options.sharedFolder ? share.session(r => desktop?.driveReply(r) ?? false) : undefined;
    // The printer's jobs, announced when the session opens with the setting on.
    const print = options.printer ? printer.session() : undefined;
    const fail = (e: unknown) => {
      if (!disposed) dispatch({ type: 'failed', epoch, message: connectError(e), now: Date.now() });
    };
    // Until the session opens, each step and each message from the guest
    // bridge is progress; none for stallMs closes the connection.
    let stall: ReturnType<typeof setTimeout> | undefined;
    const progress = () => {
      clearTimeout(stall);
      if (disposed || opened || !SESSION.stallMs) return;
      stall = setTimeout(() => {
        if (!disposed) dispatch({ type: 'stalled', epoch, now: Date.now() });
      }, SESSION.stallMs);
    };
    progress();
    (async () => {
      if (!creds) {
        fail(new Error('sign in again'));
        return;
      }
      try {
        desktop = await mountRemoteDesktop(host, ironrdp, {
          clipboard: clip.hooks,
          files: { storage: files.storage },
          onDesktopSize: setResolution,
        });
        if (disposed) {
          desktop.dispose();
          return;
        }
        desktopRef.current = desktop;
        progress();
        const socket = await headlampSocket(rdpPath(namespace, name), cluster, [RDP_PROTOCOL]);
        if (disposed) return;
        progress();
        watch = watchSocket(socket.url, { progress });
        socketWatch.current = watch;
        const asked = autoResolution.connectionDesktop();
        const open = await desktop
          .connect({
            ...socket,
            destination: name,
            username: creds.username,
            password: creds.password,
            desktopSize: asked,
            scale: asked.scale,
            settings: options,
            audio: sound.player.available ? sound.player.play : undefined,
            onPointerPosition: mouse.onPointerPosition,
            drive,
            printer: print,
          })
          .finally(() => {
            if (credentials.current === creds) credentials.current = null;
          });
        if (disposed) {
          // Left while it connected: end it at once.
          desktop.shutdown();
          open.run().catch(() => undefined);
          return;
        }
        opened = true;
        clearTimeout(stall);
        files.attach(open.files);
        dispatch({ type: 'opened', epoch });
        setResolution(open.desktopSize);
        stopFollowing = autoResolution.follow(desktop, asked);
        if (live.current.autoFocus) desktop.focus();
        let message: string;
        try {
          message = sessionEnd(await open.run(), { byUser: byUser.current });
        } catch (e) {
          message = sessionEnd(undefined, { byUser: byUser.current, error: e, close: watch?.closed() });
        }
        if (!disposed) dispatch({ type: 'closed', epoch, opened: true, now: Date.now(), message });
      } catch (e) {
        fail(e);
      }
    })();
    return () => {
      disposed = true;
      clearTimeout(stall);
      stopFollowing?.();
      // Before IronRDP disposes the provider: its transfers end with the session.
      files.ended();
      if (print) printer.ended();
      desktop?.shutdown();
      // A connection that has not opened (stalled, or left) is closed at
      // once; an open session first says goodbye to the guest.
      const w = watch;
      if (opened) setTimeout(() => w?.close(), GOODBYE_MS);
      else w?.close();
      desktop?.dispose();
      if (desktopRef.current === desktop) desktopRef.current = null;
      setResolution(null);
      setSessionSettings(null);
      setFocused(false);
      clip.ended();
      sound.player.stop();
      if (drive) share.ended();
    };
    // A new connection per epoch; the rest is read through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, session.epoch]);

  // Where the keyboard goes: the remote desktop has the focus or not.
  React.useEffect(() => {
    const el = screenRef.current;
    if (!el) return;
    const update = () => setFocused(!!document.activeElement && el.contains(document.activeElement));
    el.addEventListener('focusin', update);
    el.addEventListener('focusout', update);
    return () => {
      el.removeEventListener('focusin', update);
      el.removeEventListener('focusout', update);
    };
  }, []);

  const signIn = (c: Credentials) => {
    credentials.current = c;
    // Browsers start a page's sound only from a click: this one.
    if (live.current.settings.audio) sound.player.start();
    dispatch({ type: 'connect' });
  };

  const disconnect = () => {
    if (!desktopRef.current) return;
    byUser.current = true;
    setDisconnecting(true);
    desktopRef.current.shutdown();
  };

  const signInAgain = () => {
    setFocusSignIn(true);
    reconnect();
  };

  const showDiagnostics = (on: boolean) => {
    writeDiagnostics(on);
    setDiagnostics(on);
  };

  // Settings negotiated when the session opened, changed since: they need a new connection.
  const pending = reconnectNeeded(sessionSettings, settings.values);
  const reconnectNow = () => {
    setSettingsAnchor(null);
    reconnectAfter.current = true;
    disconnect();
  };
  React.useEffect(() => {
    if (session.phase === 'stopped' && reconnectAfter.current) {
      reconnectAfter.current = false;
      signInAgain();
    } else if (!active) {
      reconnectAfter.current = false;
    }
    // On the session's end only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.phase]);

  const statusExtra = !connected
    ? undefined
    : clip.note ?? files.note ?? (resolution ? `${resolution.width}×${resolution.height}` : undefined);
  // File transfer, the printer and sound: as the open connection has them, else as the next one will.
  const sessionOrNext = sessionSettings ?? settings.values;
  const filesOn = sessionOrNext.fileTransfer;
  const noPrinter = printerUnavailable(ironrdp.backend);
  const printerOn = sessionOrNext.printer && !noPrinter;
  const showFiles = filesOn || printerOn || files.state.items.length > 0 || printer.state.jobs.length > 0;
  const printed = printUnseen(printer.state);
  const openFiles = (anchor: HTMLElement) => {
    setFilesAnchor(anchor);
    files.seen();
    printer.seen();
  };
  // The panel shows the jobs that arrive while it is open.
  const closeFiles = () => {
    setFilesAnchor(null);
    printer.seen();
  };
  const saveable = files.rows.filter(r => r.direction === 'from-vm' && r.actions.some(a => a.id === 'save'));
  const canType = view.interactive;
  const notConnected = 'Available when the remote desktop is connected';
  const soundOn = sound.player.available && sessionOrNext.audio;
  // Pop-ups open inside the console in fullscreen (the rest of the page is not shown).
  const popupContainer = fullscreen.on ? shellRef.current : null;

  return (
    <ConsoleShell ref={shellRef} label={`Remote desktop of ${name}`} minHeight={props.minHeight}>
      <ConsoleToolbar
        label="Remote desktop controls"
        overlay={
          fullscreen.on && {
            keepShown: !!clipAnchor || !!filesAnchor || sharePanel || !!settingsAnchor,
            hidden: mouse.captured,
          }
        }
      >
        <StatusReadout
          tone={view.status.tone}
          label={disconnecting && active ? 'Disconnecting' : view.status.label}
          extra={statusExtra}
        />
        <ToolbarSpacer />
        <ToolTextButton
          icon="mdi:keyboard-variant"
          label="Send Ctrl+Alt+Del"
          onClick={() => {
            desktopRef.current?.ctrlAltDel();
            desktopRef.current?.focus();
          }}
          disabled={!canType}
          tooltip={canType ? 'Send Ctrl+Alt+Del' : notConnected}
        />
        <ToolTextButton
          icon="mdi:clipboard-text-outline"
          label="Clipboard"
          dot={clip.state.vm?.unseen ? LED.on : undefined}
          onClick={e => {
            setClipAnchor(e.currentTarget);
            clip.seen();
          }}
          aria-haspopup="dialog"
          aria-expanded={!!clipAnchor}
          tooltip={clip.status.tooltip}
        />
        {showFiles && (
          <ToolTextButton
            icon="mdi:file-arrow-up-down-outline"
            label="Files"
            dot={files.state.unseen || printed ? LED.on : undefined}
            onClick={e => openFiles(e.currentTarget)}
            aria-haspopup="dialog"
            aria-expanded={!!filesAnchor}
            tooltip={
              files.state.unseen
                ? 'Files: the VM copied files to save'
                : printed
                ? 'Files: a print job from the VM'
                : filesOn
                ? 'Files: send files to the VM, save files from it'
                : 'Files: print jobs from the VM'
            }
          />
        )}
        <SharedFolderButton
          share={share}
          vmName={name}
          setting={settings.values.sharedFolder}
          connected={connected}
          sessionHasDrive={!!sessionSettings?.sharedFolder}
          container={popupContainer}
          onOpenChange={setSharePanel}
        />
        <ToolButton
          icon={sound.muted ? 'mdi:volume-off' : 'mdi:volume-high'}
          label="Mute"
          pressed={sound.muted}
          disabled={!soundOn}
          tooltip={
            !sound.player.available
              ? 'This browser plays no sound'
              : !soundOn
              ? 'Sound is off in the settings'
              : sound.muted
              ? "The VM's sound is muted. Unmute"
              : "Mute the VM's sound"
          }
          onClick={() => sound.setMuted(!sound.muted)}
        />
        <ToolTextButton
          icon="mdi:cog-outline"
          label="Settings"
          dot={pending.length ? LED.standby : undefined}
          onClick={e => setSettingsAnchor(e.currentTarget)}
          aria-haspopup="dialog"
          aria-expanded={!!settingsAnchor}
          tooltip={pending.length ? 'Settings: some apply at the next connection' : 'Remote desktop settings'}
        />
        <ToolTextButton
          icon="mdi:lan-disconnect"
          label="Disconnect"
          onClick={disconnect}
          disabled={!active || disconnecting}
          tooltip={active ? 'End the remote desktop session' : notConnected}
        />
        <ToolbarDivider />
        <ToolButton
          icon="mdi:mouse"
          label="Capture mouse"
          pressed={mouse.captured}
          onClick={mouse.capture}
          disabled={!canType}
          tooltip={canType ? CAPTURE_TOOLTIP : notConnected}
        />
        <ToolButton
          icon={fullscreen.on ? 'mdi:fullscreen-exit' : 'mdi:fullscreen'}
          label={fullscreen.on ? 'Exit fullscreen' : 'Fullscreen'}
          tooltip={fullscreen.on ? 'Exit fullscreen (or hold Esc)' : 'Fullscreen: Esc and the Windows key go to the VM'}
          onClick={fullscreen.toggle}
        />
        <ToolbarDivider />
        <KeyboardIndicator
          captured={focused}
          disabled={!canType}
          onCapture={() => desktopRef.current?.focus()}
          onRelease={() => (document.activeElement as HTMLElement | null)?.blur()}
        />
      </ConsoleToolbar>
      <Bezel focused={focused} bare={fullscreen.on}>
        {/* The whole screen takes dropped files: the sign-in and notices on it too. */}
        <Box ref={dropRef} sx={{ position: 'absolute', inset: 0 }}>
          <Box ref={screenRef} sx={{ position: 'absolute', inset: 0, display: 'flex' }}>
            <textarea
              ref={clip.sinkRef}
              aria-hidden
              tabIndex={-1}
              style={{ position: 'absolute', left: -9999, top: 0, width: 1, height: 1, opacity: 0 }}
            />
            <CapturedPointer capture={mouse} />
          </Box>
          <CaptureHint text={mouse.hint} />
          {files.dragging && (
            <Box
              aria-hidden
              sx={{
                position: 'absolute',
                inset: 0,
                zIndex: 4,
                pointerEvents: 'none',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: 'rgba(5,7,6,0.55)',
                outline: `2px dashed ${files.dragging === 'ok' ? CHASSIS_FOCUS : '#B7791F'}`,
                outlineOffset: '-8px',
                color: '#FFFFFF',
                fontSize: 15,
                fontWeight: 600,
                textAlign: 'center',
                p: 3,
              }}
            >
              {files.dragging === 'ok' ? "Drop to put the files on the VM's clipboard, then paste them in a folder of the VM" : files.whyNot}
            </Box>
          )}
          {files.banner && connected && (
            <ScreenBanner action={{ label: 'Cancel', onClick: files.cancelOffer }} onClose={files.dismissBanner}>
              {files.banner.text}
            </ScreenBanner>
          )}
          <PrintNotice
            notice={filesAnchor ? null : printer.notice}
            captured={mouse.captured}
            onAction={printer.action}
            onFiles={openFiles}
            onClose={printer.seen}
          />
          {session.phase === 'ready' && view.message === null && (
            <SignInForm
              vm={name}
              userKey={userNameKey(cluster, namespace, name)}
              takeFocus={focusSignIn}
              wait={session.coolUntil !== undefined}
              onSignIn={signIn}
            />
          )}
          {view.message && (
            <ScreenNotice
              message={view.message}
              actions={{
                'power-on': onRequestPowerOn,
                resume: onRequestResume,
                reconnect: signInAgain,
                'take-over': signInAgain,
              }}
            />
          )}
        </Box>
      </Bezel>
      {diagnostics && (
        <DiagnosticsPanel
          namespace={namespace}
          name={name}
          session={session}
          statusLabel={view.status.label}
          settings={sessionSettings}
          resolution={resolution}
          watch={() => socketWatch.current}
          graphics={() => desktopRef.current?.graphicsCodecs() ?? null}
          video={on => desktopRef.current?.videoStats(on) ?? null}
          logLevel={ironrdp.logLevel ?? 'WARN'}
          onClose={() => showDiagnostics(false)}
        />
      )}
      <ClipboardTray
        anchorEl={clipAnchor}
        onClose={() => setClipAnchor(null)}
        status={clip.status}
        vmText={clip.vmText}
        vmTextAt={clip.state.vm?.at ?? null}
        vmPicture={clip.vmPicture}
        canType={connected && clip.status.shared && !clip.state.files}
        onSend={clip.sendFromTray}
        onCopy={clip.copyVmToHost}
        pictureFromPaste={pastedPicture}
        container={popupContainer}
      />
      <FilesPanel
        anchorEl={filesAnchor}
        onClose={closeFiles}
        rows={[...printer.rows, ...files.rows]}
        onAction={(row, actionId) => (row.source === 'printer' ? printer : files).action(row.id, actionId)}
        help={[
          filesOn
            ? 'Drop files or folders on the remote desktop, or send them from here, then paste them in a folder of the VM (Ctrl+V) within 60 s. Files and folders you copy in the VM show here, to save on this computer. Up to 2 GB per file.'
            : 'File transfer is off: turn it on in Settings, it applies at the next connection.',
          !printerOn
            ? ''
            : printer.state.refused
            ? 'The VM did not take the “Hangar (browser)” printer in this session.'
            : 'Print to “Hangar (browser)” in the VM: each print job shows here as a PDF, to open or save. Up to 128 MiB per job.',
        ]
          .filter(Boolean)
          .join(' ')}
        send={
          filesOn
            ? {
                whyNot: files.whyNot,
                onPicked: picked => {
                  closeFiles();
                  files.sendPicked(picked);
                  desktopRef.current?.focus();
                },
              }
            : undefined
        }
        onSaveAll={saveable.length > 1 ? files.saveAll : undefined}
        onClear={
          files.state.items.some(t => t.phase === 'done' || t.phase === 'failed' || t.phase === 'cancelled') ||
          printer.state.jobs.some(j => j.phase !== 'printing')
            ? () => {
                files.clear();
                printer.clear();
              }
            : undefined
        }
        container={popupContainer}
      />
      <RdpSettingsMenu
        anchorEl={settingsAnchor}
        onClose={() => setSettingsAnchor(null)}
        settings={settings}
        pending={pending}
        onReconnect={reconnectNow}
        diagnostics={diagnostics}
        onDiagnostics={showDiagnostics}
        container={popupContainer}
        unavailable={{
          ...(mouse.relativeMouse === 'unsupported' ? { relativeMouse: RELATIVE_UNSUPPORTED_SETTING } : {}),
          ...(share.unavailable ? { sharedFolder: share.unavailable } : {}),
          ...(noPrinter ? { printer: noPrinter } : {}),
        }}
      />
    </ConsoleShell>
  );
}

/** The sign-in on the console's screen: an account of the guest. */
export function SignInForm({
  vm,
  userKey,
  takeFocus,
  wait,
  onSignIn,
}: {
  vm: string;
  /** Where this browser remembers the user name of this VM. */
  userKey: string;
  /** Give the keyboard to the first field to fill in when it appears. */
  takeFocus?: boolean;
  /** The VM is still closing the last session: Connect waits. */
  wait?: boolean;
  onSignIn: (c: Credentials) => void;
}) {
  const t = useTokens();
  const [username, setUsername] = React.useState(() => readUserName(userKey));
  const [password, setPassword] = React.useState('');
  const userRef = React.useRef<HTMLInputElement>(null);
  const passwordRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (takeFocus) (username ? passwordRef : userRef).current?.focus({ preventScroll: true });
    // When it appears only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const user = username.trim();
    if (!user || wait) return;
    writeUserName(userKey, user);
    setPassword('');
    onSignIn({ username: user, password });
  };

  const field = {
    font: 'inherit',
    fontSize: 14,
    color: t.chassisText,
    background: 'rgba(255,255,255,0.06)',
    border: `1px solid ${t.chassisEdge}`,
    borderRadius: `${t.radius.small}px`,
    px: 1.25,
    py: 0.875,
    width: '100%',
    boxSizing: 'border-box',
    '&:focus': { outline: `2px solid ${CHASSIS_FOCUS}`, outlineOffset: '1px' },
  } as const;
  const label = { display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 12.5, color: t.chassisMuted } as const;

  return (
    <Box
      sx={{
        position: 'absolute',
        inset: 0,
        zIndex: 2,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        p: 3,
        background: t.screen,
        color: t.chassisText,
        overflow: 'auto',
      }}
    >
      <Box
        component="form"
        aria-label={`Sign in to ${vm}`}
        onSubmit={submit}
        autoComplete="off"
        sx={{ width: '100%', maxWidth: 340, display: 'flex', flexDirection: 'column', gap: 1.5 }}
      >
        <Box sx={{ textAlign: 'center' }}>
          <Box component="span" sx={{ fontSize: 16, fontWeight: 600 }}>
            Sign in to {vm}
          </Box>
          <Box component="p" sx={{ m: 0, mt: 0.75, fontSize: 13, lineHeight: 1.5, color: t.chassisMuted }}>
            With an account of the VM's operating system. The password goes to the VM only, and is not stored.
          </Box>
        </Box>
        <Box component="label" sx={label}>
          User name
          <Box
            component="input"
            ref={userRef}
            name="username"
            autoComplete="off"
            spellCheck={false}
            placeholder="user, DOMAIN\user or user@domain"
            value={username}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setUsername(e.target.value)}
            sx={field}
          />
        </Box>
        <Box component="label" sx={label}>
          Password
          <Box
            component="input"
            ref={passwordRef}
            name="password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPassword(e.target.value)}
            sx={field}
          />
        </Box>
        <Button
          type="submit"
          variant="contained"
          size="small"
          disableElevation
          disabled={!username.trim() || wait}
          sx={{
            mt: 0.5,
            textTransform: 'none',
            fontWeight: 600,
            color: t.chassis,
            background: t.chassisText,
            '&:hover': { background: '#FFFFFF' },
            '&.Mui-disabled': { color: t.chassisMuted, background: 'rgba(255,255,255,0.12)' },
            '&.Mui-focusVisible': { outline: `2px solid ${CHASSIS_FOCUS}`, outlineOffset: '2px' },
          }}
        >
          Connect
        </Button>
        {wait && (
          <Box
            component="p"
            role="status"
            sx={{ m: 0, fontSize: 12.5, lineHeight: 1.5, color: t.chassisMuted, textAlign: 'center' }}
          >
            The VM is still closing the last session. Connect in a moment.
          </Box>
        )}
      </Box>
    </Box>
  );
}
