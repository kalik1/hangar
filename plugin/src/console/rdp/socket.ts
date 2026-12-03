/*
 * The websocket of the remote desktop, as Headlamp would open it.
 *
 * IronRDP opens its websocket itself, from a URL and a list of
 * subprotocols: it cannot take the socket Headlamp's ApiProxy.stream()
 * opens (console/channel.ts). Headlamp's own URL (app URL, base path,
 * /clusters/<cluster>, the backend port on Headlamp desktop) and
 * protocols (its own, plus the user's token protocol for a cluster whose
 * kubeconfig lives in the browser) are not exported to plugins, so the
 * console asks stream() for them: it lets stream() run with a WebSocket
 * that only records what it is given, and cancels it. Other websockets of
 * the page open as usual meanwhile.
 */

import { ApiProxy } from '@kinvolk/headlamp-plugin/lib';
import type { StreamFn } from '../channel';

export interface SocketTarget {
  /** Absolute ws(s):// URL. */
  url: string;
  protocols: string[];
}

export interface SocketDeps {
  /** Where the page's WebSocket constructor lives (window). */
  scope: { WebSocket: unknown };
  stream: StreamFn;
  /** Give up after this long (ms); 10 s by default. */
  timeoutMs?: number;
}

const browserDeps = (): SocketDeps => ({
  scope: window as unknown as { WebSocket: unknown },
  stream: ApiProxy.stream as unknown as StreamFn,
});

/** A socket that is never opened: Headlamp sets it up, then closes it. */
class RecordedSocket extends EventTarget {
  binaryType = 'arraybuffer';
  readyState = 3;
  protocol = '';
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;
  send() {}
  close() {}
}

interface Capture {
  path: string;
  done: (t: SocketTarget) => void;
}

/** The captures waiting, and the WebSocket they replaced; one patch for all. */
const waiting = new Set<Capture>();
let patched: { scope: SocketDeps['scope']; original: unknown } | null = null;

function install(scope: SocketDeps['scope']) {
  if (patched) return;
  const original = scope.WebSocket as new (url: string | URL, protocols?: string | string[]) => unknown;
  function Recorder(url: string | URL, protocols?: string | string[]) {
    const u = String(url);
    for (const c of waiting) {
      if (u.endsWith(c.path)) {
        waiting.delete(c);
        c.done({ url: u, protocols: protocols === undefined ? [] : ([] as string[]).concat(protocols) });
        return new RecordedSocket();
      }
    }
    return protocols === undefined ? new original(url) : new original(url, protocols);
  }
  Object.assign(Recorder, original);
  Recorder.prototype = (original as { prototype: unknown }).prototype;
  scope.WebSocket = Recorder;
  patched = { scope, original };
}

function uninstall() {
  if (patched && waiting.size === 0) {
    patched.scope.WebSocket = patched.original;
    patched = null;
  }
}

/**
 * The URL and subprotocols Headlamp's stream() opens `path` of `cluster`
 * with, `protocols` among them, without opening it.
 */
export function headlampSocket(
  path: string,
  cluster: string,
  protocols: string[],
  deps: SocketDeps = browserDeps()
): Promise<SocketTarget> {
  return new Promise<SocketTarget>((resolve, reject) => {
    let handle: ReturnType<StreamFn> | undefined;
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      waiting.delete(capture);
      uninstall();
      // Once stream() holds the socket: cancel() closes the recorded one, which does nothing.
      setTimeout(() => {
        handle?.cancel();
        settle();
      }, 0);
    };
    const capture: Capture = { path, done: t => finish(() => resolve(t)) };
    const fail = () => finish(() => reject(new Error('Headlamp could not open a connection to the cluster')));
    waiting.add(capture);
    install(deps.scope);
    const timer = setTimeout(fail, deps.timeoutMs ?? 10000);
    try {
      handle = deps.stream(path, () => undefined, {
        isJson: false,
        additionalProtocols: protocols,
        reconnectOnFailure: false,
        failCb: () => {
          if (waiting.has(capture)) fail();
        },
        cluster: cluster || undefined,
      });
    } catch {
      fail();
    }
  });
}
