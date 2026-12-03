/*
 * RDP's clipboard channel through IronRDP, owned by Hangar.
 *
 * IronRDP's web component has a clipboard of its own, decided once when the
 * element starts: none on plain http (and then no clipboard channel at
 * all), text only in Firefox and Safari, and in Chromium a watch that reads
 * this computer's clipboard every 100 ms once the browser allows it. Hangar
 * wants the same clipboard in every browser (text, formatted text and
 * pictures, pasted with Ctrl+V in the console), so it hands the element a
 * backend module (the element's documented `module` input) that wraps
 * IronRDP's: every session it builds gets Hangar's clipboard callbacks in
 * place of the element's, and the session's clipboard and keyboard input
 * are reachable from Hangar. IronRDP's watch keeps running where it runs;
 * what it reads passes through Hangar first (hostRead).
 */

import {
  ClipContent,
  fromIronClipboard,
  IronClipboardBuilder,
  IronClipboardData,
  KeyStroke,
  toIronClipboard,
} from './clipboard';

export interface ClipboardHooks {
  /** The VM copied something Hangar shares. */
  vmCopied(content: ClipContent): void;
  /** The VM opened its clipboard and asks for this computer's: what to announce (null: an empty clipboard). */
  opened(): ClipContent | null;
  /** IronRDP's own watch read this computer's clipboard: true gives it to the VM. */
  hostRead(content: ClipContent): boolean;
}

/** The running session's clipboard and keyboard, for Hangar. */
export interface ClipboardChannel {
  /** Puts the content on the VM's clipboard; false without a running session. */
  send(content: ClipContent | null): Promise<boolean>;
  /** Sends key strokes to the VM, in one go; false without a running session. */
  keys(strokes: KeyStroke[]): boolean;
}

/** IronRDP's session, as far as Hangar reaches into it. */
interface IronSession {
  onClipboardPaste(data: unknown): Promise<void>;
  applyInputs(transaction: unknown): void;
  run(): Promise<unknown>;
}

interface IronBuilder {
  remoteClipboardChangedCallback(cb: (data: IronClipboardData) => void): unknown;
  forceClipboardUpdateCallback(cb: () => void): unknown;
  connect(): Promise<IronSession>;
}

/** iron-remote-desktop-rdp's Backend, the parts Hangar wraps or uses. */
export interface IronBackendModule {
  SessionBuilder: new () => unknown;
  ClipboardData: new () => unknown;
  InputTransaction: new () => unknown;
  DeviceEvent: { keyPressed(scancode: number): unknown; keyReleased(scancode: number): unknown };
  [name: string]: unknown;
}

/** Binds a wrapped object's other methods to it (IronRDP's WASM classes need their own `this`). */
function passThrough<T extends object>(target: T, prop: string | symbol): unknown {
  const v = Reflect.get(target, prop, target);
  return typeof v === 'function' ? v.bind(target) : v;
}

/**
 * IronRDP's backend module with Hangar's clipboard on every session, and
 * the channel to the session that runs.
 */
export function withClipboard(base: IronBackendModule, hooks: ClipboardHooks): { module: IronBackendModule; channel: ClipboardChannel } {
  let current: IronSession | null = null;

  const clipboardData = (content: ClipContent | null) => {
    const data = new base.ClipboardData();
    toIronClipboard(content, data as IronClipboardBuilder);
    return data;
  };

  const wrapSession = (session: IronSession): IronSession => {
    const wrapped: IronSession = new Proxy(session, {
      get(target, prop) {
        if (prop === 'onClipboardPaste') {
          // Only IronRDP's own watch calls it: Hangar decides.
          return (data: IronClipboardData) => {
            const content = fromIronClipboard(data);
            return content && hooks.hostRead(content) ? target.onClipboardPaste(data) : Promise.resolve();
          };
        }
        if (prop === 'run') {
          return async () => {
            try {
              return await target.run();
            } finally {
              if (current === target) current = null;
            }
          };
        }
        return passThrough(target, prop);
      },
    });
    return wrapped;
  };

  const onRemote = (data: IronClipboardData) => {
    const content = fromIronClipboard(data);
    if (content) hooks.vmCopied(content);
  };
  const onOpened = () => {
    current?.onClipboardPaste(clipboardData(hooks.opened())).catch(() => undefined);
  };

  function SessionBuilder() {
    const inner = new base.SessionBuilder() as IronBuilder;
    const proxy: object = new Proxy(inner, {
      get(target, prop) {
        // The element's own clipboard callbacks are replaced by Hangar's.
        if (prop === 'remoteClipboardChangedCallback' || prop === 'forceClipboardUpdateCallback') return () => proxy;
        if (prop === 'connect') {
          return async () => {
            target.remoteClipboardChangedCallback(onRemote);
            target.forceClipboardUpdateCallback(onOpened);
            const session = await target.connect();
            current = session;
            return wrapSession(session);
          };
        }
        const v = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        // Builder calls return a builder: keep the caller on the wrapped one.
        return (...args: unknown[]) => {
          const r = v.apply(target, args);
          return r instanceof base.SessionBuilder ? proxy : r;
        };
      },
    });
    return proxy;
  }

  const channel: ClipboardChannel = {
    async send(content) {
      const session = current;
      if (!session) return false;
      try {
        await session.onClipboardPaste(clipboardData(content));
        return true;
      } catch {
        return false;
      }
    },
    keys(strokes) {
      if (!current) return false;
      const t = new base.InputTransaction() as { addEvent(e: unknown): void };
      for (const k of strokes) t.addEvent(k.down ? base.DeviceEvent.keyPressed(k.scancode) : base.DeviceEvent.keyReleased(k.scancode));
      current.applyInputs(t);
      return true;
    },
  };

  return { module: { ...base, SessionBuilder: SessionBuilder as unknown as new () => unknown }, channel };
}
