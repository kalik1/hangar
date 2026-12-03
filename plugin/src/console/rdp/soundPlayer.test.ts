import { describe, expect, it } from 'vitest';
import { SoundContext, soundPlayer } from './soundPlayer';
import { FakeContext, heard, wave } from './webAudio.fixture';

function player() {
  const contexts: FakeContext[] = [];
  const p = soundPlayer(() => {
    const c = new FakeContext();
    contexts.push(c);
    return c as unknown as SoundContext;
  });
  return { p, contexts, ctx: () => contexts[contexts.length - 1] };
}

describe('the sound player', () => {
  it('makes the audio output at the first Connect and wakes it at each one', () => {
    const { p, contexts } = player();
    expect(contexts).toHaveLength(0);
    p.start();
    p.start();
    expect(contexts).toHaveLength(1);
    expect(contexts[0].calls).toEqual(['resume', 'resume']);
  });

  it("plays each block at the guest's sample rate, the next one right after it", () => {
    const { p, ctx } = player();
    p.start();
    p.play(wave(960)); // 20 ms
    p.play(wave(441, 44100)); // 10 ms
    const [a, b] = ctx().sources;
    expect(a.buffer).toMatchObject({ numberOfChannels: 2, length: 960, sampleRate: 48000 });
    expect(Array.from(a.buffer!.data[0].slice(0, 2))).toEqual([0.5, 0.5]);
    expect(a.startedAt).toBeCloseTo(5.1, 9);
    expect(b.buffer).toMatchObject({ length: 441, sampleRate: 44100 });
    expect(b.startedAt).toBeCloseTo(5.12, 9);
  });

  it('left stays left and right stays right, at full volume until the guest says otherwise', () => {
    const { p, ctx } = player();
    p.start();
    p.play(wave(960));
    const s = ctx().sources[0];
    expect(heard(s, 0)).toEqual({ side: 0, level: 1 });
    expect(heard(s, 1)).toEqual({ side: 1, level: 1 });
  });

  it("follows the guest's volume on each side", () => {
    const { p, ctx } = player();
    p.start();
    p.play({ type: 'volume', left: 0.5, right: 1 });
    p.play(wave(960));
    const s = ctx().sources[0];
    expect(heard(s, 0)!.level).toBeCloseTo(0.316, 3); // 10 dB lower
    expect(heard(s, 1)!.level).toBe(1);
  });

  it('mute silences both sides at once, also the sound already waiting; unmute brings it back', () => {
    const { p, ctx } = player();
    p.start();
    p.play(wave(960));
    const s = ctx().sources[0];
    p.setMuted(true);
    expect(heard(s, 0)!.level).toBe(0);
    expect(heard(s, 1)!.level).toBe(0);
    p.setMuted(false);
    expect(heard(s, 0)!.level).toBe(1);
  });

  it('muted before the session starts, its sound starts muted', () => {
    const { p, ctx } = player();
    p.setMuted(true);
    p.start();
    p.play(wave(960));
    expect(heard(ctx().sources[0], 0)!.level).toBe(0);
  });

  it('when the guest closes its sound, the next sound starts again a moment later', () => {
    const { p, ctx } = player();
    p.start();
    p.play(wave(960));
    p.play({ type: 'close' });
    ctx().currentTime = 5.05;
    p.play(wave(960));
    expect(ctx().sources[1].startedAt).toBeCloseTo(5.15, 9);
  });

  it('a new session starts at full volume, whatever the last one set', () => {
    const { p, ctx } = player();
    p.start();
    p.play({ type: 'volume', left: 0.2, right: 0.2 });
    p.stop();
    p.start();
    p.play(wave(960));
    expect(heard(ctx().sources[0], 0)!.level).toBe(1);
  });

  it('when the session ends, the sound still waiting stops and the output sleeps', () => {
    const { p, ctx } = player();
    p.start();
    p.play(wave(960));
    p.play(wave(960));
    p.stop();
    expect(ctx().sources.map(s => s.stopped)).toEqual([true, true]);
    expect(ctx().calls).toEqual(['resume', 'suspend']);
  });

  it('sound arriving after the session ended is not kept for the next one', () => {
    const { p, ctx } = player();
    p.start();
    p.stop();
    p.play(wave(960)); // IronRDP was still closing
    p.play({ type: 'volume', left: 0, right: 0 });
    expect(ctx().sources).toHaveLength(0);
    p.start();
    p.play(wave(960));
    expect(ctx().sources).toHaveLength(1);
    expect(heard(ctx().sources[0], 0)!.level).toBe(1);
  });

  it('closing the console closes the output', () => {
    const { p, ctx } = player();
    p.start();
    p.close();
    expect(ctx().calls).toEqual(['resume', 'close']);
  });

  it('ignores what it does not know, and empty blocks', () => {
    const { p, ctx } = player();
    p.start();
    p.play({ type: 'pitch', value: 2 });
    p.play(null);
    p.play(wave(0));
    expect(ctx().sources).toHaveLength(0);
  });

  it('without Web Audio in the browser, there is no sound to ask the guest for', () => {
    const p = soundPlayer(null);
    expect(p.available).toBe(false);
    expect(() => {
      p.start();
      p.play(wave(960));
      p.setMuted(true);
      p.stop();
      p.close();
    }).not.toThrow();
  });

  it('an output the browser refuses to make (too many open) leaves the console without sound', () => {
    const p = soundPlayer(() => {
      throw new Error('NotSupportedError');
    });
    expect(() => {
      p.start();
      p.play(wave(960));
    }).not.toThrow();
  });
});
