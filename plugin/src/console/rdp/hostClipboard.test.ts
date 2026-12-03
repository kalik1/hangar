import { afterEach, describe, expect, it, vi } from 'vitest';
import { clipboardAccess, copyToHost,pastedContent, readPermission } from './hostClipboard';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);

/** A paste event's clipboardData, as browsers fill it. */
function pasteData(types: Record<string, string>, files: File[] = []) {
  return { getData: (t: string) => types[t] ?? '', files } as unknown as DataTransfer;
}

const original = {
  clipboard: Object.getOwnPropertyDescriptor(navigator, 'clipboard'),
  permissions: Object.getOwnPropertyDescriptor(navigator, 'permissions'),
  secure: Object.getOwnPropertyDescriptor(window, 'isSecureContext'),
  item: (window as any).ClipboardItem,
};

function browser({
  secure = true,
  clipboard,
  item,
  permissions,
}: {
  secure?: boolean;
  clipboard?: object;
  item?: unknown;
  permissions?: object;
}) {
  Object.defineProperty(window, 'isSecureContext', { value: secure, configurable: true });
  Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
  Object.defineProperty(navigator, 'permissions', { value: permissions, configurable: true });
  (window as any).ClipboardItem = item;
}

afterEach(() => {
  for (const [obj, key, d] of [
    [navigator, 'clipboard', original.clipboard],
    [navigator, 'permissions', original.permissions],
    [window, 'isSecureContext', original.secure],
  ] as const) {
    if (d) Object.defineProperty(obj, key, d);
    else delete (obj as any)[key];
  }
  (window as any).ClipboardItem = original.item;
  delete (document as any).execCommand;
  vi.restoreAllMocks();
});

/** The browser's ClipboardItem, keeping what it was given. */
class FakeItem {
  static supports = (t: string) => ['text/plain', 'text/html', 'image/png'].includes(t);
  constructor(public record: Record<string, Blob>) {}
}

function textOf(b: Blob): Promise<string> {
  return new Promise(resolve => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.readAsText(b);
  });
}

/** jsdom has no document.execCommand: the copy command as the browser runs it. */
function copyCommand(impl: () => boolean) {
  Object.defineProperty(document, 'execCommand', { value: vi.fn(impl), configurable: true, writable: true });
}

describe("a paste on this computer's clipboard", () => {
  it('brings text, formatted text and a PNG picture', async () => {
    const shot = new File([PNG], 'image.png', { type: 'image/png' });
    const c = await pastedContent(pasteData({ 'text/plain': 'Hi', 'text/html': '<b>Hi</b>' }, [shot]));
    expect(c).toEqual({ text: 'Hi', html: '<b>Hi</b>', png: PNG });
  });

  it('leaves out other files (they are file transfers, not the clipboard)', async () => {
    const photo = new File([Uint8Array.from([0xff, 0xd8])], 'photo.jpg', { type: 'image/jpeg' });
    expect(await pastedContent(pasteData({}, [photo]))).toBeNull();
    expect(await pastedContent(pasteData({ 'text/plain': 'C:\\photo.jpg' }, [photo]))).toEqual({ text: 'C:\\photo.jpg' });
    expect(await pastedContent(null)).toBeNull();
  });
});

describe("writing this computer's clipboard", () => {
  it('with the Clipboard API: text, formatted text and the picture in one item', async () => {
    const write = vi.fn(async () => undefined);
    browser({ clipboard: { write, writeText: vi.fn() }, item: FakeItem });
    expect(await copyToHost({ html: '<p>Hello <b>you</b></p>', png: PNG })).toBe(true);
    const [[[item]]] = write.mock.calls as unknown as [[[FakeItem]]];
    expect(Object.keys(item.record).sort()).toEqual(['image/png', 'text/html', 'text/plain']);
    expect(await textOf(item.record['text/plain'])).toBe('Hello you');
    expect(item.record['image/png'].type).toBe('image/png');
  });

  it('leaves out the formats the browser cannot write', async () => {
    const write = vi.fn(async () => undefined);
    class TextOnlyItem extends FakeItem {
      static supports = (t: string) => t === 'text/plain';
    }
    browser({ clipboard: { write }, item: TextOnlyItem });
    expect(await copyToHost({ text: 'a', html: '<b>a</b>', png: PNG })).toBe(true);
    const [[[item]]] = write.mock.calls as unknown as [[[FakeItem]]];
    expect(Object.keys(item.record)).toEqual(['text/plain']);
    // A picture alone: nothing this browser can write.
    expect(await copyToHost({ png: PNG })).toBe(false);
  });

  it('says so when the browser refuses (no key press or click, no focus)', async () => {
    browser({
      clipboard: { write: vi.fn(async () => Promise.reject(new DOMException('no', 'NotAllowedError'))) },
      item: FakeItem,
    });
    copyCommand(() => false);
    expect(await copyToHost({ text: 'x' })).toBe(false);
  });

  it('on plain http: text and formatted text through a copy command, pictures not at all', async () => {
    browser({ secure: false, clipboard: undefined });
    const set: Record<string, string> = {};
    copyCommand(() => {
      const e = new Event('copy', { cancelable: true }) as ClipboardEvent;
      Object.defineProperty(e, 'clipboardData', { value: { setData: (t: string, v: string) => (set[t] = v) } });
      document.dispatchEvent(e);
      return true;
    });
    expect(await copyToHost({ text: 'a', html: '<b>a</b>', png: PNG })).toBe(true);
    expect(set).toEqual({ 'text/plain': 'a', 'text/html': '<b>a</b>' });
    expect(await copyToHost({ png: PNG })).toBe(false);
  });
});

describe('what the browser allows', () => {
  it('Chromium on https: the Clipboard API with pictures, and a permission to see the clipboard', async () => {
    const status = { state: 'prompt', addEventListener: vi.fn(), removeEventListener: vi.fn() };
    browser({
      clipboard: { read: vi.fn(), write: vi.fn() },
      item: FakeItem,
      permissions: { query: vi.fn(async () => status) },
    });
    expect(clipboardAccess()).toEqual({ secure: true, richWrite: true, read: 'unsupported' });
    const seen: string[] = [];
    const stop = readPermission(s => seen.push(s));
    await vi.waitFor(() => expect(seen).toEqual(['prompt']));
    // The user answers the browser's question.
    status.state = 'granted';
    (status.addEventListener.mock.calls[0][1] as () => void)();
    expect(seen).toEqual(['prompt', 'granted']);
    stop();
    expect(status.removeEventListener).toHaveBeenCalled();
  });

  it('Firefox and Safari have no such permission; plain http has no Clipboard API', async () => {
    browser({
      clipboard: { read: vi.fn(), write: vi.fn() },
      item: FakeItem,
      permissions: { query: vi.fn(async () => Promise.reject(new TypeError('clipboard-read is not a permission'))) },
    });
    const seen: string[] = [];
    readPermission(s => seen.push(s));
    await vi.waitFor(() => expect(seen).toEqual(['unsupported']));

    browser({ secure: false, clipboard: undefined });
    expect(clipboardAccess()).toEqual({ secure: false, richWrite: false, read: 'unsupported' });
  });
});
