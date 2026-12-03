/*
 * A Web Audio stand-in for the sound player's tests (soundPlayer.test.ts,
 * RdpConsole.settings.test.tsx): it keeps the graph the player builds, the
 * buffers and when each one starts, so a test can tell at what level each
 * side of a sound reaches the speakers. A gain change takes its final value
 * at once.
 */

export interface Edge {
  to: FakeNode;
  output: number;
  input: number;
}

export class FakeNode {
  edges: Edge[] = [];
  constructor(readonly kind: 'source' | 'gain' | 'splitter' | 'merger' | 'destination') {}
  connect(to: FakeNode, output = 0, input = 0) {
    this.edges.push({ to, output, input });
    return to;
  }
  disconnect() {
    this.edges = [];
  }
}

export class FakeParam {
  constructor(public value: number) {}
  setTargetAtTime(v: number) {
    this.value = v;
    return this;
  }
  setValueAtTime(v: number) {
    this.value = v;
    return this;
  }
  cancelScheduledValues() {
    return this;
  }
}

export class FakeGain extends FakeNode {
  gain = new FakeParam(1);
  constructor() {
    super('gain');
  }
}

export class FakeBuffer {
  data: Float32Array[];
  constructor(readonly numberOfChannels: number, readonly length: number, readonly sampleRate: number) {
    this.data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  copyToChannel(from: Float32Array, channel: number) {
    this.data[channel].set(from);
  }
}

export class FakeSource extends FakeNode {
  buffer: FakeBuffer | null = null;
  startedAt: number | null = null;
  stopped = false;
  onended: (() => void) | null = null;
  constructor() {
    super('source');
  }
  start(at = 0) {
    this.startedAt = at;
  }
  stop() {
    this.stopped = true;
  }
}

export class FakeContext {
  currentTime = 5;
  state: 'suspended' | 'running' | 'closed' = 'suspended';
  calls: string[] = [];
  destination = new FakeNode('destination');
  sources: FakeSource[] = [];
  createGain() {
    return new FakeGain();
  }
  createChannelSplitter() {
    return new FakeNode('splitter');
  }
  createChannelMerger() {
    return new FakeNode('merger');
  }
  createBuffer(channels: number, length: number, rate: number) {
    return new FakeBuffer(channels, length, rate);
  }
  createBufferSource() {
    const s = new FakeSource();
    this.sources.push(s);
    return s;
  }
  async resume() {
    this.calls.push('resume');
    this.state = 'running';
  }
  async suspend() {
    this.calls.push('suspend');
    this.state = 'suspended';
  }
  async close() {
    this.calls.push('close');
    this.state = 'closed';
  }
}

/**
 * Where the given channel of a sound reaches the speakers: on which side
 * and at what level (the product of the gains on its way); null if it
 * does not.
 */
export function heard(from: FakeNode, channel: number): { side: number; level: number } | null {
  const walk = (node: FakeNode, ch: number | 'one', level: number): { side: number; level: number } | null => {
    if (node.kind === 'destination') return typeof ch === 'number' ? { side: ch, level } : null;
    for (const e of node.edges) {
      if (node.kind === 'splitter' && e.output !== ch) continue;
      const next = e.to.kind === 'merger' ? e.input : node.kind === 'splitter' ? 'one' : ch;
      const found = walk(e.to, next, level * (e.to instanceof FakeGain ? e.to.gain.value : 1));
      if (found) return found;
    }
    return null;
  };
  return walk(from, channel, 1);
}

/** A wave message of IronRDP: stereo 16-bit PCM, every sample the same. */
export function wave(frames: number, sampleRate = 48000, sample = 16384) {
  const data = new Uint8Array(frames * 4);
  const view = new DataView(data.buffer);
  for (let i = 0; i < frames * 2; i++) view.setInt16(i * 2, sample, true);
  return { type: 'wave', sampleRate, channels: 2, data };
}
