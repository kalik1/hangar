import { describe, expect, it } from 'vitest';
import { pcmChannels, placeBlock, volumeGain } from './sound';

const dB = (gain: number) => 20 * Math.log10(gain);

describe("the guest's volume", () => {
  it('full volume plays the sound as it comes, silence mutes it', () => {
    expect(volumeGain(1)).toBe(1);
    expect(volumeGain(0)).toBe(0);
  });

  // MS-RDPEA 2.2.2.2: the level is logarithmic, equal steps sound equally
  // louder. A sound 10 dB lower is heard as half as loud (Stevens), so each
  // halving of the level takes 10 dB off.
  it('half the level is half as loud: 10 dB lower; a quarter 20 dB, a tenth about 33 dB', () => {
    expect(dB(volumeGain(0.5))).toBeCloseTo(-10, 1);
    expect(dB(volumeGain(0.25))).toBeCloseTo(-20, 1);
    expect(dB(volumeGain(0.1))).toBeCloseTo(-33.2, 1);
  });

  it('a level outside 0 to 1 is taken as the nearest end', () => {
    expect(volumeGain(1.5)).toBe(1);
    expect(volumeGain(-0.2)).toBe(0);
    expect(volumeGain(Number.NaN)).toBe(0);
  });
});

describe('PCM from the guest', () => {
  /** 16-bit little-endian samples, as RDP sends them. */
  const s16le = (...samples: number[]) => {
    const out = new Uint8Array(samples.length * 2);
    const view = new DataView(out.buffer);
    samples.forEach((v, i) => view.setInt16(i * 2, v, true));
    return out;
  };

  it('interleaved stereo becomes a left and a right channel, from -1 to just under 1', () => {
    // Frames: (lowest, highest), (0, -16384), (16384, 1)
    const [left, right] = pcmChannels(s16le(-32768, 32767, 0, -16384, 16384, 1), 2);
    expect(Array.from(left)).toEqual([-1, 0, 0.5]);
    expect(Array.from(right)).toEqual([32767 / 32768, -0.5, 1 / 32768]);
  });

  it('reads the bytes where IronRDP put them, also inside a larger buffer', () => {
    const big = new Uint8Array(10);
    big.set(s16le(256, -256), 3);
    const [left, right] = pcmChannels(big.subarray(3, 7), 2);
    expect(Array.from(left)).toEqual([256 / 32768]);
    expect(Array.from(right)).toEqual([-256 / 32768]);
  });

  it('mono plays on both sides', () => {
    const [left, right] = pcmChannels(s16le(8192, -8192), 1);
    expect(Array.from(left)).toEqual([0.25, -0.25]);
    expect(Array.from(right)).toEqual([0.25, -0.25]);
  });

  it('an incomplete last frame is left out', () => {
    const data = new Uint8Array([...s16le(16384, 16384), 1, 2, 3]);
    const [left, right] = pcmChannels(data, 2);
    expect(left.length).toBe(1);
    expect(right.length).toBe(1);
  });
});

describe('the sound on the timeline', () => {
  // Times in seconds on the audio clock; blocks of 20 ms.
  const expectPlaced = (placed: { at: number; end: number } | null, at: number, end: number) => {
    expect(placed).not.toBeNull();
    expect(placed!.at).toBeCloseTo(at, 9);
    expect(placed!.end).toBeCloseTo(end, 9);
  };

  it('the first block starts 100 ms after it arrives: room for the network to be late', () => {
    expectPlaced(placeBlock(null, 10, 0.02), 10.1, 10.12);
  });

  it('each next block follows the last one without a gap', () => {
    expectPlaced(placeBlock(10.12, 10.05, 0.02), 10.12, 10.14);
    expectPlaced(placeBlock(10.14, 10.135, 0.02), 10.14, 10.16);
  });

  it('after the sound ran out (the guest paused, the network was late), starts again 100 ms later', () => {
    expectPlaced(placeBlock(10.12, 10.3, 0.02), 10.4, 10.42);
  });

  it('a block that would play more than half a second late is dropped: the sound keeps up with the picture', () => {
    expectPlaced(placeBlock(10.5, 10.05, 0.02), 10.5, 10.52);
    expect(placeBlock(10.6, 10.05, 0.02)).toBeNull();
  });
});
