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
 *
 * IronRDP then opens the real one, which it does not expose: the console
 * watches the page's WebSocket the same way (watchSocket) to see the
 * session's progress, close a stalled connection and read how the guest
 * bridge closed it.
 */

import { ApiProxy } from '@kinvolk/headlamp-plugin/lib';
import type { StreamFn } from '../channel';
import type { SocketClose } from './endReason';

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

type SocketClass = new (url: string | URL, protocols?: string | string[]) => unknown;

interface Capture {
  /** Whether a socket of this URL is the one wanted. */
  wants: (url: string) => boolean;
  /** The socket to give the caller instead. */
  take: (url: string, protocols: string[], original: SocketClass) => unknown;
}

/** The captures waiting, the WebSocket they replaced and the one they put there; one patch for all. */
const waiting = new Set<Capture>();
let patched: { scope: SocketDeps['scope']; original: unknown; recorder: unknown } | null = null;

function install(scope: SocketDeps['scope']) {
  if (patched) return;
  const original = scope.WebSocket as SocketClass;
  function Recorder(url: string | URL, protocols?: string | string[]) {
    const u = String(url);
    for (const c of waiting) {
      if (c.wants(u)) {
        waiting.delete(c);
        const socket = c.take(u, protocols === undefined ? [] : ([] as string[]).concat(protocols), original);
        uninstall();
        return socket;
      }
    }
    return protocols === undefined ? new original(url) : new original(url, protocols);
  }
  Object.assign(Recorder, original);
  Recorder.prototype = (original as { prototype: unknown }).prototype;
  scope.WebSocket = Recorder;
  patched = { scope, original, recorder: Recorder };
}

/** Puts the page's WebSocket back once nothing waits, unless a script replaced the patch meanwhile (theirs stays, as taps.ts does). */
function uninstall() {
  if (patched && waiting.size === 0) {
    if (patched.scope.WebSocket === patched.recorder) patched.scope.WebSocket = patched.original;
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
    const capture: Capture = {
      wants: u => u.endsWith(path),
      take: (url, protocols) => {
        finish(() => resolve({ url, protocols }));
        return new RecordedSocket();
      },
    };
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

/** The websocket a client opens, watched. */
export interface SocketWatch {
  /** Closes the socket (1000) if it is open or opening; stops watching. */
  close(): void;
  /** How the socket closed, once it has. */
  closed(): SocketClose | undefined;
  /** The bytes it carried so far, each way (Diagnostics' throughput). */
  traffic(): { received: number; sent: number };
}

interface LiveSocket {
  readyState: number;
  close(code?: number): void;
  send(data: unknown): void;
  addEventListener(type: string, listener: (e: Event) => void): void;
}

/** The size of a websocket message: binary for RDP, text counted in UTF-16 units. */
function sizeOf(data: unknown): number {
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.size;
  return typeof data === 'string' ? data.length : 0;
}

/**
 * Watches the next websocket the page opens to `url` (IronRDP's, for the
 * session): `progress` runs when it opens and on each message, its close
 * is kept, the bytes each way are counted. Only that socket is watched; the page's WebSocket is restored
 * as soon as it is opened, or on close().
 */
export function watchSocket(
  url: string,
  on: { progress?: () => void } = {},
  scope: SocketDeps['scope'] = window as unknown as SocketDeps['scope']
): SocketWatch {
  let socket: LiveSocket | null = null;
  let closed: SocketClose | undefined;
  const traffic = { received: 0, sent: 0 };
  const capture: Capture = {
    wants: u => u === url,
    take: (u, protocols, original) => {
      const ws = new original(u, protocols) as LiveSocket;
      socket = ws;
      const progress = () => on.progress?.();
      ws.addEventListener('open', progress);
      ws.addEventListener('message', progress);
      ws.addEventListener('message', e => {
        traffic.received += sizeOf((e as MessageEvent).data);
      });
      // IronRDP sends on the socket it constructed: count on the way.
      const send = ws.send;
      ws.send = function (data: unknown) {
        traffic.sent += sizeOf(data);
        return send.call(this, data);
      };
      ws.addEventListener('close', e => {
        const c = e as CloseEvent;
        closed = { code: c.code, reason: c.reason };
      });
      return ws;
    },
  };
  waiting.add(capture);
  install(scope);
  return {
    close() {
      waiting.delete(capture);
      uninstall();
      // CONNECTING (0) or OPEN (1).
      if (socket && socket.readyState < 2) socket.close(1000);
    },
    closed: () => closed,
    traffic: () => ({ ...traffic }),
  };
}
