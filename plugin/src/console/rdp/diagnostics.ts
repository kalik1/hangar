/*
 * What the remote desktop's Diagnostics panel computes (DiagnosticsPanel.tsx,
 * useRdpDiagnostics.ts): throughput from running totals, the picture's codec
 * in words, IronRDP's own log lines picked out of the browser's console.
 */

/** Running totals at a moment: the websocket's bytes, H.264 pictures and their bytes. */
export interface Counters {
  received: number;
  sent: number;
  pictures: number;
  videoBytes: number;
}

export interface Sample extends Counters {
  at: number;
}

/** How far back throughput looks (ms). */
export const RATE_WINDOW_MS = 5000;

const COUNTERS: (keyof Counters)[] = ['received', 'sent', 'pictures', 'videoBytes'];

/**
 * Per second over the last `windowMs`: from the last sample at or before
 * the window's start (else the first) to the newest. Null with fewer than
 * two samples.
 */
export function ratesOf(samples: Sample[], now: number, windowMs = RATE_WINDOW_MS): Counters | null {
  if (samples.length < 2) return null;
  const last = samples[samples.length - 1];
  const start = now - windowMs;
  let base = samples[0];
  for (const s of samples) if (s.at <= start) base = s;
  const seconds = (last.at - base.at) / 1000;
  if (base === last || seconds <= 0) return null;
  return Object.fromEntries(COUNTERS.map(k => [k, (last[k] - base[k]) / seconds])) as unknown as Counters;
}

/** Samples worth keeping for ratesOf at `now`. */
export function keepSamples(samples: Sample[], now: number, windowMs = RATE_WINDOW_MS): Sample[] {
  const start = now - windowMs;
  const firstInside = samples.findIndex(s => s.at > start);
  if (firstInside <= 0) return firstInside === -1 ? samples.slice(-1) : samples;
  return samples.slice(firstInside - 1);
}

function scaled(value: number, units: string[], step: number, decimals: number): string {
  let n = value;
  let i = 0;
  while (n >= step && i < units.length - 1) {
    n /= step;
    i++;
  }
  return `${i === 0 ? Math.round(n) : n.toFixed(decimals)} ${units[i]}`;
}

/** Bytes per second, in bits per second (decimal units, like network speeds). */
export function formatBitRate(bytesPerSecond: number): string {
  return scaled(bytesPerSecond * 8, ['bit/s', 'kbit/s', 'Mbit/s', 'Gbit/s'], 1000, 1);
}

export function formatBytes(n: number): string {
  return scaled(n, ['B', 'kB', 'MB', 'GB'], 1000, 1);
}

const two = (n: number) => String(n).padStart(2, '0');

export function formatDuration(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  if (h) return `${h} h ${two(m)} min ${two(sec)} s`;
  return m ? `${m} min ${two(sec)} s` : `${sec} s`;
}

/** The H.264 decoder IronRDP opened (the WebCodecs VideoDecoder's configuration). */
export interface DecoderInfo {
  codec: string;
  width?: number;
  height?: number;
}

/**
 * The picture's codec in words. IronRDP does not tell which codec the VM
 * chose; Hangar sees whether it opened an H.264 decoder in the browser
 * (the VM sends AVC 4:2:0), and otherwise says why it may not have.
 */
export function pictureCodec(
  s: {
    /** The session's H.264 setting. */
    h264: boolean;
    /** Whether this browser decodes Constrained Baseline H.264 with WebCodecs. */
    browser: 'yes' | 'no' | 'unknown';
    decoder?: DecoderInfo;
  } | null
): string {
  if (!s) return 'No session';
  if (s.decoder) {
    const size = s.decoder.width && s.decoder.height ? `, ${s.decoder.width}×${s.decoder.height}` : '';
    return `H.264 (AVC 4:2:0, ${s.decoder.codec})${size}, decoded by the browser`;
  }
  if (!s.h264) return "RDP's other codecs: H.264 is off in the settings";
  if (s.browser === 'no') return "RDP's other codecs: this browser does not decode H.264";
  return "RDP's other codecs so far: the VM has sent no H.264 picture";
}

/**
 * One of IronRDP's log lines (tracing's format: an RFC 3339 time, the
 * level, then spans, target and message), or null for any other line of
 * the browser's console.
 */
export function ironRdpLine(text: unknown): { level: string; text: string } | null {
  if (typeof text !== 'string') return null;
  const m = /^\d{4}-\d\d-\d\dT\S+\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+([\s\S]*)$/.exec(text);
  if (!m || !/\biron(rdp|_remote_desktop)/.test(m[2])) return null;
  return { level: m[1], text: m[2].trim() };
}

/** The log with one more line, the oldest dropped beyond `max`. */
export function appendLog<T>(log: T[], line: T, max = 300): T[] {
  const next = log.length >= max ? log.slice(log.length - max + 1) : log.slice();
  next.push(line);
  return next;
}
