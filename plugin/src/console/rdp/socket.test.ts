import { describe, expect, it, vi } from 'vitest';
import type { StreamFn } from '../channel';
import { headlampSocket, watchSocket } from './socket';

/** A real WebSocket stand-in that records what was opened. */
class RealSocket {
  static opened: string[] = [];
  constructor(readonly url: string, readonly protocols?: string | string[]) {
    RealSocket.opened.push(url);
  }
}

/**
 * Headlamp's stream(), as it is: after an asynchronous lookup it opens
 * `new WebSocket(app URL + /clusters/<cluster> + path, protocols)` with
 * whatever WebSocket the page has then, and closes it on cancel.
 */
function headlampStream(scope: { WebSocket: unknown }, opts: { browserKubeconfig?: boolean; fail?: boolean } = {}) {
  const log: string[] = [];
  const stream: StreamFn = (path, _cb, args) => {
    let socket: { close: () => void } | null = null;
    let cancelled = false;
    setTimeout(() => {
      if (opts.fail) {
        args.failCb?.();
        return;
      }
      const protocols = ['base64.binary.k8s.io', ...(args.additionalProtocols ?? [])];
      if (opts.browserKubeconfig) protocols.push('base64url.headlamp.authorization.k8s.io.user-7');
      const WS = scope.WebSocket as new (url: string, p: string[]) => any;
      socket = new WS(`wss://headlamp.example/headlamp/clusters/${args.cluster}${path}`, protocols);
      (socket as any).binaryType = 'arraybuffer';
      (socket as any).addEventListener?.('message', () => undefined);
      if (cancelled) socket?.close();
    }, 5);
    return {
      cancel: () => {
        cancelled = true;
        log.push('cancel');
        socket?.close();
      },
      getSocket: () => socket as unknown as WebSocket,
    };
  };
  return { stream, log };
}

const PATH = '/apis/subresources.hangar.magesgate.com/v1alpha1/namespaces/demo/virtualmachineinstances/win11/rdp';

describe("Headlamp's websocket for the remote desktop", () => {
  it('is the URL and the protocols Headlamp would open it with, without opening it', async () => {
    RealSocket.opened = [];
    const scope = { WebSocket: RealSocket as unknown };
    const h = headlampStream(scope);
    const target = await headlampSocket(PATH, 'main', ['rdcleanpath.hangar.magesgate.com'], { scope, stream: h.stream });
    expect(target).toEqual({
      url: `wss://headlamp.example/headlamp/clusters/main${PATH}`,
      protocols: ['base64.binary.k8s.io', 'rdcleanpath.hangar.magesgate.com'],
    });
    expect(RealSocket.opened).toEqual([]);
    expect(h.log).toEqual(['cancel']);
    expect(scope.WebSocket).toBe(RealSocket);
  });

  it("carries Headlamp's protocol for a cluster whose kubeconfig is in the browser", async () => {
    const scope = { WebSocket: RealSocket as unknown };
    const h = headlampStream(scope, { browserKubeconfig: true });
    const target = await headlampSocket(PATH, 'main', ['rdcleanpath.hangar.magesgate.com'], { scope, stream: h.stream });
    expect(target.protocols).toEqual([
      'base64.binary.k8s.io',
      'rdcleanpath.hangar.magesgate.com',
      'base64url.headlamp.authorization.k8s.io.user-7',
    ]);
  });

  it('lets other websockets of the page open meanwhile', async () => {
    RealSocket.opened = [];
    const scope = { WebSocket: RealSocket as unknown };
    const h = headlampStream(scope);
    const pending = headlampSocket(PATH, 'main', [], { scope, stream: h.stream });
    const WS = scope.WebSocket as new (url: string) => RealSocket;
    const other = new WS('wss://headlamp.example/clusters/main/api/v1/pods?watch=1');
    expect(other).toBeInstanceOf(RealSocket);
    await pending;
    expect(RealSocket.opened).toEqual(['wss://headlamp.example/clusters/main/api/v1/pods?watch=1']);
  });

  it('fails when Headlamp opens nothing, and leaves the page as it was', async () => {
    const scope = { WebSocket: RealSocket as unknown };
    const failing = headlampStream(scope, { fail: true });
    await expect(headlampSocket(PATH, 'main', [], { scope, stream: failing.stream })).rejects.toThrow(
      'Headlamp could not open a connection to the cluster'
    );
    expect(scope.WebSocket).toBe(RealSocket);
    const silent: StreamFn = () => ({ cancel: () => undefined, getSocket: () => null });
    await expect(headlampSocket(PATH, 'main', [], { scope, stream: silent, timeoutMs: 50 })).rejects.toThrow(
      'Headlamp could not open a connection to the cluster'
    );
    expect(scope.WebSocket).toBe(RealSocket);
  });

  it('serves several consoles asking at once', async () => {
    const scope = { WebSocket: RealSocket as unknown };
    const a = headlampStream(scope);
    const b = headlampStream(scope);
    const other = PATH.replace('win11', 'win10');
    const [ta, tb] = await Promise.all([
      headlampSocket(PATH, 'main', [], { scope, stream: a.stream }),
      headlampSocket(other, 'lab', [], { scope, stream: b.stream }),
    ]);
    expect(ta.url).toBe(`wss://headlamp.example/headlamp/clusters/main${PATH}`);
    expect(tb.url).toBe(`wss://headlamp.example/headlamp/clusters/lab${other}`);
    expect(scope.WebSocket).toBe(RealSocket);
  });
});

describe("with Headlamp's own stream()", () => {
  it('captures the URL under the cluster and the protocols, and opens nothing', async () => {
    const Original = window.WebSocket;
    const opened: string[] = [];
    class Spy {
      constructor(url: string) {
        opened.push(url);
      }
    }
    (window as any).WebSocket = Spy;
    try {
      const target = await headlampSocket(PATH, 'main', ['rdcleanpath.hangar.magesgate.com']);
      // Headlamp's app URL, not the page's: under vitest it is in dev mode, with its backend on 4466.
      expect(target.url).toBe(`ws://localhost:4466/clusters/main${PATH}`);
      expect(target.protocols).toEqual(['base64.binary.k8s.io', 'rdcleanpath.hangar.magesgate.com']);
      expect(opened).toEqual([]);
      expect(window.WebSocket).toBe(Spy);
    } finally {
      (window as any).WebSocket = Original;
    }
  });
});

/** A WebSocket that opens: events come from the test. */
class LiveSocket extends EventTarget {
  static made: LiveSocket[] = [];
  readyState = 0;
  closedWith?: number;
  sent: unknown[] = [];
  constructor(readonly url: string, readonly protocols?: string | string[]) {
    super();
    LiveSocket.made.push(this);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close(code = 1005) {
    this.readyState = 2;
    this.closedWith = code;
  }
}

const closeEvent = (code: number, reason = '') => Object.assign(new Event('close'), { code, reason });

describe("the remote desktop's own websocket, as IronRDP opens it", () => {
  const URL = `wss://headlamp.example/headlamp/clusters/main${PATH}`;

  it('is watched: what arrives is progress, how it closes is kept, and close() closes it', () => {
    LiveSocket.made = [];
    const scope = { WebSocket: LiveSocket as unknown };
    const progress = vi.fn();
    const watch = watchSocket(URL, { progress }, scope);
    const WS = scope.WebSocket as new (url: string, p?: string[]) => LiveSocket;

    // Other websockets of the page are not watched.
    const other = new WS('wss://headlamp.example/clusters/main/api/v1/pods?watch=1');
    other.dispatchEvent(new Event('message'));
    expect(progress).not.toHaveBeenCalled();

    const socket = new WS(URL, ['base64.binary.k8s.io', 'rdcleanpath.hangar.magesgate.com']);
    expect(socket).toBeInstanceOf(LiveSocket);
    expect(socket.protocols).toEqual(['base64.binary.k8s.io', 'rdcleanpath.hangar.magesgate.com']);
    // One socket: the page's WebSocket is back as it was.
    expect(scope.WebSocket).toBe(LiveSocket);
    socket.dispatchEvent(new Event('open'));
    socket.dispatchEvent(new Event('message'));
    socket.dispatchEvent(new Event('message'));
    expect(progress).toHaveBeenCalledTimes(3);

    socket.readyState = 1;
    watch.close();
    expect(socket.closedWith).toBe(1000);
    socket.dispatchEvent(closeEvent(1011, 'the connection to the VM failed'));
    expect(watch.closed()).toEqual({ code: 1011, reason: 'the connection to the VM failed' });
    expect(LiveSocket.made).toEqual([other, socket]);
  });

  it('leaves a socket that already closed, and the page as it was when nothing opened', () => {
    const scope = { WebSocket: LiveSocket as unknown };
    const watch = watchSocket(URL, {}, scope);
    expect(watch.closed()).toBeUndefined();
    watch.close();
    expect(scope.WebSocket).toBe(LiveSocket);
    const later = new (scope.WebSocket as new (url: string) => LiveSocket)(URL);
    later.dispatchEvent(closeEvent(1000));
    expect(watch.closed()).toBeUndefined();

    const again = watchSocket(URL, {}, scope);
    const socket = new (scope.WebSocket as new (url: string) => LiveSocket)(URL);
    socket.readyState = 3;
    again.close();
    expect(socket.closedWith).toBeUndefined();
  });

  it('leaves a WebSocket another script installed after it in place when it stops', () => {
    const scope = { WebSocket: LiveSocket as unknown };
    const watch = watchSocket(URL, {}, scope);
    // Another script (a page extension, a test tool) wraps the page's WebSocket meanwhile.
    const theirs = function TheirSocket() {} as unknown;
    scope.WebSocket = theirs;
    watch.close();
    expect(scope.WebSocket).toBe(theirs);
  });

  it('counts the bytes each way, for Diagnostics', () => {
    const scope = { WebSocket: LiveSocket as unknown };
    const watch = watchSocket(URL, {}, scope);
    expect(watch.traffic()).toEqual({ received: 0, sent: 0 });
    const socket = new (scope.WebSocket as new (url: string) => LiveSocket)(URL);
    socket.dispatchEvent(Object.assign(new Event('message'), { data: new ArrayBuffer(1500) }));
    socket.dispatchEvent(Object.assign(new Event('message'), { data: new Uint8Array(500).buffer }));
    // IronRDP's glue sends on the socket it constructed.
    socket.send(new Uint8Array(40));
    socket.send(new ArrayBuffer(60));
    expect(socket.sent.length).toBe(2);
    expect(watch.traffic()).toEqual({ received: 2000, sent: 100 });
  });
});
