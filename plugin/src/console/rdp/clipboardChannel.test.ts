import { describe, expect, it, vi } from 'vitest';
import type { ClipContent } from './clipboard';
import { ClipboardHooks, withClipboard } from './clipboardChannel';

type Item = [string, string | Uint8Array];

/** IronRDP's backend module (iron-remote-desktop-rdp's Backend), recording what reaches the WASM side. */
function fakeIronRdp() {
  const wasm = {
    builders: [] as FakeBuilder[],
    sessions: [] as FakeSession[],
  };
  class ClipboardData {
    list: Item[] = [];
    addText(mime: string, text: string) {
      this.list.push([mime, text]);
    }
    addBinary(mime: string, bytes: Uint8Array) {
      this.list.push([mime, bytes]);
    }
    items() {
      return this.list.map(([m, v]) => ({ mimeType: () => m, value: () => v }));
    }
    isEmpty() {
      return this.list.length === 0;
    }
  }
  class InputTransaction {
    events: string[] = [];
    addEvent(e: string) {
      this.events.push(e);
    }
  }
  class FakeSession {
    pasted: Item[][] = [];
    inputs: string[][] = [];
    finish: (reason: string) => void = () => undefined;
    onClipboardPaste(data: ClipboardData) {
      this.pasted.push(data.list);
      return Promise.resolve();
    }
    applyInputs(t: InputTransaction) {
      this.inputs.push(t.events);
    }
    desktopSize() {
      return { width: 1280, height: 800 };
    }
    run() {
      return new Promise<{ reason(): string }>(resolve => {
        this.finish = reason => resolve({ reason: () => reason });
      });
    }
  }
  class FakeBuilder {
    calls: [string, unknown][] = [];
    remote?: (d: ClipboardData) => void;
    force?: () => void;
    constructor() {
      wasm.builders.push(this);
    }
    proxyAddress(v: string) {
      this.calls.push(['proxyAddress', v]);
      return new FakeBuilder();
    }
    remoteClipboardChangedCallback(cb: (d: ClipboardData) => void) {
      this.remote = cb;
      return this;
    }
    forceClipboardUpdateCallback(cb: () => void) {
      this.force = cb;
      return this;
    }
    async connect() {
      const s = new FakeSession();
      wasm.sessions.push(s);
      return s;
    }
  }
  const DeviceEvent = {
    keyPressed: (sc: number) => `down ${sc.toString(16)}`,
    keyReleased: (sc: number) => `up ${sc.toString(16)}`,
  };
  const Backend = { SessionBuilder: FakeBuilder, ClipboardData, InputTransaction, DeviceEvent, DesktopSize: class {} };
  /** What IronRDP's web component does on connect, with its own clipboard callbacks (or none, on plain http). */
  async function componentConnects(module: typeof Backend, own?: { remote: () => void; force: () => void }) {
    const b = new module.SessionBuilder();
    b.proxyAddress('wss://headlamp.example/rdp');
    if (own) {
      b.remoteClipboardChangedCallback(own.remote);
      b.forceClipboardUpdateCallback(own.force);
    }
    return (await b.connect()) as unknown as FakeSession;
  }
  return { Backend, wasm, ClipboardData, componentConnects };
}

function hooks(over: Partial<ClipboardHooks> = {}) {
  return {
    vmCopied: vi.fn<(c: ClipContent) => void>(),
    opened: vi.fn<() => ClipContent | null>(() => null),
    hostRead: vi.fn<(c: ClipContent) => boolean>(() => true),
    ...over,
  };
}

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);

describe("RDP's clipboard channel through IronRDP", () => {
  it("every session has Hangar's clipboard callbacks, also where IronRDP's own clipboard is off (plain http)", async () => {
    const ironrdp = fakeIronRdp();
    const h = hooks();
    const { module } = withClipboard(ironrdp.Backend, h);
    await ironrdp.componentConnects(module as any);
    const builder = ironrdp.wasm.builders[0];
    expect(builder.calls).toEqual([['proxyAddress', 'wss://headlamp.example/rdp']]);
    expect(builder.remote).toBeTypeOf('function');
    expect(builder.force).toBeTypeOf('function');

    // What the VM copies reaches Hangar, in the formats it shares.
    const data = new ironrdp.ClipboardData();
    data.addText('text/plain', 'from the VM');
    data.addBinary('image/png', PNG);
    data.addText('text/rtf', '{\\rtf1}');
    builder.remote!(data);
    expect(h.vmCopied).toHaveBeenCalledWith({ text: 'from the VM', png: PNG });
  });

  it("replaces IronRDP's own clipboard callbacks: Hangar alone writes this computer's clipboard", async () => {
    const ironrdp = fakeIronRdp();
    const own = { remote: vi.fn(), force: vi.fn() };
    const h = hooks();
    await ironrdp.componentConnects(withClipboard(ironrdp.Backend, h).module as any, own);
    const builder = ironrdp.wasm.builders[0];
    const data = new ironrdp.ClipboardData();
    data.addText('text/plain', 'x');
    builder.remote!(data);
    builder.force!();
    expect(own.remote).not.toHaveBeenCalled();
    expect(own.force).not.toHaveBeenCalled();
    expect(h.vmCopied).toHaveBeenCalledTimes(1);
  });

  it('when the VM opens its clipboard it gets the content Hangar announces, or an empty clipboard', async () => {
    const ironrdp = fakeIronRdp();
    const h = hooks({ opened: vi.fn(() => ({ text: 'last pasted', html: '<i>last pasted</i>' })) });
    const session = await ironrdp.componentConnects(withClipboard(ironrdp.Backend, h).module as any);
    ironrdp.wasm.builders[0].force!();
    await Promise.resolve();
    expect(session.pasted).toEqual([
      [
        ['text/plain', 'last pasted'],
        ['text/html', '<i>last pasted</i>'],
      ],
    ]);

    const empty = fakeIronRdp();
    const s2 = await empty.componentConnects(withClipboard(empty.Backend, hooks()).module as any);
    empty.wasm.builders[0].force!();
    await Promise.resolve();
    expect(s2.pasted).toEqual([[]]);
  });

  it("puts content on the VM's clipboard while a session runs", async () => {
    const ironrdp = fakeIronRdp();
    const { module, channel } = withClipboard(ironrdp.Backend, hooks());
    expect(await channel.send({ text: 'before' })).toBe(false);
    const session = await ironrdp.componentConnects(module as any);
    const run = (session as any).run();
    expect(await channel.send({ png: PNG })).toBe(true);
    expect(session.pasted).toEqual([[['image/png', PNG]]]);
    session.finish('done');
    await run;
    expect(await channel.send({ text: 'after' })).toBe(false);
    expect(session.pasted).toHaveLength(1);
  });

  it("IronRDP's own watch of this computer's clipboard reaches the VM only when Hangar lets it", async () => {
    const ironrdp = fakeIronRdp();
    const hostRead = vi.fn((c: ClipContent) => c.text !== 'echo');
    const session = await ironrdp.componentConnects(withClipboard(ironrdp.Backend, hooks({ hostRead })).module as any);
    const read = (text: string) => {
      const d = new ironrdp.ClipboardData();
      d.addText('text/plain', text);
      return session.onClipboardPaste(d);
    };
    await read('echo');
    await read('copied here');
    expect(hostRead.mock.calls.map(([c]) => c)).toEqual([{ text: 'echo' }, { text: 'copied here' }]);
    expect(session.pasted).toEqual([[['text/plain', 'copied here']]]);
  });

  it('sends key strokes to the VM in one go', async () => {
    const ironrdp = fakeIronRdp();
    const { module, channel } = withClipboard(ironrdp.Backend, hooks());
    const strokes = [
      { scancode: 0x2f, down: true },
      { scancode: 0x2f, down: false },
      { scancode: 0x1d, down: false },
    ];
    expect(channel.keys(strokes)).toBe(false);
    const session = await ironrdp.componentConnects(module as any);
    // The rest of the session works as IronRDP's.
    expect(session.desktopSize()).toEqual({ width: 1280, height: 800 });
    expect(channel.keys(strokes)).toBe(true);
    expect(session.inputs).toEqual([['down 2f', 'up 2f', 'up 1d']]);
  });
});
