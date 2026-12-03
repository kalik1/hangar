import { describe, expect, it } from 'vitest';
import { appendLog, formatBitRate, formatBytes, formatDuration, graphicsText, ironRdpLine, keepSamples, pictureCodec, ratesOf, videoText } from './diagnostics';

describe('throughput', () => {
  const s = (at: number, received: number, sent: number, pictures = 0, videoBytes = 0) => ({ at, received, sent, pictures, videoBytes });

  it('is the bytes per second over the last seconds, from the running totals', () => {
    const samples = [s(0, 0, 0), s(1000, 125_000, 1000, 30, 100_000), s(2000, 250_000, 2000, 60, 200_000)];
    expect(ratesOf(samples, 2000)).toEqual({ received: 125_000, sent: 1000, pictures: 30, videoBytes: 100_000 });
  });

  it('forgets what is older than the window', () => {
    const samples = [s(0, 0, 0), s(1000, 10_000_000, 0), s(7000, 10_100_000, 600)];
    // Window of 5 s ending at 7 s: only the 7 s sample is inside, plus the last one before it.
    expect(ratesOf(samples, 7000, 5000)).toEqual({ received: 100_000 / 6, sent: 100, pictures: 0, videoBytes: 0 });
  });

  it('keeps only the samples the window needs', () => {
    const samples = [0, 1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000].map(at => s(at, at * 10, at));
    const kept = keepSamples(samples, 8000);
    expect(kept.map(k => k.at)).toEqual([3000, 4000, 5000, 6000, 7000, 8000]);
    expect(ratesOf(kept, 8000)).toEqual(ratesOf(samples, 8000));
  });

  it('needs two samples', () => {
    expect(ratesOf([], 1000)).toBeNull();
    expect(ratesOf([s(0, 10, 10)], 1000)).toBeNull();
  });

  it('reads in bits per second and bytes', () => {
    expect(formatBitRate(0)).toBe('0 bit/s');
    expect(formatBitRate(50)).toBe('400 bit/s');
    expect(formatBitRate(1000)).toBe('8.0 kbit/s');
    expect(formatBitRate(125_000)).toBe('1.0 Mbit/s');
    expect(formatBitRate(200_000_000)).toBe('1.6 Gbit/s');
    expect(formatBytes(12)).toBe('12 B');
    expect(formatBytes(1500)).toBe('1.5 kB');
    expect(formatBytes(2_000_000)).toBe('2.0 MB');
    expect(formatBytes(3_200_000_000)).toBe('3.2 GB');
  });

  it('reads durations in hours, minutes and seconds', () => {
    expect(formatDuration(0)).toBe('0 s');
    expect(formatDuration(59_400)).toBe('59 s');
    expect(formatDuration(123_000)).toBe('2 min 03 s');
    expect(formatDuration(3_723_000)).toBe('1 h 02 min 03 s');
  });
});

describe("the picture's codec", () => {
  // What Hangar's IronRDP patch graphics-codecs reports: the confirmed set and the updates by codec.
  const v107 = (updates: Record<string, number>) => ({ version: '10.7', avc420: true, avc444: true, updates });

  it('is H.264 once the VM sends it, with the decoder IronRDP opened, and the other codecs it uses', () => {
    expect(
      pictureCodec({ h264: true, browser: 'yes', graphics: v107({ avc420: 900, clearCodec: 4 }), decoder: { codec: 'avc1.42E033', width: 1920, height: 1080 } })
    ).toBe('H.264 (AVC 4:2:0, avc1.42E033), 1920×1080, decoded by the browser; also ClearCodec');
    expect(pictureCodec({ h264: true, browser: 'unknown', graphics: v107({ avc420: 3 }) })).toBe('H.264 (AVC 4:2:0), decoded by the browser');
    // Without the session's report (Diagnostics opened before the VM confirmed): the decoder IronRDP opened.
    expect(pictureCodec({ h264: true, browser: 'unknown', decoder: { codec: 'avc1.42E01F' } })).toBe('H.264 (AVC 4:2:0, avc1.42E01F), decoded by the browser');
  });

  it("is RDP's other codecs otherwise, by name, and says why", () => {
    const planar = v107({ planar: 12, clearCodec: 3, progressive: 2 });
    expect(pictureCodec({ h264: false, browser: 'yes', graphics: planar })).toBe("RDP's other codecs (ClearCodec, Planar, RemoteFX Progressive): H.264 is off in the settings");
    expect(pictureCodec({ h264: true, browser: 'no', graphics: planar })).toBe("RDP's other codecs (ClearCodec, Planar, RemoteFX Progressive): this browser does not decode H.264");
    expect(pictureCodec({ h264: true, browser: 'yes', graphics: { ...planar, version: '8', avc420: false, avc444: false } })).toBe(
      "RDP's other codecs (ClearCodec, Planar, RemoteFX Progressive): the VM did not allow H.264"
    );
    expect(pictureCodec({ h264: true, browser: 'yes', graphics: planar })).toBe("RDP's other codecs (ClearCodec, Planar, RemoteFX Progressive) so far: the VM has sent no H.264 picture");
    expect(pictureCodec({ h264: true, browser: 'no' })).toBe("RDP's other codecs: this browser does not decode H.264");
  });

  it('says when the VM sends H.264 4:4:4, which the browser cannot draw, and the policy behind it', () => {
    expect(pictureCodec({ h264: true, browser: 'yes', graphics: v107({ avc444: 40, planar: 1 }) })).toBe(
      'H.264 4:4:4 (AVC444), which this browser cannot draw: the VM has the policy “Prioritize H.264/AVC 444 graphics mode for Remote Desktop connections” on; also Planar'
    );
  });

  it('is unknown without a session', () => {
    expect(pictureCodec(null)).toBe('No session');
  });
});

describe('the graphics the VM confirmed', () => {
  it('names the version of the graphics pipeline and whether it allows H.264, with the updates by codec', () => {
    expect(graphicsText({ version: '10.7', avc420: true, avc444: true, updates: { avc420: 1204, clearCodec: 33 } })).toBe(
      'Version 10.7, H.264 allowed; updates: H.264 4:2:0 1204, ClearCodec 33'
    );
    expect(graphicsText({ version: '8', avc420: false, avc444: false, updates: {} })).toBe('Version 8, without H.264; no update yet');
  });

  it('is not known before the VM confirms it, or with a client that does not tell', () => {
    expect(graphicsText(null)).toBe('Not confirmed yet');
  });
});

describe('how fast the video is shown', () => {
  // What Hangar's IronRDP patch video-stats reports (crates/ironrdp-web/src/video_stats.rs).
  it('says where the time goes, and that a step did not run', () => {
    expect(
      videoText({
        seconds: 1.004,
        received: 30,
        decoded: 29,
        painted: 28,
        flushes: 1,
        replayed: 120,
        opened: 0,
        decode: { median: 2.94, longest: 14.6 },
        copy: { median: 0.9, longest: 2.1 },
        convert: { median: 3.61, longest: 11.2 },
        paint: null,
        format: 'NV12',
      })
    ).toBe(
      'in 1.0 s received 30, decoded 29, painted 28; ' +
        'decode 2.9 ms (longest 15), copy 0.9 ms (longest 2), convert 3.6 ms (longest 11), paint none; ' +
        'flushes 1, replayed 120, decoders opened 0; pictures NV12'
    );
  });
});

describe("IronRDP's log", () => {
  it("takes IronRDP's lines from the browser's console, with their level", () => {
    expect(ironRdpLine('2026-12-03T07:01:02.123456Z  INFO ironrdp_web::session: Connected!')).toEqual({
      level: 'INFO',
      text: 'ironrdp_web::session: Connected!',
    });
    expect(ironRdpLine('2026-12-03T07:01:02.123Z  WARN connect{x=1}: ironrdp_connector::credssp: retry')).toEqual({
      level: 'WARN',
      text: 'connect{x=1}: ironrdp_connector::credssp: retry',
    });
    expect(ironRdpLine('2026-12-03T07:01:02Z ERROR iron_remote_desktop: failed')).toEqual({ level: 'ERROR', text: 'iron_remote_desktop: failed' });
  });

  it("leaves the page's other console lines out", () => {
    expect(ironRdpLine('[HMR] connected')).toBeNull();
    expect(ironRdpLine('2026-12-03T07:01:02Z  INFO headlamp: hello')).toBeNull();
    expect(ironRdpLine(undefined)).toBeNull();
  });

  it('keeps the last lines only', () => {
    let log: string[] = [];
    for (let i = 0; i < 7; i++) log = appendLog(log, `line ${i}`, 5);
    expect(log).toEqual(['line 2', 'line 3', 'line 4', 'line 5', 'line 6']);
  });
});
