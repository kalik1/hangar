/*
 * The remote desktop's clipboard, the parts without a browser or IronRDP:
 * what a clipboard holds (text, formatted text, a picture), how it maps to
 * IronRDP's form, and what the console decides from it.
 *
 * RDP's clipboard channel carries text (CF_UNICODETEXT), HTML ("HTML
 * Format") and pictures (CF_DIBV5, PNG); IronRDP converts them to and from
 * the browser's MIME types text/plain, text/html and image/png.
 */

export const MIME_TEXT = 'text/plain';
export const MIME_HTML = 'text/html';
export const MIME_PNG = 'image/png';

/** What a clipboard holds, as far as it goes between this computer and the VM. */
export interface ClipContent {
  text?: string;
  /** Formatted text, as HTML. */
  html?: string;
  /** A picture, as PNG. */
  png?: Uint8Array;
}

/** IronRDP's ClipboardData, as far as Hangar reads it. */
export interface IronClipboardData {
  items(): { mimeType(): string; value(): string | Uint8Array }[];
}

/** The content of IronRDP's ClipboardData; null when it holds nothing Hangar shares. */
export function fromIronClipboard(data: IronClipboardData): ClipContent | null {
  const out: ClipContent = {};
  for (const item of data.items()) {
    const mime = item.mimeType();
    const value = item.value();
    if (mime === MIME_TEXT && typeof value === 'string' && out.text === undefined) out.text = value;
    else if (mime === MIME_HTML && typeof value === 'string' && out.html === undefined) out.html = value;
    else if (mime === MIME_PNG && value instanceof Uint8Array && out.png === undefined) out.png = value;
  }
  return isEmpty(out) ? null : out;
}

export function isEmpty(c: ClipContent | null | undefined): boolean {
  return !c || (!c.text && !c.html && !(c.png && c.png.length));
}

/** IronRDP's ClipboardData while it is filled. */
export interface IronClipboardBuilder {
  addText(mime: string, text: string): void;
  addBinary(mime: string, bytes: Uint8Array): void;
}

/**
 * Fills IronRDP's ClipboardData with the content. Formatted text always
 * goes with plain text: IronRDP offers the VM CF_UNICODETEXT with HTML and
 * answers it from text/plain.
 */
export function toIronClipboard(c: ClipContent | null, data: IronClipboardBuilder): void {
  if (isEmpty(c)) return;
  const text = c!.text || (c!.html ? htmlText(c!.html) : '');
  if (text) data.addText(MIME_TEXT, text);
  if (c!.html) data.addText(MIME_HTML, c!.html);
  if (c!.png && c!.png.length) data.addBinary(MIME_PNG, c!.png);
}

/** The text of an HTML fragment, without scripts and styles. */
export function htmlText(html: string): string {
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script, style, template, head').forEach(n => n.remove());
    return (doc.body?.textContent ?? '').trim();
  }
  return html
    .replace(/<(script|style|template|head)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, '\u00a0')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

/** The same content: text, formatted text and picture alike. */
export function sameContent(a: ClipContent | null | undefined, b: ClipContent | null | undefined): boolean {
  if (isEmpty(a) || isEmpty(b)) return isEmpty(a) && isEmpty(b);
  return (a!.text || '') === (b!.text || '') && (a!.html || '') === (b!.html || '') && sameBytes(a!.png, b!.png);
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (!a?.length || !b?.length) return !a?.length && !b?.length;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const lines = (s: string) => s.replace(/\r\n?/g, '\n');

/**
 * What the browser gives back after Hangar wrote content: its own line ends
 * and HTML, and a re-encoded picture. The text decides; without text, a
 * picture for a picture.
 */
function readBack(read: ClipContent, wrote: ClipContent): boolean {
  if (wrote.text) return !!read.text && lines(read.text) === lines(wrote.text);
  return !!wrote.png?.length && !!read.png?.length && !read.text;
}

/** How long after Hangar wrote this computer's clipboard IronRDP's watch reads it back. */
export const ECHO_MS = 1500;

/**
 * The clipboard between this computer and the VM, for one console (across
 * its sessions).
 */
export interface ClipboardState {
  /**
   * RDP's clipboard channel: closed (no session), waiting (the session is
   * up, the VM has not opened its clipboard yet), open.
   */
  channel: 'closed' | 'waiting' | 'open';
  /** What the VM copied last; onHost once it is on this computer's clipboard. */
  vm: { content: ClipContent; at: number; unseen: boolean; onHost: boolean } | null;
  /** This computer's clipboard as Hangar last saw it: sent to the VM, or written from it. */
  host: ClipContent | null;
  /** Which side copied last: what a new session announces to the VM. */
  latest: 'vm' | 'host' | null;
  /** Written on this computer from the VM: IronRDP's watch reads it back once, until then. */
  echo: { content: ClipContent; until: number } | null;
  /**
   * Files sent from this computer (fileTransfer.ts) are on the VM's
   * clipboard and not copied yet: any other content Hangar put there would
   * replace them, so nothing goes until they are.
   */
  files: boolean;
}

export const CLIPBOARD_START: ClipboardState = { channel: 'closed', vm: null, host: null, latest: null, echo: null, files: false };

export type ClipEvent =
  /** A connection starts. */
  | { type: 'session' }
  /** The VM opened its clipboard (it asks for this computer's). */
  | { type: 'channel-open' }
  | { type: 'ended' }
  | { type: 'vm-copied'; content: ClipContent; at: number }
  /** What the VM copied is on this computer's clipboard. */
  | { type: 'host-written'; content: ClipContent; at: number }
  /** This computer's clipboard went to the VM. */
  | { type: 'host-sent'; content: ClipContent }
  /** IronRDP's watch read back what Hangar wrote on this computer's clipboard. */
  | { type: 'read-back'; content: ClipContent }
  /** The Clipboard panel showed what the VM copied. */
  | { type: 'seen' }
  /** Files from this computer went on the VM's clipboard. */
  | { type: 'files-offered' }
  /** They were copied, given up or withdrawn. */
  | { type: 'files-done' }
  /** A paste while the files were on the VM's clipboard: what this computer's clipboard held then is older than them. */
  | { type: 'host-seen'; content: ClipContent };

export function clipboardReducer(s: ClipboardState, e: ClipEvent): ClipboardState {
  switch (e.type) {
    case 'session':
      return { ...s, channel: 'waiting', echo: null, files: false };
    case 'channel-open':
      return s.channel === 'closed' ? s : { ...s, channel: 'open' };
    case 'ended':
      return { ...s, channel: 'closed', echo: null, files: false };
    case 'vm-copied':
      return { ...s, vm: { content: e.content, at: e.at, unseen: true, onHost: false }, latest: 'vm', files: false };
    case 'host-written':
      return {
        ...s,
        host: e.content,
        vm: s.vm && sameContent(s.vm.content, e.content) ? { ...s.vm, unseen: false, onHost: true } : s.vm,
        echo: { content: e.content, until: e.at + ECHO_MS },
      };
    case 'host-sent':
      return { ...s, host: e.content, latest: 'host', echo: null };
    case 'read-back':
      return { ...s, host: e.content, echo: null };
    case 'seen':
      return s.vm?.unseen ? { ...s, vm: { ...s.vm, unseen: false } } : s;
    case 'files-offered':
      return { ...s, files: true };
    case 'files-done':
      return s.files ? { ...s, files: false } : s;
    case 'host-seen':
      return { ...s, host: e.content };
  }
}

/**
 * A paste in the console sends this computer's clipboard when it changed
 * since Hangar last saw it, and not while files from this computer wait on
 * the VM's clipboard (the VM pastes those).
 */
export function shouldSend(s: ClipboardState, content: ClipContent | null): boolean {
  return !s.files && !isEmpty(content) && !sameContent(content, s.host);
}

/**
 * What the VM gets when it opens its clipboard: the newest of either side,
 * or nothing (an empty clipboard). Files from this computer were on the
 * clipboard it had before: they are gone with it.
 */
export function announced(s: ClipboardState): ClipContent | null {
  if (s.files) return null;
  if (s.latest === 'vm') return s.vm?.content ?? null;
  if (s.latest === 'host') return s.host;
  return null;
}

/**
 * IronRDP's own watch of this computer's clipboard (it runs in Chromium on
 * https, with the clipboard permission) read new content: it goes to the
 * VM, unless it is what Hangar just wrote there from the VM, read back.
 * The event records it either way. While files from this computer are on
 * the VM's clipboard it waits (no event).
 */
export function watchRead(s: ClipboardState, read: ClipContent, now: number): { forward: boolean; event: ClipEvent | null } {
  // Not over files from this computer; the first paste after them sends it.
  if (s.files) return { forward: false, event: null };
  const echo = !!s.echo && now <= s.echo.until && readBack(read, s.echo.content);
  if (echo) return { forward: false, event: { type: 'read-back', content: read } };
  return { forward: true, event: { type: 'host-sent', content: read } };
}

/** What the browser lets Hangar do with this computer's clipboard. */
export interface ClipboardAccess {
  /** https (or localhost): the browser has its Clipboard API. */
  secure: boolean;
  /** It writes formatted text and pictures (navigator.clipboard.write), not only text. */
  richWrite: boolean;
  /**
   * The permission to see the clipboard, where the browser has one
   * (Chromium). With it IronRDP watches this computer's clipboard and gives
   * the VM what is copied at once.
   */
  read: 'granted' | 'prompt' | 'denied' | 'unsupported';
}

export interface ClipboardStatus {
  tone: 'on' | 'standby' | 'off';
  title: string;
  help: string;
  /** The toolbar button's tooltip. */
  tooltip: string;
  /** The VM's clipboard can be reached. */
  shared: boolean;
}

const BOTH_WAYS = "What you copy on this computer is on the VM's clipboard, and what the VM copies is on this computer's: text, formatted text and pictures.";
const PASTE = "Ctrl+V in the console pastes this computer's clipboard in the VM: text, formatted text and pictures.";
const PASTE_ONLY = "What you copy here reaches the VM with Ctrl+V in the console, not the VM's own Paste menu.";

const FILES_HELD = "Files from this computer are on the VM's clipboard until they are pasted in a folder there: until then Ctrl+V in the console pastes them.";

/**
 * The clipboard's state, said in the toolbar and the Clipboard panel;
 * filesHeld: files from this computer wait on the VM's clipboard.
 */
export function clipboardStatus(channel: ClipboardState['channel'], access: ClipboardAccess, filesHeld = false): ClipboardStatus {
  const status = channelStatus(channel, access);
  return filesHeld && status.shared ? { ...status, help: `${FILES_HELD} ${status.help}` } : status;
}

function channelStatus(channel: ClipboardState['channel'], access: ClipboardAccess): ClipboardStatus {
  if (channel === 'closed') {
    return {
      tone: 'off',
      title: 'Clipboard shared while connected',
      help: "The VM's clipboard is shared with this computer while the remote desktop is connected.",
      tooltip: 'Clipboard: shared while connected',
      shared: false,
    };
  }
  if (channel === 'waiting') {
    return {
      tone: 'standby',
      title: "Waiting for the VM's clipboard",
      help: 'The VM opens its clipboard once signed in. If it stays closed, the VM does not share it: in Windows, the policy "Do not allow Clipboard redirection" (Remote Desktop Session Host, Device and Resource Redirection) is on.',
      tooltip: "Waiting for the VM's clipboard",
      shared: false,
    };
  }
  const open = { tone: 'on' as const, title: 'Clipboard shared with the VM', shared: true };
  if (!access.secure) {
    return {
      ...open,
      help: `${PASTE} On plain http the browser lets Hangar write your clipboard only right after Ctrl+C in the console, and text only: Save picture keeps a picture the VM copied. ${PASTE_ONLY}`,
      tooltip: 'Clipboard shared with the VM: Ctrl+V pastes, what the VM copies shows here',
    };
  }
  const pictures = access.richWrite ? '' : ' This browser writes text only: Save picture keeps a picture the VM copied.';
  switch (access.read) {
    case 'granted':
      return { ...open, help: BOTH_WAYS + pictures, tooltip: 'Clipboard shared with the VM, both ways' };
    case 'prompt':
      return {
        ...open,
        help: `${PASTE} What the VM copies is on this computer's clipboard.${pictures} If the browser asks to let Hangar see your clipboard, allow it: what you copy here then reaches the VM at once.`,
        tooltip: 'Clipboard shared with the VM: Ctrl+V pastes, what the VM copies shows here',
      };
    case 'denied':
      return {
        ...open,
        help: `${PASTE} What the VM copies is on this computer's clipboard.${pictures} The browser does not let Hangar see your clipboard (site settings, Clipboard). ${PASTE_ONLY}`,
        tooltip: 'Clipboard shared with the VM: Ctrl+V pastes, what the VM copies shows here',
      };
    default:
      return {
        ...open,
        help: `${PASTE} This browser lets Hangar write your clipboard only right after a key press or click: what the VM copies with Ctrl+C in the console lands on this computer's clipboard, the rest waits here.${pictures} ${PASTE_ONLY}`,
        tooltip: 'Clipboard shared with the VM: Ctrl+V pastes, what the VM copies shows here',
      };
  }
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A PNG picture's size, from its header; null when it is not a PNG. */
export function pngSize(png: Uint8Array): { width: number; height: number } | null {
  if (png.length < 24 || PNG_SIGNATURE.some((b, i) => png[i] !== b)) return null;
  if (String.fromCharCode(png[12], png[13], png[14], png[15]) !== 'IHDR') return null;
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}

/** What the content is, for a sentence: "text", "formatted text", "a picture", "text and a picture". */
export function contentWords(c: ClipContent): string {
  const words = c.html ? 'formatted text' : c.text ? 'text' : '';
  if (!c.png?.length) return words;
  return words ? `${words} and a picture` : 'a picture';
}

/** What the content is, in a few words: "Text", "Formatted text and a picture, 1920×1080". */
export function describeContent(c: ClipContent): string {
  const words = c.html ? 'Formatted text' : c.text ? 'Text' : '';
  if (!c.png?.length) return words;
  const size = pngSize(c.png);
  const picture = `${words ? `${words} and a picture` : 'Picture'}`;
  return size ? `${picture}, ${size.width}×${size.height}` : picture;
}

/** A key going down or up in the VM, by scan code (IronRDP's form: 0xE0xx for extended keys). */
export interface KeyStroke {
  scancode: number;
  down: boolean;
}

const SCANCODES: Record<string, number> = {
  ControlLeft: 0x1d,
  ControlRight: 0xe01d,
  ShiftLeft: 0x2a,
  ShiftRight: 0x36,
  KeyV: 0x2f,
  Insert: 0xe052,
};

/**
 * The paste shortcut for the VM once its clipboard holds this computer's
 * (Ctrl+V, Ctrl+Shift+V, Shift+Insert). The console kept the key itself
 * (V, Insert) from IronRDP; the modifiers went to the VM as the user
 * pressed them. So the VM gets the key, then the release of the modifiers
 * the user let go meanwhile (IronRDP did not see that: the keyboard was on
 * the paste field). A modifier the console did not see go down (held:
 * by key code) is pressed around the key.
 */
export function pasteKeys(p: {
  key: 'KeyV' | 'Insert';
  /** The modifiers held when the shortcut was pressed. */
  held: string[];
  /** Those still held now. */
  stillHeld: string[];
  ctrl: boolean;
  shift: boolean;
}): KeyStroke[] {
  const known = (code: string) => code in SCANCODES;
  const held = p.held.filter(known);
  const missing = [
    ...(p.ctrl && !held.some(c => c.startsWith('Control')) ? ['ControlLeft'] : []),
    ...(p.shift && !held.some(c => c.startsWith('Shift')) ? ['ShiftLeft'] : []),
  ];
  const key = SCANCODES[p.key];
  const released = held.filter(c => !p.stillHeld.includes(c));
  return [
    ...missing.map(c => ({ scancode: SCANCODES[c], down: true })),
    { scancode: key, down: true },
    { scancode: key, down: false },
    ...[...missing].reverse().map(c => ({ scancode: SCANCODES[c], down: false })),
    ...released.map(c => ({ scancode: SCANCODES[c], down: false })),
  ];
}
