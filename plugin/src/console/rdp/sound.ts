/*
 * The remote desktop's sound, the pure part: what IronRDP's audio
 * callback delivers (uncompressed PCM, the guest's volume), turned into
 * what Web Audio plays (soundPlayer.ts).
 */

/**
 * The exponent from the guest's volume level to an amplitude gain: each
 * halving of the level is 10 dB lower, heard as half as loud.
 */
const LOUDNESS_EXPONENT = Math.log2(10) / 2;

/**
 * The amplitude gain for one of the guest's volume levels (IronRDP's
 * volume messages: 0 silence, 1 full volume). RDP's level is logarithmic
 * (MS-RDPEA 2.2.2.2: equal steps sound equally louder), so the level is
 * the loudness heard: half the level sounds half as loud, 10 dB lower.
 */
export function volumeGain(level: number): number {
  if (!(level > 0)) return 0;
  if (level >= 1) return 1;
  return level ** LOUDNESS_EXPONENT;
}

/**
 * One block of IronRDP's PCM (interleaved signed 16-bit little-endian
 * samples) as one array of samples from -1 to 1 per channel, at least two:
 * mono plays on both sides. An incomplete last frame is left out.
 */
export function pcmChannels(data: Uint8Array, channels: number): Float32Array[] {
  const n = Math.max(1, Math.floor(channels));
  const frames = Math.floor(data.byteLength / (2 * n));
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = Array.from({ length: n }, () => new Float32Array(frames));
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < n; c++) out[c][f] = view.getInt16((f * n + c) * 2, true) / 32768;
  }
  return n === 1 ? [out[0], out[0]] : out;
}

/**
 * How long after the sound starts (or starts again) its first block
 * plays, in seconds: room for blocks the network brings late. Behind the
 * picture by as much, well within what is heard as in sync.
 */
export const SOUND_LEAD_S = 0.1;
/** At most this much sound waits to play, in seconds; a block beyond it is dropped. */
export const SOUND_MAX_AHEAD_S = 0.5;

/** Where a block plays on the audio clock (seconds). */
export interface PlacedBlock {
  at: number;
  /** Where the next block follows. */
  end: number;
}

/**
 * Where a block of `duration` seconds plays, the audio clock at `now` and
 * the sound so far ending at `end` (null: none yet, or the guest closed
 * it): right after the last block, or SOUND_LEAD_S from now when the
 * sound has run out. Null drops the block: with more than
 * SOUND_MAX_AHEAD_S waiting (the guest sends faster than this computer
 * plays, or the page was held up), the sound would lag ever more.
 */
export function placeBlock(end: number | null, now: number, duration: number): PlacedBlock | null {
  if (end === null || end < now) return { at: now + SOUND_LEAD_S, end: now + SOUND_LEAD_S + duration };
  if (end + duration - now > SOUND_MAX_AHEAD_S) return null;
  return { at: end, end: end + duration };
}
