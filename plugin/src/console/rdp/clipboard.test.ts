import { describe, expect, it } from 'vitest';
import {
  announced,
  CLIPBOARD_START,
  ClipboardAccess,
  clipboardReducer,
  ClipboardState,
  clipboardStatus,
  ClipEvent,
  contentWords,
  describeContent,
  fromIronClipboard,
  pasteKeys,
  pngSize,
  shouldSend,
  toIronClipboard,
  watchRead,
} from './clipboard';

/** IronRDP's ClipboardData as its JS side sees it. */
function ironData(items: [string, string | Uint8Array][]) {
  return { items: () => items.map(([mime, value]) => ({ mimeType: () => mime, value: () => value })) };
}

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("the clipboard's content in IronRDP's form", () => {
  it("is text, formatted text and a picture; other formats are dropped", () => {
    expect(
      fromIronClipboard(
        ironData([
          ['text/plain', 'Hello'],
          ['text/html', '<b>Hello</b>'],
          ['image/png', PNG],
          ['text/rtf', '{\\rtf1 Hello}'],
        ])
      )
    ).toEqual({ text: 'Hello', html: '<b>Hello</b>', png: PNG });
  });

  it('is nothing when none of its formats is one Hangar shares', () => {
    expect(fromIronClipboard(ironData([['text/rtf', '{\\rtf1}']]))).toBeNull();
    expect(fromIronClipboard(ironData([]))).toBeNull();
    // A value of the wrong kind is not taken for the format.
    expect(fromIronClipboard(ironData([['image/png', 'not bytes'], ['text/plain', PNG]]))).toBeNull();
  });
});

/** IronRDP's ClipboardData being filled, recording each item. */
function ironBuilder() {
  const items: [string, string | Uint8Array][] = [];
  return {
    items,
    addText: (mime: string, text: string) => items.push([mime, text]),
    addBinary: (mime: string, bytes: Uint8Array) => items.push([mime, bytes]),
  };
}

describe("the clipboard's content for the VM", () => {
  it('goes as text, formatted text and a picture', () => {
    const b = ironBuilder();
    toIronClipboard({ text: 'Hello', html: '<b>Hello</b>', png: PNG }, b);
    expect(b.items).toEqual([
      ['text/plain', 'Hello'],
      ['text/html', '<b>Hello</b>'],
      ['image/png', PNG],
    ]);
  });

  it('formatted text always goes with its plain text: IronRDP offers the VM both', () => {
    const b = ironBuilder();
    toIronClipboard({ html: '<meta charset="utf-8"><p>Total:&nbsp;<b>42</b> &amp; more</p><script>x()</script>' }, b);
    expect(b.items).toEqual([
      ['text/plain', 'Total:\u00a042 & more'],
      ['text/html', '<meta charset="utf-8"><p>Total:&nbsp;<b>42</b> &amp; more</p><script>x()</script>'],
    ]);
  });

  it('an empty clipboard goes as nothing', () => {
    const b = ironBuilder();
    toIronClipboard(null, b);
    toIronClipboard({ text: '' }, b);
    expect(b.items).toEqual([]);
  });
});

const run = (events: ClipEvent[], from: ClipboardState = CLIPBOARD_START) => events.reduce(clipboardReducer, from);
const SHOT = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

describe('the clipboard between this computer and the VM', () => {
  it("opens with each session: waiting for the VM's clipboard, then open; closed when it ends", () => {
    expect(run([]).channel).toBe('closed');
    expect(run([{ type: 'session' }]).channel).toBe('waiting');
    expect(run([{ type: 'session' }, { type: 'channel-open' }]).channel).toBe('open');
    expect(run([{ type: 'session' }, { type: 'channel-open' }, { type: 'ended' }]).channel).toBe('closed');
  });

  it("a paste sends this computer's clipboard only when it changed since Hangar last saw it", () => {
    const s = run([{ type: 'host-sent', content: { text: 'one' } }]);
    expect(shouldSend(s, { text: 'one' })).toBe(false);
    expect(shouldSend(s, { text: 'two' })).toBe(true);
    expect(shouldSend(s, { text: 'one', png: SHOT })).toBe(true);
    // Nothing to send: the VM pastes its own clipboard.
    expect(shouldSend(s, null)).toBe(false);
    expect(shouldSend(s, { text: '' })).toBe(false);
    expect(shouldSend(CLIPBOARD_START, { png: SHOT })).toBe(true);
  });

  it('what the VM copies is new until the Clipboard panel opens, and kept across sessions', () => {
    let s = run([{ type: 'session' }, { type: 'vm-copied', content: { text: 'from the VM' }, at: 1000 }]);
    expect(s.vm).toEqual({ content: { text: 'from the VM' }, at: 1000, unseen: true, onHost: false });
    s = run([{ type: 'seen' }, { type: 'ended' }, { type: 'session' }], s);
    expect(s.vm).toEqual({ content: { text: 'from the VM' }, at: 1000, unseen: false, onHost: false });
  });

  it("once on this computer's clipboard, what the VM copied is not sent back by the next paste", () => {
    const s = run([
      { type: 'vm-copied', content: { text: 'from the VM' }, at: 1000 },
      { type: 'host-written', content: { text: 'from the VM' }, at: 1010 },
    ]);
    expect(s.vm?.unseen).toBe(false);
    expect(s.vm?.onHost).toBe(true);
    expect(shouldSend(s, { text: 'from the VM' })).toBe(false);
  });

  it('a new session announces the newest clipboard of either side, or an empty one', () => {
    expect(announced(CLIPBOARD_START)).toBeNull();
    const sent = run([{ type: 'host-sent', content: { text: 'pasted' } }]);
    expect(announced(sent)).toEqual({ text: 'pasted' });
    const copied = run([{ type: 'vm-copied', content: { png: SHOT }, at: 5 }], sent);
    expect(announced(copied)).toEqual({ png: SHOT });
    expect(announced(run([{ type: 'host-sent', content: { text: 'again' } }], copied))).toEqual({ text: 'again' });
  });
});

describe("IronRDP's own watch of this computer's clipboard (Chromium, with the permission)", () => {
  it('sends what changed on this computer', () => {
    const r = watchRead(run([{ type: 'host-sent', content: { text: 'old' } }]), { text: 'new' }, 2000);
    expect(r.forward).toBe(true);
    expect(r.event).toEqual({ type: 'host-sent', content: { text: 'new' } });
  });

  it('does not send back what Hangar just put there from the VM, read back once', () => {
    const vm = { text: 'line 1\nline 2', html: '<p>line 1</p><p>line 2</p>' };
    const s = run([
      { type: 'vm-copied', content: vm, at: 1000 },
      { type: 'host-written', content: vm, at: 1000 },
    ]);
    // The browser gives it back with its own line ends and its own HTML.
    const back = { text: 'line 1\r\nline 2', html: '<html><body><p>line 1</p><p>line 2</p></body></html>' };
    const r = watchRead(s, back, 1150);
    expect(r.forward).toBe(false);
    const after = run([r.event!], s);
    expect(shouldSend(after, back)).toBe(false);
    // Only once: the same text copied again later on this computer goes to the VM.
    expect(watchRead(after, { text: 'line 1\nline 2' }, 1300).forward).toBe(true);
  });

  it('a picture read back right after Hangar wrote one is the same picture, re-encoded by the browser', () => {
    const s = run([
      { type: 'vm-copied', content: { png: SHOT }, at: 1000 },
      { type: 'host-written', content: { png: SHOT }, at: 1000 },
    ]);
    expect(watchRead(s, { png: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 9]) }, 1100).forward).toBe(false);
    expect(watchRead(s, { text: 'something else' }, 1100).forward).toBe(true);
    // Later it is what the user copied.
    expect(watchRead(s, { png: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 9]) }, 4000).forward).toBe(true);
  });
});

describe("while files sent from this computer are on the VM's clipboard (File transfer)", () => {
  const offered = () =>
    run([{ type: 'session' }, { type: 'channel-open' }, { type: 'host-sent', content: { text: 'before' } }, { type: 'files-offered' }]);

  it('a paste in the console sends nothing, so the VM pastes the files; what it held counts as older than the files', () => {
    const s = offered();
    expect(s.files).toBe(true);
    expect(shouldSend(s, { text: 'copied before the files' })).toBe(false);
    const after = run([{ type: 'host-seen', content: { text: 'copied before the files' } }, { type: 'files-done' }], s);
    // Pasting the files again in the VM keeps working...
    expect(shouldSend(after, { text: 'copied before the files' })).toBe(false);
    // ...until something new is copied on this computer.
    expect(shouldSend(after, { text: 'copied after' })).toBe(true);
  });

  it("IronRDP's watch does not give the VM what is copied meanwhile; the first paste after the files does", () => {
    const s = offered();
    const r = watchRead(s, { text: 'copied meanwhile' }, 2000);
    expect(r.forward).toBe(false);
    const after = run([...(r.event ? [r.event] : []), { type: 'files-done' }], s);
    expect(shouldSend(after, { text: 'copied meanwhile' })).toBe(true);
  });

  it('ends when the files are copied or given up, when the VM copies something else, or with the session', () => {
    expect(run([{ type: 'files-done' }], offered()).files).toBe(false);
    expect(run([{ type: 'vm-copied', content: { text: 'x' }, at: 1 }], offered()).files).toBe(false);
    expect(run([{ type: 'ended' }], offered()).files).toBe(false);
    expect(run([{ type: 'files-done' }], CLIPBOARD_START)).toEqual(CLIPBOARD_START);
  });

  it('the VM opening its clipboard again meanwhile gets an empty one', () => {
    expect(announced(offered())).toBeNull();
  });

  it('the Clipboard panel says that Ctrl+V pastes the files for now', () => {
    const access: ClipboardAccess = { secure: true, richWrite: true, read: 'granted' };
    expect(clipboardStatus('open', access, true).help).toMatch(/^Files from this computer are on the VM's clipboard/);
    expect(clipboardStatus('open', access).help).not.toMatch(/Files/);
  });
});

describe("the clipboard's state in the toolbar and the Clipboard panel", () => {
  const chromium: ClipboardAccess = { secure: true, richWrite: true, read: 'granted' };

  it('is shared only while the VM has its clipboard open', () => {
    expect(clipboardStatus('closed', chromium)).toMatchObject({ tone: 'off', shared: false });
    const waiting = clipboardStatus('waiting', chromium);
    expect(waiting).toMatchObject({ tone: 'standby', shared: false, title: "Waiting for the VM's clipboard" });
    // Why it may stay closed: the VM's own policy.
    expect(waiting.help).toContain('Do not allow Clipboard redirection');
    expect(clipboardStatus('open', chromium)).toMatchObject({ tone: 'on', shared: true, title: 'Clipboard shared with the VM' });
  });

  it('with the permission to see the clipboard (Chromium), copy and paste work both ways on their own', () => {
    const s = clipboardStatus('open', chromium);
    expect(s.help).toContain('text, formatted text and pictures');
    expect(s.help).not.toContain('Ctrl+V');
  });

  it('says what the browser asks, and what works without the permission', () => {
    const prompt = clipboardStatus('open', { ...chromium, read: 'prompt' });
    expect(prompt.help).toContain('Ctrl+V in the console pastes');
    expect(prompt.help).toContain('If the browser asks to let Hangar see your clipboard, allow it');

    const denied = clipboardStatus('open', { ...chromium, read: 'denied' });
    expect(denied.help).toContain('Ctrl+V in the console pastes');
    expect(denied.help).toContain('The browser does not let Hangar see your clipboard');
    expect(denied.help).toContain("not the VM's own Paste menu");
  });

  it('Firefox and Safari write the clipboard only right after a key press or click', () => {
    const s = clipboardStatus('open', { secure: true, richWrite: true, read: 'unsupported' });
    expect(s.tone).toBe('on');
    expect(s.help).toContain('Ctrl+V in the console pastes');
    expect(s.help).toContain('only right after a key press or click');
  });

  it('on plain http the VM still gets text and pictures; it gives text back, pictures are saved as files', () => {
    const s = clipboardStatus('open', { secure: false, richWrite: false, read: 'unsupported' });
    expect(s.tone).toBe('on');
    expect(s.help).toContain('Ctrl+V in the console pastes');
    expect(s.help).toContain('plain http');
    expect(s.help).toContain('Save picture');
  });
});

/** The first bytes of a PNG: signature, then the IHDR chunk with width and height. */
function pngHeader(width: number, height: number) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const v = new DataView(b.buffer);
  v.setUint32(16, width);
  v.setUint32(20, height);
  return b;
}

describe('what the clipboard holds, in words', () => {
  it("reads a picture's size from its PNG header", () => {
    expect(pngSize(pngHeader(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    expect(pngSize(Uint8Array.from([1, 2, 3]))).toBeNull();
    expect(pngSize(new TextEncoder().encode('GIF89a and some more bytes to fill it up'))).toBeNull();
  });

  it('names text, formatted text and pictures', () => {
    expect(describeContent({ text: 'a' })).toBe('Text');
    expect(describeContent({ text: 'a', html: '<b>a</b>' })).toBe('Formatted text');
    expect(describeContent({ png: pngHeader(800, 600) })).toBe('Picture, 800×600');
    expect(describeContent({ text: 'a', html: '<img>', png: pngHeader(16, 16) })).toBe('Formatted text and a picture, 16×16');
    expect(describeContent({ png: Uint8Array.from([1]) })).toBe('Picture');
  });

  it('says it in a sentence', () => {
    expect(contentWords({ text: 'a' })).toBe('text');
    expect(contentWords({ text: 'a', html: '<b>a</b>' })).toBe('formatted text');
    expect(contentWords({ png: pngHeader(1, 1) })).toBe('a picture');
    expect(contentWords({ text: 'a', png: pngHeader(1, 1) })).toBe('text and a picture');
  });
});

describe('the paste shortcut, given to the VM once its clipboard is set', () => {
  const down = (scancode: number) => ({ scancode, down: true });
  const up = (scancode: number) => ({ scancode, down: false });

  it("presses only V while the user still holds Ctrl: the VM has Ctrl down from the user's own key", () => {
    expect(pasteKeys({ key: 'KeyV', held: ['ControlLeft'], stillHeld: ['ControlLeft'], ctrl: true, shift: false })).toEqual([
      down(0x2f),
      up(0x2f),
    ]);
  });

  it('lets go of the modifiers released while Hangar waited for the paste: the VM never saw them released', () => {
    expect(pasteKeys({ key: 'KeyV', held: ['ControlLeft'], stillHeld: [], ctrl: true, shift: false })).toEqual([
      down(0x2f),
      up(0x2f),
      up(0x1d),
    ]);
    expect(
      pasteKeys({ key: 'KeyV', held: ['ControlRight', 'ShiftLeft'], stillHeld: ['ControlRight'], ctrl: true, shift: true })
    ).toEqual([down(0x2f), up(0x2f), up(0x2a)]);
  });

  it('Shift+Insert presses Insert', () => {
    expect(pasteKeys({ key: 'Insert', held: ['ShiftRight'], stillHeld: ['ShiftRight'], ctrl: false, shift: true })).toEqual([
      down(0xe052),
      up(0xe052),
    ]);
  });

  it('a modifier the console did not see go down is pressed around the key', () => {
    expect(pasteKeys({ key: 'KeyV', held: [], stillHeld: [], ctrl: true, shift: false })).toEqual([
      down(0x1d),
      down(0x2f),
      up(0x2f),
      up(0x1d),
    ]);
  });
});
