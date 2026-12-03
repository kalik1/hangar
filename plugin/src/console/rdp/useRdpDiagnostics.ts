/*
 * What the remote desktop's Diagnostics panel shows, gathered only while it
 * is shown (the hook lives in the panel): the session's steps, the VM's
 * address from the guest bridge's rdpprobe, the graphics the VM confirmed
 * and the codecs it sends (the session's report), whether this browser
 * decodes H.264 and whether IronRDP opened a decoder (taps.ts), the
 * websocket's throughput (socket.ts watchSocket), and IronRDP's log lines.
 */

import React from 'react';
import type { RdpConsoleSettings } from '../../model/rdpOptions';
import type { SessionState } from '../session';
import type { RdpCheck } from './availability';
import {
  appendLog,
  Counters,
  DecoderInfo,
  GraphicsCodecs,
  ironRdpLine,
  keepSamples,
  ratesOf,
  Sample,
  VideoStats,
} from './diagnostics';
import type { DesktopSize } from './signIn';
import type { SocketWatch } from './socket';
import { watchConsole, watchVideoDecoders } from './taps';

export interface LogLine {
  at: number;
  /** Hangar's own line, or IronRDP's level. */
  source: 'Hangar' | string;
  text: string;
}

export interface Diagnostics {
  /** When the current or last connection started and opened (ms). */
  startedAt: number | null;
  openedAt: number | null;
  /** H.264 decodable here: Constrained Baseline through WebCodecs. */
  browserH264: 'yes' | 'no' | 'unknown';
  decoder: DecoderInfo | null;
  /** The graphics the VM confirmed and the codecs it sent; null until it confirms them (kept after the session ends). */
  graphics: GraphicsCodecs | null;
  /** Turned on during the session: a decoder opened before is not known. */
  joinedLate: boolean;
  totals: Counters;
  /** Per second over the last seconds; null until two samples. */
  rates: Counters | null;
  /** How fast H.264 video was shown, about a second each, the latest last: only the seconds with pictures. */
  video: VideoStats[];
  probe: RdpCheck | null;
  log: LogLine[];
  now: number;
}

export interface DiagnosticsSource {
  namespace: string;
  name: string;
  session: SessionState;
  /** The settings the connection started with; null without one. */
  settings: RdpConsoleSettings | null;
  resolution: DesktopSize | null;
  /** The current or last connection's websocket. */
  watch: () => SocketWatch | null;
  /** The running session's graphics (RemoteDesktop.graphicsCodecs); null without them. */
  graphics?: () => GraphicsCodecs | null;
  /** Measures the running session's video, or stops, and tells the last measure (RemoteDesktop.videoStats). */
  video?: (on: boolean) => VideoStats | null;
  /** The guest bridge's rdpprobe (probe.ts readRdpProbe). */
  readProbe: (namespace: string, name: string) => Promise<RdpCheck>;
  /** The page's globals (window): VideoDecoder and console. */
  scope?: { VideoDecoder?: unknown; console: Console };
}

const ZERO: Counters = { received: 0, sent: 0, pictures: 0, videoBytes: 0 };
const SAMPLE_EVERY_MS = 1000;
/** The seconds of video the report keeps. */
const VIDEO_SECONDS = 30;

async function browserDecodesH264(scope: { VideoDecoder?: unknown }): Promise<'yes' | 'no'> {
  const D = scope.VideoDecoder as { isConfigSupported?: (c: object) => Promise<{ supported?: boolean }> } | undefined;
  if (typeof D?.isConfigSupported !== 'function') return 'no';
  try {
    // IronRDP's last resort codec string (Constrained Baseline, level 3.1).
    return (await D.isConfigSupported({ codec: 'avc1.42E01F' })).supported ? 'yes' : 'no';
  } catch {
    return 'no';
  }
}

export function useRdpDiagnostics(src: DiagnosticsSource): Diagnostics {
  const scope = src.scope ?? (window as unknown as { VideoDecoder?: unknown; console: Console });
  const [d, setD] = React.useState<Diagnostics>(() => ({
    startedAt: null,
    openedAt: null,
    browserH264: 'unknown',
    decoder: null,
    graphics: null,
    joinedLate: false,
    totals: ZERO,
    rates: null,
    video: [],
    probe: null,
    log: [],
    now: Date.now(),
  }));
  const video = React.useRef({ pictures: 0, videoBytes: 0 });
  const samples = React.useRef<Sample[]>([]);
  /** The graphics version the log has told, for this connection. */
  const confirmedSaid = React.useRef<string | null>(null);
  const live = React.useRef(src);
  live.current = src;
  const log = React.useCallback((source: string, text: string) => {
    setD(x => ({ ...x, log: appendLog(x.log, { at: Date.now(), source, text }) }));
  }, []);

  // What the page tells: the decoders IronRDP opens, IronRDP's log lines.
  React.useEffect(() => {
    let alive = true;
    browserDecodesH264(scope).then(r => alive && setD(x => ({ ...x, browserH264: r })));
    const stopDecoders = watchVideoDecoders(scope, {
      configured: info => {
        setD(x => ({ ...x, decoder: info }));
        log('Hangar', `IronRDP opened an H.264 decoder: ${info.codec}${info.width ? ` ${info.width}×${info.height}` : ''}`);
      },
      chunk: bytes => {
        video.current.videoBytes += bytes;
      },
      picture: () => {
        video.current.pictures += 1;
      },
    });
    const stopConsole = watchConsole(scope.console as unknown as Record<string, (...a: unknown[]) => void>, text => {
      const line = ironRdpLine(text);
      // Logged from inside IronRDP's calls: the state changes after them.
      if (line) setTimeout(() => alive && log(line.level, line.text));
    });
    return () => {
      alive = false;
      stopDecoders();
      stopConsole();
    };
    // Once, while the panel is shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The session's steps.
  const { phase, epoch, message } = src.session;
  const first = React.useRef(true);
  React.useEffect(() => {
    const now = Date.now();
    if (first.current) {
      first.current = false;
      // Turned on during a session: when it started is not known.
      if (phase === 'connecting' || phase === 'connected') {
        setD(x => ({ ...x, joinedLate: true }));
        log('Hangar', 'Diagnostics turned on during the session');
        return;
      }
    }
    if (phase === 'connecting') {
      video.current = { pictures: 0, videoBytes: 0 };
      samples.current = [];
      confirmedSaid.current = null;
      setD(x => ({ ...x, startedAt: now, openedAt: null, decoder: null, graphics: null, joinedLate: false, totals: ZERO, rates: null, video: [] }));
      log('Hangar', 'Connecting through the guest bridge');
    } else if (phase === 'connected') {
      setD(x => ({ ...x, openedAt: now }));
      log('Hangar', 'The session opened');
    } else if (phase === 'stopped') {
      log('Hangar', `The session ended: ${message ?? 'no reason given'}`);
    }
    // A step per phase of a connection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, epoch]);

  React.useEffect(() => {
    if (src.resolution) log('Hangar', `The desktop is ${src.resolution.width}×${src.resolution.height}`);
  }, [src.resolution, log]);

  // The guest's address and RDP security, from the guest bridge, once per connection.
  const running = phase !== 'idle';
  React.useEffect(() => {
    if (!running) return;
    let alive = true;
    live.current
      .readProbe(src.namespace, src.name)
      .then(probe => alive && setD(x => ({ ...x, probe })))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [running, epoch, src.namespace, src.name]);

  // Throughput (the websocket's and the video's totals), the session's graphics and its video, every second.
  React.useEffect(() => {
    let closedSaid: SocketWatch | null = null;
    const tick = () => {
      const now = Date.now();
      const w = live.current.watch();
      const traffic = w?.traffic() ?? { received: 0, sent: 0 };
      const totals = { ...traffic, ...video.current };
      samples.current = keepSamples([...samples.current, { at: now, ...totals }], now);
      const graphics = live.current.graphics?.() ?? null;
      const measured = live.current.video?.(true) ?? null;
      setD(x => ({
        ...x,
        totals,
        rates: ratesOf(samples.current, now),
        now,
        graphics: graphics ?? x.graphics,
        video: measured?.received ? appendLog(x.video, measured, VIDEO_SECONDS) : x.video,
      }));
      if (graphics && confirmedSaid.current !== graphics.version) {
        confirmedSaid.current = graphics.version;
        log('Hangar', `The VM confirmed version ${graphics.version} of the graphics pipeline, ${graphics.avc420 ? 'with' : 'without'} H.264`);
      }
      const closed = w?.closed();
      if (w && closed && closedSaid !== w) {
        closedSaid = w;
        log('Hangar', `The websocket closed: ${closed.code}${closed.reason ? ` ${closed.reason}` : ''}`);
      }
    };
    tick();
    const id = setInterval(tick, SAMPLE_EVERY_MS);
    return () => {
      clearInterval(id);
      live.current.video?.(false);
    };
  }, [log]);

  return d;
}
