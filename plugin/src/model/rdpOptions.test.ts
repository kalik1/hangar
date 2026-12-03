import { describe, expect, it } from 'vitest';
import { chooseRdpOption, effectiveRdpSettings, parseRdpDefaults, rdpDefaultsText, reconnectNeeded } from './rdpOptions';

// The built-in defaults of spec #46 ("VM configuration").
const BUILT_IN = {
  autoResolution: true,
  h264: true,
  relativeMouse: true,
  audio: true,
  fileTransfer: true,
  printer: true,
  sharedFolder: false,
  captureFullscreen: true,
};

describe("the remote desktop console's effective settings", () => {
  it('are the built-in defaults when neither the VM nor the user says otherwise', () => {
    const s = effectiveRdpSettings(undefined, {});
    expect(s.values).toEqual(BUILT_IN);
    expect(new Set(Object.values(s.from))).toEqual(new Set(['built-in']));
  });
});

describe("the VM's defaults (hangar.magesgate.com/rdp-defaults)", () => {
  it("override the built-in ones; missing keys keep the built-in default", () => {
    const vm = parseRdpDefaults('{"h264": false, "sharedFolder": true}');
    expect(vm.problem).toBeUndefined();
    const s = effectiveRdpSettings(vm.values, {});
    expect(s.values).toEqual({ ...BUILT_IN, h264: false, sharedFolder: true });
    expect(s.from.h264).toBe('vm');
    expect(s.from.sharedFolder).toBe('vm');
    expect(s.from.audio).toBe('built-in');
  });

  it('ignore unknown keys, and keep them aside so that a save does not drop them', () => {
    const vm = parseRdpDefaults('{"audio": false, "microphone": true, "quality": "high"}');
    expect(vm.problem).toBeUndefined();
    expect(vm.values).toEqual({ audio: false });
    expect(vm.rest).toEqual({ microphone: true, quality: 'high' });
    expect(effectiveRdpSettings(vm.values, {}).values).toEqual({ ...BUILT_IN, audio: false });
  });

  it('ignore a known key whose value is not true or false, and say which', () => {
    const vm = parseRdpDefaults('{"h264": "false", "printer": 0, "audio": null, "fileTransfer": false}');
    expect(vm.values).toEqual({ fileTransfer: false });
    expect(vm.ignored).toEqual(['h264', 'printer', 'audio']);
    expect(effectiveRdpSettings(vm.values, {}).values).toEqual({ ...BUILT_IN, fileTransfer: false });
  });

  it('that are not a JSON object are all ignored: the built-in defaults apply', () => {
    for (const text of ['{"h264": false', 'h264=false', '[{"h264": false}]', '"h264"', 'null', '42']) {
      const vm = parseRdpDefaults(text);
      expect(vm.problem, text).toBe('not-an-object');
      expect(vm.values, text).toEqual({});
      expect(effectiveRdpSettings(vm.values, {}).values, text).toEqual(BUILT_IN);
    }
  });

  it('absent or empty mean none', () => {
    for (const text of [undefined, '', '  ']) {
      expect(parseRdpDefaults(text)).toEqual({ values: {}, rest: {}, ignored: [] });
    }
  });
});

describe("the user's choices", () => {
  it("override the VM's defaults and the built-in ones", () => {
    const vm = parseRdpDefaults('{"h264": false, "audio": false}').values;
    const s = effectiveRdpSettings(vm, { h264: true, sharedFolder: true });
    expect(s.values).toEqual({ ...BUILT_IN, h264: true, audio: false, sharedFolder: true });
    expect(s.from).toMatchObject({ h264: 'user', sharedFolder: 'user', audio: 'vm', printer: 'built-in' });
  });

  it("are kept as chosen, also the VM's own value: a later change of the VM's defaults does not override them", () => {
    const vm = parseRdpDefaults('{"h264": false}').values;
    let user = chooseRdpOption({}, 'h264', true);
    expect(user).toEqual({ h264: true });
    user = chooseRdpOption(user, 'audio', false);
    expect(user).toEqual({ h264: true, audio: false });
    // The user turns H.264 off: the VM's default too, still the user's choice.
    user = chooseRdpOption(user, 'h264', false);
    expect(user).toEqual({ h264: false, audio: false });
    expect(effectiveRdpSettings(vm, user).from.h264).toBe('user');
    // An administrator turns H.264 on for the VM later: this user keeps it off.
    expect(effectiveRdpSettings({ h264: true }, user).values.h264).toBe(false);
  });
});

describe('which changes need a reconnect', () => {
  const connectedWith = { ...BUILT_IN };

  it('none without a session: the next connection takes them', () => {
    expect(reconnectNeeded(null, { ...BUILT_IN, h264: false })).toEqual([]);
  });

  it('options negotiated when the session opens, changed since it opened', () => {
    expect(reconnectNeeded(connectedWith, { ...BUILT_IN, h264: false })).toEqual(['h264']);
    expect(reconnectNeeded(connectedWith, { ...BUILT_IN, h264: false, audio: false, printer: false, sharedFolder: true, relativeMouse: false, fileTransfer: false })).toEqual([
      'h264',
      'relativeMouse',
      'audio',
      'fileTransfer',
      'printer',
      'sharedFolder',
    ]);
  });

  it('not the options a session follows at once: automatic resolution, capture in fullscreen', () => {
    expect(reconnectNeeded(connectedWith, { ...BUILT_IN, autoResolution: false, captureFullscreen: false })).toEqual([]);
  });

  it('not a change undone: the session already has that value', () => {
    expect(reconnectNeeded({ ...BUILT_IN, h264: false }, { ...BUILT_IN, h264: false })).toEqual([]);
  });
});

describe("the VM's defaults, as Configure saves them", () => {
  it('writes the options that differ from the built-in defaults, in a fixed order', () => {
    expect(rdpDefaultsText({ ...BUILT_IN, sharedFolder: true, h264: false }, {})).toBe('{"h264":false,"sharedFolder":true}');
  });

  it('keeps the keys this Hangar does not know', () => {
    expect(rdpDefaultsText({ ...BUILT_IN, audio: false }, { microphone: true })).toBe('{"audio":false,"microphone":true}');
  });

  it('no annotation when every option is at its built-in default', () => {
    expect(rdpDefaultsText({ ...BUILT_IN }, {})).toBeNull();
  });

  it('reads back as it was saved', () => {
    const saved = rdpDefaultsText({ ...BUILT_IN, printer: false, captureFullscreen: false }, { later: 1 }) ?? undefined;
    const read = parseRdpDefaults(saved);
    expect(effectiveRdpSettings(read.values, {}).values).toEqual({ ...BUILT_IN, printer: false, captureFullscreen: false });
    expect(read.rest).toEqual({ later: 1 });
  });
});
