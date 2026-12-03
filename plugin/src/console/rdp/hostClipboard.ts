/*
 * This computer's clipboard, as the browser lets Hangar use it.
 *
 * Reading: a paste (Ctrl+V) brings the clipboard in a paste event, in every
 * browser and on plain http, with no permission: text, HTML and files
 * (a screenshot or a copied picture is a PNG file). The Clipboard API's
 * read() needs a permission (Chromium) or a click on the browser's own Paste
 * button (Firefox, Safari): Hangar does not use it; IronRDP's watch does in
 * Chromium (clipboardChannel.ts).
 *
 * Writing: the Clipboard API (https) writes text, HTML and PNG pictures in
 * one item; Chromium needs only the focus, Firefox and Safari a key press
 * or click just before. On plain http only a copy command, within a key
 * press or click, with text and HTML.
 */

import { copyWithCommand } from '../ClipboardTray';
import { ClipboardAccess, ClipContent, htmlText, isEmpty, MIME_HTML, MIME_PNG, MIME_TEXT } from './clipboard';

type ClipboardItemClass = {
  new (items: Record<string, Blob>): unknown;
  supports?: (type: string) => boolean;
};

const clipboardItem = (): ClipboardItemClass | undefined =>
  typeof window !== 'undefined' ? ((window as any).ClipboardItem as ClipboardItemClass | undefined) : undefined;

const secure = () => typeof window !== 'undefined' && !!window.isSecureContext;

/** What the browser allows, without the permission to see the clipboard (readPermission). */
export function clipboardAccess(read: ClipboardAccess['read'] = 'unsupported'): ClipboardAccess {
  const api = secure() ? navigator.clipboard : undefined;
  const Item = clipboardItem();
  const richWrite = !!api?.write && !!Item && (!Item.supports || Item.supports(MIME_PNG));
  return { secure: !!api, richWrite, read };
}

/**
 * The permission to see the clipboard ("clipboard-read", Chromium) and its
 * changes; 'unsupported' where the browser has none (Firefox, Safari).
 * Returns a function that stops listening.
 */
export function readPermission(onState: (state: ClipboardAccess['read']) => void): () => void {
  let stopped = false;
  let status: PermissionStatus | null = null;
  const report = () => {
    if (!stopped && status) onState(status.state as ClipboardAccess['read']);
  };
  const query = navigator.permissions?.query;
  if (!query) {
    onState('unsupported');
    return () => undefined;
  }
  navigator.permissions.query({ name: 'clipboard-read' as PermissionName }).then(
    s => {
      status = s;
      if (stopped) return;
      s.addEventListener('change', report);
      report();
    },
    () => {
      if (!stopped) onState('unsupported');
    }
  );
  return () => {
    stopped = true;
    status?.removeEventListener('change', report);
  };
}

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer));
    r.onerror = () => reject(r.error);
    r.readAsArrayBuffer(blob);
  });
}

/**
 * The content of a paste event: text, HTML and a PNG picture. Other files
 * (a photo copied in the file manager) are file transfers, not the
 * clipboard's content: left out.
 */
export async function pastedContent(dt: DataTransfer | null | undefined): Promise<ClipContent | null> {
  if (!dt) return null;
  const out: ClipContent = {};
  const text = dt.getData(MIME_TEXT);
  const html = dt.getData(MIME_HTML);
  if (text) out.text = text;
  if (html) out.html = html;
  const picture = Array.from(dt.files ?? []).find(f => f.type === MIME_PNG);
  if (picture) {
    try {
      out.png = await bytesOf(picture);
    } catch {
      /* unreadable: the rest goes */
    }
  }
  return isEmpty(out) ? null : out;
}

/** The PNG picture of a paste, if any. */
export async function pastedPicture(dt: DataTransfer): Promise<Uint8Array | null> {
  return (await pastedContent(dt))?.png ?? null;
}

/**
 * Puts the content on this computer's clipboard; false when the browser
 * refused (no focus, no key press or click just before, plain http and a
 * picture alone).
 */
export async function copyToHost(content: ClipContent): Promise<boolean> {
  if (isEmpty(content)) return false;
  const text = content.text || (content.html ? htmlText(content.html) : '');
  const api = secure() ? navigator.clipboard : undefined;
  const Item = clipboardItem();
  if (api?.write && Item) {
    const can = (type: string) => !Item.supports || Item.supports(type);
    const record: Record<string, Blob> = {};
    if (text && can(MIME_TEXT)) record[MIME_TEXT] = new Blob([text], { type: MIME_TEXT });
    if (content.html && can(MIME_HTML)) record[MIME_HTML] = new Blob([content.html], { type: MIME_HTML });
    if (content.png?.length && can(MIME_PNG)) record[MIME_PNG] = new Blob([content.png as BlobPart], { type: MIME_PNG });
    if (Object.keys(record).length) {
      try {
        await api.write([new Item(record) as ClipboardItem]);
        return true;
      } catch {
        /* refused: the copy command may still work within a key press */
      }
    }
  } else if (api?.writeText && text) {
    try {
      await api.writeText(text);
      return true;
    } catch {
      /* refused */
    }
  }
  return !!text && copyWithCommand(text, content.html);
}
