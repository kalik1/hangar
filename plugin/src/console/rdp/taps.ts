/*
 * What Diagnostics watches of IronRDP from outside, while it is on:
 *
 * - the browser's WebCodecs VideoDecoder: IronRDP decodes H.264 with it, so
 *   a decoder it configures means the VM sends H.264 (AVC 4:2:0), and its
 *   pictures and their bytes give the video's rate. IronRDP itself does not
 *   tell which codec the VM chose.
 * - the browser's console: IronRDP logs there (tracing-web), at the level
 *   the page loaded it with (console/ironrdp.ts).
 *
 * Each is one patch of the page's global, shared by every watcher and
 * removed with the last one; a decoder made meanwhile keeps working without
 * reports. Both pass everything through unchanged.
 */

export interface DecoderWatcher {
  /** IronRDP configured a decoder: its codec string and picture size. */
  configured?: (info: { codec: string; width?: number; height?: number }) => void;
  /** An encoded H.264 picture of this many bytes went in. */
  chunk?: (bytes: number) => void;
  /** A decoded picture came out. */
  picture?: () => void;
}

type DecoderClass = new (init: { output?: (frame: unknown) => void; [k: string]: unknown }) => {
  configure(config: unknown): unknown;
  decode(chunk: unknown): unknown;
};

interface DecoderPatch {
  original: DecoderClass;
  patched: DecoderClass;
  watchers: Set<DecoderWatcher>;
}

const decoderPatches = new WeakMap<object, DecoderPatch>();

/** Watches the H.264 decoders made from `scope.VideoDecoder` (window's) until stop(). */
export function watchVideoDecoders(scope: { VideoDecoder?: unknown }, w: DecoderWatcher): () => void {
  let patch = decoderPatches.get(scope);
  if (!patch) {
    const Original = scope.VideoDecoder as DecoderClass | undefined;
    if (typeof Original !== 'function') return () => undefined;
    const watchers = new Set<DecoderWatcher>();
    const each = (f: (w: DecoderWatcher) => void) => {
      for (const x of watchers) {
        try {
          f(x);
        } catch {
          /* a watcher's fault never reaches IronRDP */
        }
      }
    };
    class WatchedVideoDecoder extends Original {
      constructor(init: { output?: (frame: unknown) => void; [k: string]: unknown }) {
        const output = init?.output;
        super({
          ...init,
          output: (frame: unknown) => {
            each(x => x.picture?.());
            output?.(frame);
          },
        });
      }
      configure(config: unknown) {
        const c = (config ?? {}) as { codec?: string; codedWidth?: number; codedHeight?: number };
        each(x => x.configured?.({ codec: String(c.codec ?? ''), width: c.codedWidth, height: c.codedHeight }));
        return super.configure(config);
      }
      decode(chunk: unknown) {
        const bytes = Number((chunk as { byteLength?: number } | null)?.byteLength ?? 0);
        each(x => x.chunk?.(bytes));
        return super.decode(chunk);
      }
    }
    patch = { original: Original, patched: WatchedVideoDecoder, watchers };
    decoderPatches.set(scope, patch);
    scope.VideoDecoder = WatchedVideoDecoder;
  }
  const p = patch;
  p.watchers.add(w);
  return () => {
    p.watchers.delete(w);
    if (p.watchers.size === 0 && decoderPatches.get(scope) === p) {
      decoderPatches.delete(scope);
      if (scope.VideoDecoder === p.patched) scope.VideoDecoder = p.original;
    }
  };
}

const LEVELS = ['debug', 'info', 'warn', 'error', 'log'] as const;
type ConsoleLike = Partial<Record<(typeof LEVELS)[number], (...args: unknown[]) => void>>;

interface ConsolePatch {
  originals: ConsoleLike;
  wrappers: ConsoleLike;
  watchers: Set<(line: string) => void>;
}

const consolePatches = new WeakMap<object, ConsolePatch>();

/**
 * Hands each text line written to `target` (window.console) to `line`
 * until stop(); the line is written as before. A wrapper someone installed
 * after this one stays when it stops.
 */
export function watchConsole(target: ConsoleLike, line: (text: string) => void): () => void {
  let patch = consolePatches.get(target);
  if (!patch) {
    const watchers = new Set<(line: string) => void>();
    const originals: ConsoleLike = {};
    const wrappers: ConsoleLike = {};
    for (const m of LEVELS) {
      const original = target[m];
      if (typeof original !== 'function') continue;
      originals[m] = original;
      wrappers[m] = function (this: unknown, ...args: unknown[]) {
        if (typeof args[0] === 'string') {
          for (const w of watchers) {
            try {
              w(args[0]);
            } catch {
              /* never in the way of the page's logging */
            }
          }
        }
        return original.apply(this, args);
      };
      target[m] = wrappers[m];
    }
    patch = { originals, wrappers, watchers };
    consolePatches.set(target, patch);
  }
  const p = patch;
  p.watchers.add(line);
  return () => {
    p.watchers.delete(line);
    if (p.watchers.size > 0 || consolePatches.get(target) !== p) return;
    consolePatches.delete(target);
    for (const m of LEVELS) if (p.wrappers[m] && target[m] === p.wrappers[m]) target[m] = p.originals[m];
  };
}
