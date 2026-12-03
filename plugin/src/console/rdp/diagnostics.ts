/*
 * What the remote desktop's Diagnostics panel computes (DiagnosticsPanel.tsx,
 * useRdpDiagnostics.ts): throughput from running totals, the graphics the
 * VM confirmed and the picture's codec in words, IronRDP's own log lines
 * picked out of the browser's console.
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

/** The graphics pipeline's codecs, as IronRDP names them in its report. */
export type GraphicsCodec = 'avc420' | 'avc444' | 'clearCodec' | 'planar' | 'remoteFx' | 'progressive' | 'alpha';

/**
 * The graphics the VM confirmed when the session opened and the codecs it
 * sent since (RemoteDesktop.graphicsCodecs, Hangar's IronRDP patch
 * graphics-codecs): the graphics pipeline's version (MS-RDPEGFX), whether
 * it lets the VM send H.264, and the updates by codec.
 */
export interface GraphicsCodecs {
  version: string;
  avc420: boolean;
  avc444: boolean;
  updates: Partial<Record<GraphicsCodec, number>>;
}

/** The codecs in words, in the order the panel lists them. */
const CODEC_NAMES: Record<GraphicsCodec, string> = {
  avc420: 'H.264 4:2:0',
  avc444: 'H.264 4:4:4',
  clearCodec: 'ClearCodec',
  planar: 'Planar',
  remoteFx: 'RemoteFX',
  progressive: 'RemoteFX Progressive',
  alpha: 'Alpha',
};
const CODECS = Object.keys(CODEC_NAMES) as GraphicsCodec[];

const used = (g: GraphicsCodecs | null | undefined, codecs: GraphicsCodec[]) => codecs.filter(c => (g?.updates[c] ?? 0) > 0);

/** The median and the longest time a step took, in milliseconds; null when it did not run. */
export type VideoTimes = { median: number; longest: number } | null;

/**
 * How fast the session shows H.264 video (RemoteDesktop.videoStats, Hangar's
 * IronRDP patch video-stats), measured over `seconds`: the pictures the VM
 * sent, those the browser decoded and the times the desktop was painted;
 * the times the browser's decoder was flushed, the pictures decoded again
 * after that, and the decoders opened; and how long each step took.
 */
export interface VideoStats {
  seconds: number;
  received: number;
  decoded: number;
  painted: number;
  flushes: number;
  replayed: number;
  opened: number;
  decode: VideoTimes;
  copy: VideoTimes;
  convert: VideoTimes;
  paint: VideoTimes;
  /** 'I420' usually comes from a software decoder, 'NV12' from a hardware one; browsers do not say. */
  format: string;
}

/** Where the time of the video goes, in words. */
export function videoText(v: VideoStats): string {
  const times = (['decode', 'copy', 'convert', 'paint'] as const).map(step => {
    const t = v[step];
    return `${step} ${t ? `${t.median.toFixed(1)} ms (longest ${t.longest.toFixed(0)})` : 'none'}`;
  });
  return [
    `in ${v.seconds.toFixed(1)} s received ${v.received}, decoded ${v.decoded}, painted ${v.painted}`,
    times.join(', '),
    `flushes ${v.flushes}, replayed ${v.replayed}, decoders opened ${v.opened}`,
    ...(v.format ? [`pictures ${v.format}`] : []),
  ].join('; ');
}

/** The graphics the VM confirmed, in words; not known before it confirms them. */
export function graphicsText(g: GraphicsCodecs | null): string {
  if (!g) return 'Not confirmed yet';
  const counts = used(g, CODECS).map(c => `${CODEC_NAMES[c]} ${g.updates[c]}`);
  return `Version ${g.version}, ${g.avc420 ? 'H.264 allowed' : 'without H.264'}; ${counts.length ? `updates: ${counts.join(', ')}` : 'no update yet'}`;
}

/**
 * The picture's codec in words: from the updates the VM sent (`graphics`),
 * with the H.264 decoder IronRDP opened in the browser; without H.264,
 * why not.
 */
export function pictureCodec(
  s: {
    /** The session's H.264 setting. */
    h264: boolean;
    /** Whether this browser decodes Constrained Baseline H.264 with WebCodecs. */
    browser: 'yes' | 'no' | 'unknown';
    decoder?: DecoderInfo;
    graphics?: GraphicsCodecs | null;
  } | null
): string {
  if (!s) return 'No session';
  const g = s.graphics;
  const others = used(g, CODECS.filter(c => c !== 'avc420' && c !== 'avc444')).map(c => CODEC_NAMES[c]);
  const also = others.length ? `; also ${others.join(', ')}` : '';
  if ((g?.updates.avc444 ?? 0) > 0) {
    return `H.264 4:4:4 (AVC444), which this browser cannot draw: the VM has the policy “Prioritize H.264/AVC 444 graphics mode for Remote Desktop connections” on${also}`;
  }
  if ((g?.updates.avc420 ?? 0) > 0 || s.decoder) {
    const d = s.decoder;
    const size = d?.width && d.height ? `, ${d.width}×${d.height}` : '';
    return `H.264 (AVC 4:2:0${d ? `, ${d.codec}` : ''})${size}, decoded by the browser${also}`;
  }
  const other = others.length ? `RDP's other codecs (${others.join(', ')})` : "RDP's other codecs";
  if (!s.h264) return `${other}: H.264 is off in the settings`;
  if (s.browser === 'no') return `${other}: this browser does not decode H.264`;
  if (g && !g.avc420) return `${other}: the VM did not allow H.264`;
  return `${other} so far: the VM has sent no H.264 picture`;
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
