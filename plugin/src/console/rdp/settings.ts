/*
 * What this browser keeps of the remote desktop's settings: the user's
 * choices per cluster, namespace and VM (next to the remembered user name
 * and the graphical console's resize choice), and whether the Diagnostics
 * panel is on. The options themselves are model/rdpOptions.ts.
 */

import { RdpConsoleSettings, rdpOptionValues } from '../../model/rdpOptions';

type KeyValue = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function storage(): KeyValue | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export const settingsKey = (cluster: string, namespace: string, name: string) =>
  `hangar.console.rdp-settings/${cluster}/${namespace}/${name}`;

/** The user's choices for this VM in this browser (model/rdpOptions.ts chooseRdpOption); none when unreadable. */
export function readUserChoices(key: string, s: KeyValue | null = storage()): Partial<RdpConsoleSettings> {
  try {
    const text = s?.getItem(key);
    return text ? rdpOptionValues(JSON.parse(text)).values : {};
  } catch {
    return {};
  }
}

/** Keeps the choices; none removes the entry (the VM's defaults apply). */
export function writeUserChoices(key: string, choices: Partial<RdpConsoleSettings>, s: KeyValue | null = storage()) {
  try {
    if (Object.keys(choices).length) s?.setItem(key, JSON.stringify(choices));
    else s?.removeItem(key);
  } catch {
    /* storage unavailable: the choices last until the console closes */
  }
}

/** Diagnostics is one switch for the whole browser: IronRDP's log level is the page's (console/ironrdp.ts). */
export const DIAGNOSTICS_KEY = 'hangar.console.rdp-diagnostics';

/**
 * IronRDP's log level while Diagnostics is on, from the page's first remote
 * desktop: connection steps, H.264 support, warnings. DEBUG would log each
 * screen update and slow the session down.
 */
export const DIAGNOSTICS_LOG_LEVEL = 'INFO';

export function readDiagnostics(s: KeyValue | null = storage()): boolean {
  try {
    return s?.getItem(DIAGNOSTICS_KEY) === 'on';
  } catch {
    return false;
  }
}

export function writeDiagnostics(on: boolean, s: KeyValue | null = storage()) {
  try {
    if (on) s?.setItem(DIAGNOSTICS_KEY, 'on');
    else s?.removeItem(DIAGNOSTICS_KEY);
  } catch {
    /* storage unavailable: on until the console closes */
  }
}
