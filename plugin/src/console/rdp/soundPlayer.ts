/*
 * The remote desktop's sound through Web Audio: IronRDP hands each block
 * of the guest's PCM to the audio callback (its audioPlayback extension),
 * the player puts it on the audio clock right after the last one
 * (sound.ts), each side at the guest's volume, everything through one
 * mute. Browsers start a page's sound only from a click: the console calls
 * start() in the Connect click.
 */

import { pcmChannels, placeBlock, volumeGain } from './sound';

/** The parts of Web Audio's AudioContext the player uses. */
export type SoundContext = Pick<
  AudioContext,
  | 'currentTime'
  | 'destination'
  | 'createGain'
  | 'createBuffer'
  | 'createBufferSource'
  | 'createChannelSplitter'
  | 'createChannelMerger'
  | 'resume'
  | 'suspend'
  | 'close'
>;

/** What IronRDP's audio callback receives (iron-remote-desktop-rdp's README, "Audio playback"). */
export type AudioMessage =
  | { type: 'wave'; sampleRate: number; channels: number; data: Uint8Array }
  | { type: 'volume'; left: number; right: number }
  | { type: 'close' };

export interface SoundPlayer {
  /** The browser plays sound (Web Audio): only then the session asks the guest for it. */
  available: boolean;
  /**
   * A session starts, in the Connect click: makes the audio output the
   * first time, wakes it, full volume until the guest says otherwise.
   */
  start(): void;
  /** IronRDP's audio callback. */
  play(message: unknown): void;
  /** Mute or unmute, at once. */
  setMuted(muted: boolean): void;
  /** The session ended: the sound still waiting stops, the output sleeps. */
  stop(): void;
  /** The console goes away. */
  close(): void;
}

/** A level change glides over about this long (seconds) instead of clicking. */
const GLIDE_S = 0.015;

interface Output {
  ctx: SoundContext;
  /** Where every block goes: split into left and right. */
  input: AudioNode;
  left: GainNode;
  right: GainNode;
  mute: GainNode;
}

function makeOutput(ctx: SoundContext): Output {
  const input = ctx.createChannelSplitter(2);
  const left = ctx.createGain();
  const right = ctx.createGain();
  const merger = ctx.createChannelMerger(2);
  const mute = ctx.createGain();
  input.connect(left, 0);
  input.connect(right, 1);
  left.connect(merger, 0, 0);
  right.connect(merger, 0, 1);
  merger.connect(mute);
  mute.connect(ctx.destination);
  return { ctx, input, left, right, mute };
}

const set = (param: AudioParam, value: number, now: number) => param.setTargetAtTime(value, now, GLIDE_S);

/** The browser's Web Audio, where there is one. */
export function browserAudioContext(): (() => SoundContext) | null {
  if (typeof window === 'undefined' || typeof window.AudioContext !== 'function') return null;
  return () => new window.AudioContext({ latencyHint: 'interactive' });
}

/** A sound player on `makeContext` (null: this browser plays no sound). */
export function soundPlayer(makeContext: (() => SoundContext) | null = browserAudioContext()): SoundPlayer {
  let out: Output | null = null;
  let muted = false;
  /** Between start() and stop(): a session's sound is welcome. */
  let session = false;
  /** Where the sound waiting to play ends on the audio clock; null when none. */
  let end: number | null = null;
  const playing = new Set<AudioBufferSourceNode>();

  const silence = () => {
    for (const s of playing) {
      try {
        s.stop();
      } catch {
        // Already stopped (older browsers throw): nothing to do.
      }
    }
    playing.clear();
    end = null;
  };

  const wave = (o: Output, m: Extract<AudioMessage, { type: 'wave' }>) => {
    if (!(m.data instanceof Uint8Array) || !(m.sampleRate > 0)) return;
    const [left, right] = pcmChannels(m.data, m.channels);
    const frames = left.length;
    if (!frames) return;
    const placed = placeBlock(end, o.ctx.currentTime, frames / m.sampleRate);
    if (!placed) return;
    const buffer = o.ctx.createBuffer(2, frames, m.sampleRate);
    buffer.copyToChannel(left, 0);
    buffer.copyToChannel(right, 1);
    const source = o.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(o.input);
    source.onended = () => playing.delete(source);
    source.start(placed.at);
    playing.add(source);
    end = placed.end;
  };

  return {
    available: makeContext !== null,
    start() {
      if (!out && makeContext) {
        try {
          out = makeOutput(makeContext());
        } catch {
          // The browser would not make one (too many open): no sound.
          out = null;
        }
      }
      if (!out) return;
      session = true;
      out.ctx.resume().catch(() => undefined);
      const now = out.ctx.currentTime;
      set(out.left.gain, 1, now);
      set(out.right.gain, 1, now);
      set(out.mute.gain, muted ? 0 : 1, now);
      end = null;
    },
    play(message) {
      const m = message as AudioMessage | null;
      // After stop(), what IronRDP still delivers would play at the next session.
      if (!out || !session || !m || typeof m !== 'object') return;
      if (m.type === 'wave') wave(out, m);
      else if (m.type === 'volume') {
        const now = out.ctx.currentTime;
        set(out.left.gain, volumeGain(m.left), now);
        set(out.right.gain, volumeGain(m.right), now);
      } else if (m.type === 'close') end = null;
    },
    setMuted(on) {
      muted = on;
      if (out) set(out.mute.gain, on ? 0 : 1, out.ctx.currentTime);
    },
    stop() {
      session = false;
      silence();
      out?.ctx.suspend().catch(() => undefined);
    },
    close() {
      session = false;
      silence();
      out?.ctx.close().catch(() => undefined);
      out = null;
    },
  };
}
