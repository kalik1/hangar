import { describe, expect, it, vi } from 'vitest';
import { watchConsole, watchVideoDecoders } from './taps';

/** The browser's WebCodecs VideoDecoder, as far as IronRDP uses it. */
class FakeDecoder {
  static isConfigSupported = vi.fn(async () => ({ supported: true }));
  static made: FakeDecoder[] = [];
  configured: unknown;
  decoded: unknown[] = [];
  constructor(readonly init: { output: (frame: unknown) => void; error: (e: unknown) => void }) {
    FakeDecoder.made.push(this);
  }
  configure(config: unknown) {
    this.configured = config;
  }
  decode(chunk: unknown) {
    this.decoded.push(chunk);
  }
  /** The browser hands a decoded picture to the output callback. */
  emit(frame: unknown) {
    this.init.output(frame);
  }
}

describe("the browser's H.264 decoders, watched for Diagnostics", () => {
  it('reports the decoder IronRDP opens, its pictures and their bytes; the decoder works as before', async () => {
    const scope: { VideoDecoder?: unknown } = { VideoDecoder: FakeDecoder };
    const seen = { configured: vi.fn(), chunk: vi.fn(), picture: vi.fn() };
    const stop = watchVideoDecoders(scope, seen);
    const Decoder = scope.VideoDecoder as typeof FakeDecoder;
    // IronRDP checks support through the class first.
    expect(await Decoder.isConfigSupported()).toEqual({ supported: true });

    const output = vi.fn();
    const d = new Decoder({ output, error: () => undefined });
    expect(d).toBeInstanceOf(FakeDecoder);
    d.configure({ codec: 'avc1.42E033', codedWidth: 1920, codedHeight: 1080, optimizeForLatency: true });
    expect(seen.configured).toHaveBeenCalledWith({ codec: 'avc1.42E033', width: 1920, height: 1080 });
    expect(d.configured).toEqual({ codec: 'avc1.42E033', codedWidth: 1920, codedHeight: 1080, optimizeForLatency: true });

    const chunk = { type: 'key', byteLength: 4096 };
    d.decode(chunk);
    expect(seen.chunk).toHaveBeenCalledWith(4096);
    expect(d.decoded).toEqual([chunk]);

    d.emit('frame-1');
    expect(seen.picture).toHaveBeenCalledTimes(1);
    expect(output).toHaveBeenCalledWith('frame-1');

    stop();
    expect(scope.VideoDecoder).toBe(FakeDecoder);
    d.emit('frame-2');
    expect(seen.picture).toHaveBeenCalledTimes(1);
    expect(output).toHaveBeenCalledWith('frame-2');
  });

  it('serves several watchers with one patch, and does nothing without WebCodecs', () => {
    const scope: { VideoDecoder?: unknown } = { VideoDecoder: FakeDecoder };
    const a = { configured: vi.fn() };
    const b = { configured: vi.fn() };
    const stopA = watchVideoDecoders(scope, a);
    const patched = scope.VideoDecoder;
    const stopB = watchVideoDecoders(scope, b);
    expect(scope.VideoDecoder).toBe(patched);
    new (scope.VideoDecoder as typeof FakeDecoder)({ output: () => undefined, error: () => undefined }).configure({ codec: 'avc1.42E01F' });
    expect(a.configured).toHaveBeenCalledTimes(1);
    expect(b.configured).toHaveBeenCalledTimes(1);
    stopA();
    expect(scope.VideoDecoder).toBe(patched);
    stopB();
    expect(scope.VideoDecoder).toBe(FakeDecoder);

    const none: { VideoDecoder?: unknown } = {};
    const stop = watchVideoDecoders(none, a);
    expect(none.VideoDecoder).toBeUndefined();
    stop();
  });
});

describe("the browser's console, watched for IronRDP's log", () => {
  const fakeConsole = () => {
    const out: [string, unknown[]][] = [];
    const c: Record<string, (...a: unknown[]) => void> = {};
    for (const m of ['debug', 'info', 'warn', 'error', 'log']) c[m] = (...a: unknown[]) => void out.push([m, a]);
    return { c, out };
  };

  it("hands each line to the watcher and still writes it to the browser's console", () => {
    const { c, out } = fakeConsole();
    const original = { ...c };
    const lines = vi.fn();
    const stop = watchConsole(c, lines);
    c.info('2026-12-03T07:01:02Z  INFO ironrdp_web::session: Connected!');
    c.warn({ not: 'text' }, 2);
    expect(lines).toHaveBeenCalledWith('2026-12-03T07:01:02Z  INFO ironrdp_web::session: Connected!');
    expect(lines).toHaveBeenCalledTimes(1);
    expect(out).toEqual([
      ['info', ['2026-12-03T07:01:02Z  INFO ironrdp_web::session: Connected!']],
      ['warn', [{ not: 'text' }, 2]],
    ]);
    stop();
    expect(c).toEqual(original);
  });

  it('leaves a wrapper installed after it in place', () => {
    const { c } = fakeConsole();
    const stop = watchConsole(c, () => undefined);
    const theirs = vi.fn();
    c.info = theirs;
    stop();
    expect(c.info).toBe(theirs);
  });
});
