/*
 * The remote desktop's shared folder: a folder of this computer the user
 * shares with the VM for the session, as the drive "Shared" (IronRDP's
 * drive redirection, served by sharedFolder.ts). The drive is announced
 * when a session opens with the Shared folder setting on, in a browser
 * with the File System Access API (Chrome, Edge); the folder is chosen
 * during the session (the browser asks within a click) and forgotten when
 * it ends. Until one is chosen the drive is there, not ready.
 */

import React from 'react';
import { CLIENT_NAME, type DriveHooks } from './client';
import { DriveReply, DriveServer, driveServer, FolderHandle } from './sharedFolder';

/**
 * The drive's name in the VM, \\tsclient\Shared. At most 7 ASCII letters:
 * IronRDP also sends the name as the drive's DOS name (MS-RDPEFS
 * PreferredDosName, cut to 7), which is then the same.
 */
export const SHARED_FOLDER_NAME = 'Shared';

/** The drive as Windows shows it in This PC: "<name> on <the client's name>", "Shared on Hangar". */
export const SHARED_FOLDER_LABEL = `${SHARED_FOLDER_NAME} on ${CLIENT_NAME}`;

/** What the browser offers for it. */
interface PickerWindow {
  showDirectoryPicker?: unknown;
  isSecureContext?: boolean;
}

/** IronRDP's extension factories the drive needs (iron-remote-desktop-rdp). */
const DRIVE_EXTENSIONS = ['drives', 'driveRequestCallback', 'driveReply'];

/** Why a folder cannot be shared from this browser with this IronRDP build, or null when it can. */
export function sharedFolderUnavailable(w: PickerWindow | undefined, backend: Record<string, unknown>): string | null {
  if (!w || typeof w.showDirectoryPicker !== 'function') {
    // Chromium offers the picker on https (and localhost) only.
    return w?.isSecureContext === false ? 'Chrome and Edge only, with Hangar on https' : 'Chrome and Edge only';
  }
  if (!DRIVE_EXTENSIONS.every(name => typeof backend[name] === 'function')) return 'Not in this build of the remote desktop client';
  return null;
}

/** A picked folder: the drive's handle, and the permission calls of FileSystemHandle. */
type PickedFolder = FolderHandle & {
  queryPermission?(o: { mode: 'readwrite' }): Promise<string>;
  requestPermission?(o: { mode: 'readwrite' }): Promise<string>;
};

export interface SharedFolder {
  /** Why this browser cannot share a folder; null when it can. */
  unavailable: string | null;
  /** The folder the running session shares; null: none yet. */
  folder: { name: string } | null;
  /** The VM refused the drive (drive redirection off in the VM). */
  refused: boolean;
  /** Why the last choice did not share the folder. */
  problem: string | null;
  /** A connection opens: its drive (undefined where the browser cannot share). Replies go through reply. */
  session(reply: (r: DriveReply) => boolean): DriveHooks | undefined;
  /** The connection ended: the folder is no longer shared. */
  ended(): void;
  /** Asks the user for a folder (within a click) and shares it with the running session. */
  choose(): Promise<void>;
  /** Stops sharing the folder; the drive stays, not ready. */
  stop(): void;
}

/** The shared folder of a console whose IronRDP module is backend (ironrdp.ts IronRdpBackend). */
export function useSharedFolder(
  backend: Record<string, unknown>,
  win: PickerWindow | undefined = typeof window === 'undefined' ? undefined : window
): SharedFolder {
  const unavailable = React.useMemo(() => sharedFolderUnavailable(win, backend), [win, backend]);
  const server = React.useRef<DriveServer | null>(null);
  const [folder, setFolder] = React.useState<{ name: string } | null>(null);
  const [refused, setRefused] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);

  const session = React.useCallback(
    (reply: (r: DriveReply) => boolean): DriveHooks | undefined => {
      if (unavailable) return undefined;
      server.current?.end();
      const s = driveServer({
        reply: r => {
          reply(r);
        },
        announced: ok => {
          if (server.current === s) setRefused(!ok);
        },
      });
      server.current = s;
      setFolder(null);
      setRefused(false);
      setProblem(null);
      return { name: SHARED_FOLDER_NAME, request: req => s.request(req) };
    },
    [unavailable]
  );

  const ended = React.useCallback(() => {
    const s = server.current;
    server.current = null;
    s?.end();
    setFolder(null);
    setRefused(false);
    setProblem(null);
  }, []);

  const choose = React.useCallback(async () => {
    const s = server.current;
    if (!s || !win || typeof win.showDirectoryPicker !== 'function') return;
    let picked: PickedFolder;
    try {
      picked = await (win.showDirectoryPicker as (o: object) => Promise<PickedFolder>)({ id: 'hangar-shared-folder', mode: 'readwrite' });
    } catch (e) {
      // Cancelled, or a folder the browser does not share (it said why).
      if ((e as Error)?.name !== 'AbortError') setProblem(`The browser did not share the folder (${(e as Error)?.message ?? e}).`);
      return;
    }
    const writable = async () => {
      if (typeof picked.queryPermission !== 'function') return true;
      if ((await picked.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
      return typeof picked.requestPermission === 'function' && (await picked.requestPermission({ mode: 'readwrite' })) === 'granted';
    };
    if (!(await writable())) {
      setProblem(`The browser did not let Hangar change files in “${picked.name}”: it is not shared.`);
      return;
    }
    if (server.current !== s) return;
    await s.share(picked);
    setFolder({ name: picked.name });
    setProblem(null);
  }, [win]);

  const stop = React.useCallback(() => {
    server.current?.share(null);
    setFolder(null);
  }, []);

  return { unavailable, folder, refused, problem, session, ended, choose, stop };
}
