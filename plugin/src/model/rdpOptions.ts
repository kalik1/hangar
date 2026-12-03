/*
 * The remote desktop console's options (spec #46, "VM configuration"):
 * each is on or off, with a built-in default, the VM's default (the
 * annotation hangar.magesgate.com/rdp-defaults, edited in Configure →
 * Remote desktop (RDP)) and the user's choice in the console (kept in
 * this browser per cluster, namespace and VM: console/rdp/settings.ts).
 * The effective value is the user's, else the VM's, else the built-in one.
 *
 * RDP_OPTIONS is the one list: the console's settings menu and the
 * Configure section draw from it, and a change to an option that applies
 * "next-connection" (negotiated when the session opens) asks to reconnect.
 */

export type RdpOptionApplies =
  /** A running session follows the change at once. */
  | 'now'
  /** Negotiated when a session opens: the change takes effect at the next connection. */
  | 'next-connection';

export interface RdpOptionSpec {
  /** The value when neither the VM nor the user says otherwise. */
  default: boolean;
  applies: RdpOptionApplies;
  /** Its name in the console's settings menu and in Configure. */
  label: string;
  /** One line about it. */
  help: string;
  /**
   * The console does it: the settings menu and Configure show it. An
   * option not offered yet still has its effective value (the VM may set
   * it); its ticket turns this on where it implements it.
   */
  offered: boolean;
}

export const RDP_OPTIONS = {
  // #54
  autoResolution: {
    default: true,
    applies: 'now',
    label: 'Automatic resolution',
    help: 'The desktop follows the size of the console window and the scale of this screen.',
    offered: true,
  },
  h264: {
    default: true,
    applies: 'next-connection',
    label: 'H.264 video',
    help: 'A sharper picture with less bandwidth, where this browser decodes H.264.',
    offered: true,
  },
  // #56
  relativeMouse: {
    default: true,
    applies: 'next-connection',
    label: 'Relative mouse',
    help: 'A captured mouse turns the camera of 3D applications and games, on guests that support it (Windows 11 24H2 and later).',
    offered: true,
  },
  // #59
  audio: {
    default: true,
    applies: 'next-connection',
    label: 'Sound',
    help: "The VM's sound plays in this browser (about 1.4 Mbit/s while it plays).",
    offered: true,
  },
  // #60
  fileTransfer: {
    default: true,
    applies: 'next-connection',
    label: 'File transfer',
    help: 'Copy files and folders to and from the VM, up to 2 GB each.',
    offered: true,
  },
  // #62
  printer: {
    default: true,
    applies: 'next-connection',
    label: 'Printer',
    help: 'A “Hangar (browser)” printer in the VM; each print job comes here as a PDF, up to 128 MiB.',
    offered: true,
  },
  // #61
  sharedFolder: {
    default: false,
    applies: 'next-connection',
    label: 'Shared folder',
    help: 'Share a folder of this computer with the VM, as a drive (Chrome and Edge).',
    offered: true,
  },
  // #55
  captureFullscreen: {
    default: true,
    applies: 'now',
    label: 'Capture the mouse in fullscreen',
    help: 'Capture mouse also makes the console fullscreen.',
    offered: true,
  },
} satisfies Record<string, RdpOptionSpec>;

export type RdpOption = keyof typeof RDP_OPTIONS;

/** Every option's value. */
export type RdpConsoleSettings = Record<RdpOption, boolean>;

/** Where an effective value comes from. */
export type RdpSettingSource = 'built-in' | 'vm' | 'user';

/** The options, in the order the settings menu and Configure show them. */
export const RDP_OPTION_KEYS = Object.keys(RDP_OPTIONS) as RdpOption[];

const isOption = (k: string): k is RdpOption => Object.prototype.hasOwnProperty.call(RDP_OPTIONS, k);

/** The built-in defaults. */
export function builtInRdpSettings(): RdpConsoleSettings {
  return Object.fromEntries(RDP_OPTION_KEYS.map(k => [k, RDP_OPTIONS[k].default])) as RdpConsoleSettings;
}

export interface EffectiveRdpSettings {
  values: RdpConsoleSettings;
  from: Record<RdpOption, RdpSettingSource>;
}

/** The settings a console uses: the user's choices, else the VM's defaults, else the built-in ones. */
export function effectiveRdpSettings(
  vmDefaults: Partial<RdpConsoleSettings> | undefined,
  user: Partial<RdpConsoleSettings>
): EffectiveRdpSettings {
  const values = builtInRdpSettings();
  const from = Object.fromEntries(RDP_OPTION_KEYS.map(k => [k, 'built-in'])) as Record<RdpOption, RdpSettingSource>;
  for (const k of RDP_OPTION_KEYS) {
    if (typeof vmDefaults?.[k] === 'boolean') {
      values[k] = vmDefaults[k] as boolean;
      from[k] = 'vm';
    }
    if (typeof user[k] === 'boolean') {
      values[k] = user[k] as boolean;
      from[k] = 'user';
    }
  }
  return { values, from };
}

/** Options read from a JSON object (the VM's annotation, the user's choices in this browser). */
export interface RdpOptionValues {
  /** The known options set to true or false. */
  values: Partial<RdpConsoleSettings>;
  /** Keys this Hangar does not know (a later version's options): ignored, and kept on save. */
  rest: Record<string, unknown>;
  /** Known options with a value other than true or false: ignored. */
  ignored: RdpOption[];
  /** The text is not a JSON object: all of it is ignored. */
  problem?: 'not-an-object';
}

/** The options of a JSON object; anything else gives none. */
export function rdpOptionValues(o: unknown): RdpOptionValues {
  const out: RdpOptionValues = { values: {}, rest: {}, ignored: [] };
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return { ...out, problem: 'not-an-object' };
  for (const [k, v] of Object.entries(o)) {
    if (!isOption(k)) out.rest[k] = v;
    else if (typeof v === 'boolean') out.values[k] = v;
    else out.ignored.push(k);
  }
  return out;
}

/**
 * The VM's console defaults, from its rdp-defaults annotation: a JSON
 * object; unknown keys and values other than true or false are ignored.
 */
export function parseRdpDefaults(text: string | undefined): RdpOptionValues {
  if (!text?.trim()) return { values: {}, rest: {}, ignored: [] };
  try {
    return rdpOptionValues(JSON.parse(text));
  } catch {
    return { values: {}, rest: {}, ignored: [], problem: 'not-an-object' };
  }
}

/**
 * The user's choices after setting one option: a value the VM's defaults
 * give anyway is no choice (the user follows the VM again, also when its
 * defaults change later).
 */
export function chooseRdpOption(
  user: Partial<RdpConsoleSettings>,
  vmDefaults: Partial<RdpConsoleSettings> | undefined,
  key: RdpOption,
  value: boolean
): Partial<RdpConsoleSettings> {
  const next = { ...user };
  if (effectiveRdpSettings(vmDefaults, {}).values[key] === value) delete next[key];
  else next[key] = value;
  return next;
}

/**
 * The options a running session does not have as set now: negotiated
 * when it opened (applies 'next-connection') and changed since. None
 * without a session (`connectedWith` null).
 */
export function reconnectNeeded(connectedWith: RdpConsoleSettings | null, now: RdpConsoleSettings): RdpOption[] {
  if (!connectedWith) return [];
  return RDP_OPTION_KEYS.filter(k => RDP_OPTIONS[k].applies === 'next-connection' && connectedWith[k] !== now[k]);
}

/**
 * The rdp-defaults annotation for the VM's defaults: the options that
 * differ from the built-in defaults, then the keys this Hangar does not
 * know, as they were; null (no annotation) when that is nothing.
 */
export function rdpDefaultsText(vmLevel: RdpConsoleSettings, rest: Record<string, unknown>): string | null {
  const o: Record<string, unknown> = {};
  for (const k of RDP_OPTION_KEYS) if (vmLevel[k] !== RDP_OPTIONS[k].default) o[k] = vmLevel[k];
  for (const [k, v] of Object.entries(rest)) if (!isOption(k)) o[k] = v;
  return Object.keys(o).length ? JSON.stringify(o) : null;
}
