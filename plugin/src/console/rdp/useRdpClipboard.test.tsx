import { act, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClipContent, KeyStroke } from './clipboard';
import type { ClipboardChannel } from './clipboardChannel';
import { RdpClipboard, useRdpClipboard } from './useRdpClipboard';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

/** The running session's channel, recording what reaches the VM. */
function fakeChannel() {
  const log: (['send', ClipContent | null] | ['keys', KeyStroke[]])[] = [];
  const channel: ClipboardChannel = {
    send: vi.fn(async (c: ClipContent | null) => {
      log.push(['send', c]);
      return true;
    }),
    keys: vi.fn((k: KeyStroke[]) => {
      log.push(['keys', k]);
      return true;
    }),
  };
  return { channel, log };
}

let clip: RdpClipboard;

function Console({ channel }: { channel: ClipboardChannel }) {
  const screenRef = React.useRef<HTMLDivElement>(null);
  const desktop = React.useRef<HTMLCanvasElement>(null);
  clip = useRdpClipboard({
    screenRef,
    desktop: () => ({ clipboard: channel, focus: () => desktop.current?.focus() }),
    vmName: 'win11',
  });
  return (
    <div ref={screenRef} data-testid="screen">
      <canvas ref={desktop} data-testid="desktop" tabIndex={0} />
      <textarea ref={clip.sinkRef} data-testid="sink" />
    </div>
  );
}

function connect() {
  const fake = fakeChannel();
  render(<Console channel={fake.channel} />);
  act(() => {
    clip.session();
    // The VM opens its clipboard (and gets an empty one: nothing was copied yet).
    expect(clip.hooks.opened()).toBeNull();
  });
  return fake;
}

const key = (type: 'keydown' | 'keyup', code: string, mods: Partial<KeyboardEventInit> = {}) => {
  const target = document.activeElement ?? document.body;
  const e = new KeyboardEvent(type, { code, bubbles: true, cancelable: true, ...mods });
  target.dispatchEvent(e);
  return e;
};

/** The browser's paste, into the focused field. */
function paste(types: Record<string, string>, files: File[] = []) {
  const e = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'clipboardData', { value: { getData: (t: string) => types[t] ?? '', files } });
  (document.activeElement ?? document.body).dispatchEvent(e);
  return e;
}

const V = [
  { scancode: 0x2f, down: true },
  { scancode: 0x2f, down: false },
];

const original = {
  clipboard: Object.getOwnPropertyDescriptor(navigator, 'clipboard'),
  secure: Object.getOwnPropertyDescriptor(window, 'isSecureContext'),
  item: (window as any).ClipboardItem,
};

afterEach(() => {
  if (original.clipboard) Object.defineProperty(navigator, 'clipboard', original.clipboard);
  else delete (navigator as any).clipboard;
  if (original.secure) Object.defineProperty(window, 'isSecureContext', original.secure);
  else delete (window as any).isSecureContext;
  (window as any).ClipboardItem = original.item;
  vi.restoreAllMocks();
});

describe('Ctrl+V in the remote desktop', () => {
  it("puts this computer's clipboard on the VM's (text, formatted text and a picture), then gives the VM the shortcut", async () => {
    const { log } = connect();
    screen.getByTestId('desktop').focus();
    // Ctrl went to the VM as the user pressed it; V is kept for the paste.
    expect(key('keydown', 'ControlLeft', { ctrlKey: true }).defaultPrevented).toBe(false);
    const reachedIronRdp = vi.fn();
    window.addEventListener('keydown', reachedIronRdp);
    key('keydown', 'KeyV', { ctrlKey: true });
    window.removeEventListener('keydown', reachedIronRdp);
    expect(reachedIronRdp).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId('sink'));

    const shot = new File([PNG], 'image.png', { type: 'image/png' });
    let pasted: Event | undefined;
    await act(async () => {
      pasted = paste({ 'text/plain': 'Hello', 'text/html': '<b>Hello</b>' }, [shot]);
      // The picture is read from its file.
      await new Promise(r => setTimeout(r, 20));
    });
    // The paste field stays empty.
    expect(pasted?.defaultPrevented).toBe(true);
    await waitFor(() => expect(log).toHaveLength(2));
    expect(log).toEqual([
      ['send', { text: 'Hello', html: '<b>Hello</b>', png: PNG }],
      ['keys', V],
    ]);
    // A new session announces it to the VM (a reconnect keeps the clipboard).
    act(() => {
      clip.ended();
      clip.session();
      expect(clip.hooks.opened()).toEqual({ text: 'Hello', html: '<b>Hello</b>', png: PNG });
    });
  });

  it('the same clipboard again: the VM keeps its own, which may be newer, and only gets the shortcut', async () => {
    const { log } = connect();
    screen.getByTestId('desktop').focus();
    key('keydown', 'ControlLeft', { ctrlKey: true });
    key('keydown', 'KeyV', { ctrlKey: true });
    paste({ 'text/plain': 'same' });
    await waitFor(() => expect(log).toHaveLength(2));
    // Ctrl is let go while Hangar waits: the VM gets the release too.
    key('keydown', 'KeyV', { ctrlKey: true });
    key('keyup', 'ControlLeft');
    paste({ 'text/plain': 'same' });
    await waitFor(() => expect(log).toHaveLength(3));
    expect(log[2]).toEqual(['keys', [...V, { scancode: 0x1d, down: false }]]);
  });

  it('without a paste from the browser the VM still gets the shortcut', async () => {
    const { log } = connect();
    screen.getByTestId('desktop').focus();
    key('keydown', 'ShiftLeft', { shiftKey: true });
    key('keydown', 'Insert', { shiftKey: true });
    await waitFor(() => expect(log).toHaveLength(1), { timeout: 2000 });
    expect(log).toEqual([
      [
        'keys',
        [
          { scancode: 0xe052, down: true },
          { scancode: 0xe052, down: false },
        ],
      ],
    ]);
  });

  it("while files from this computer wait on the VM's clipboard, only the shortcut: the VM pastes the files, again too", async () => {
    const { log } = connect();
    act(() => clip.holdFiles(true));
    expect(clip.status.help).toMatch(/^Files from this computer are on the VM's clipboard/);
    screen.getByTestId('desktop').focus();
    key('keydown', 'ControlLeft', { ctrlKey: true });
    key('keydown', 'KeyV', { ctrlKey: true });
    paste({ 'text/plain': 'copied before the files' });
    await waitFor(() => expect(log).toEqual([['keys', V]]));
    // IronRDP's watch is held back too.
    expect(clip.hooks.hostRead({ text: 'copied meanwhile' })).toBe(false);

    act(() => clip.holdFiles(false));
    key('keydown', 'KeyV', { ctrlKey: true });
    paste({ 'text/plain': 'copied before the files' });
    await waitFor(() => expect(log).toHaveLength(2));
    expect(log[1]).toEqual(['keys', V]);
    key('keydown', 'KeyV', { ctrlKey: true });
    paste({ 'text/plain': 'copied meanwhile' });
    await waitFor(() => expect(log).toHaveLength(4));
    expect(log[2]).toEqual(['send', { text: 'copied meanwhile' }]);
  });

  it("before the VM opens its clipboard, Ctrl+V is the VM's own", () => {
    const fake = fakeChannel();
    render(<Console channel={fake.channel} />);
    act(() => clip.session());
    screen.getByTestId('desktop').focus();
    const reachedIronRdp = vi.fn();
    window.addEventListener('keydown', reachedIronRdp);
    key('keydown', 'KeyV', { ctrlKey: true });
    window.removeEventListener('keydown', reachedIronRdp);
    expect(reachedIronRdp).toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId('desktop'));
  });
});

describe('what the VM copies', () => {
  function browser(write: () => Promise<void>) {
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    Object.defineProperty(navigator, 'clipboard', { value: { write: vi.fn(write) }, configurable: true });
    (window as any).ClipboardItem = class {
      constructor(public record: Record<string, Blob>) {}
    };
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  }

  it("lands on this computer's clipboard when the browser allows it, and is not sent back by the next paste", async () => {
    browser(async () => undefined);
    const { log } = connect();
    act(() => clip.hooks.vmCopied({ text: 'from the VM' }));
    await waitFor(() => expect(clip.note).toBe('Copied from the VM'));
    expect(clip.state.vm).toMatchObject({ unseen: false, onHost: true });
    screen.getByTestId('desktop').focus();
    key('keydown', 'ControlLeft', { ctrlKey: true });
    key('keydown', 'KeyV', { ctrlKey: true });
    paste({ 'text/plain': 'from the VM' });
    await waitFor(() => expect(log).toEqual([['keys', V]]));
  });

  it('waits in the Clipboard panel when the browser refuses, with a dot on the button', async () => {
    browser(async () => Promise.reject(new DOMException('needs a key press', 'NotAllowedError')));
    connect();
    act(() => clip.hooks.vmCopied({ png: PNG }));
    await waitFor(() => expect(clip.note).toBe('The VM copied a picture: open Clipboard to take it'));
    expect(clip.state.vm).toMatchObject({ unseen: true, onHost: false });
    act(() => clip.seen());
    expect(clip.state.vm?.unseen).toBe(false);
  });
});
