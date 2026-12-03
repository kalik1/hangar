/*
 * A VM's remote desktop (RDP) settings: annotations on the VirtualMachine,
 * edited in Configure → Remote desktop (RDP), honoured by the guest
 * bridge's probe and gateway. The bridge reads them with the same rule
 * (bridge/internal/rdp/settings.go); both test it on the cases of
 * bridge/internal/rdp/testdata/settings.json.
 */

import { VM, VMI } from './types';
import { guestOs, HANGAR } from './vm';

/** auto | on | off. Absent, empty or anything else is auto: on for a Windows guest, off for others. */
export const A_RDP = `${HANGAR}/rdp`;
/** The guest's RDP port, 1 to 65535 in decimal. Absent or anything else is 3389. */
export const A_RDP_PORT = `${HANGAR}/rdp-port`;
/** The console's defaults for the VM: a JSON object of options (model/rdpOptions.ts); the bridge does not read it. */
export const A_RDP_DEFAULTS = `${HANGAR}/rdp-defaults`;

export const RDP_DEFAULT_PORT = 3389;

export type RdpMode = 'auto' | 'on' | 'off';

export interface RdpSettings {
  mode: RdpMode;
  /** Hangar takes the guest for Windows (its guest OS detection), which decides auto. */
  windows: boolean;
  /** The bridge checks and connects: on, or auto for a Windows guest. */
  enabled: boolean;
  port: number;
}

export function parseRdpMode(v: string | undefined): RdpMode {
  const m = (v ?? '').trim().toLowerCase();
  return m === 'on' || m === 'off' ? m : 'auto';
}

/** One to five digits, spaces around them allowed, from 1 to 65535. */
function portOf(v: string | undefined): number | undefined {
  const s = (v ?? '').trim();
  if (!/^[0-9]{1,5}$/.test(s)) return undefined;
  const n = Number(s);
  return n >= 1 && n <= 65535 ? n : undefined;
}

export function parseRdpPort(v: string | undefined): number {
  return portOf(v) ?? RDP_DEFAULT_PORT;
}

/** What is wrong with a port typed in Configure; empty is the default port. */
export function portFieldError(text: string): string | undefined {
  return text.trim() === '' || portOf(text) !== undefined ? undefined : 'A port from 1 to 65535';
}

/**
 * The RDP settings of a VM, from its VirtualMachine (null for a VMI of its
 * own) and its running instance. The OS is Hangar's guest OS detection
 * (guestOs) without the library image's hint, which the bridge cannot read.
 */
export function rdpSettings(vm: VM | null | undefined, vmi?: VMI | null): RdpSettings {
  const a = vm?.metadata.annotations ?? {};
  const mode = parseRdpMode(a[A_RDP]);
  const windows = guestOs(vm ?? { metadata: { name: '' } }, vmi).id === 'windows';
  return { mode, windows, enabled: mode === 'on' || (mode === 'auto' && windows), port: parseRdpPort(a[A_RDP_PORT]) };
}

/**
 * The merge patch that saves the settings; the defaults (auto, 3389) are
 * no annotation. `consoleDefaults` is the rdp-defaults annotation
 * (rdpDefaultsText): null removes it, undefined leaves it as it is.
 */
export function rdpPatch(mode: RdpMode, port: number, consoleDefaults?: string | null) {
  const annotations: Record<string, string | null> = {
    [A_RDP]: mode === 'auto' ? null : mode,
    [A_RDP_PORT]: port === RDP_DEFAULT_PORT ? null : String(port),
  };
  if (consoleDefaults !== undefined) annotations[A_RDP_DEFAULTS] = consoleDefaults;
  return { metadata: { annotations } };
}
