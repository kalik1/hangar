import { describe, expect, it } from 'vitest';
import { readDiagnostics, readUserChoices, settingsKey, writeDiagnostics, writeUserChoices } from './settings';

const memory = () => {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};

const broken = {
  getItem: () => {
    throw new Error('denied');
  },
  setItem: () => {
    throw new Error('denied');
  },
  removeItem: () => {
    throw new Error('denied');
  },
};

describe("the user's console choices in this browser", () => {
  it('are kept per cluster, folder and VM, next to the other console choices', () => {
    expect(settingsKey('main', 'demo', 'win11')).toBe('hangar.console.rdp-settings/main/demo/win11');
    const s = memory();
    writeUserChoices(settingsKey('main', 'demo', 'win11'), { h264: false }, s);
    expect(readUserChoices(settingsKey('main', 'demo', 'win11'), s)).toEqual({ h264: false });
    expect(readUserChoices(settingsKey('main', 'demo', 'win10'), s)).toEqual({});
    expect(readUserChoices(settingsKey('lab', 'demo', 'win11'), s)).toEqual({});
  });

  it('none left is no entry: back to the VM\'s defaults', () => {
    const s = memory();
    const key = settingsKey('main', 'demo', 'win11');
    writeUserChoices(key, { h264: false, audio: false }, s);
    writeUserChoices(key, {}, s);
    expect(s.m.size).toBe(0);
  });

  it('take only known options set to true or false from what the storage holds', () => {
    const s = memory();
    const key = settingsKey('main', 'demo', 'win11');
    s.m.set(key, '{"h264": false, "audio": "off", "later": true}');
    expect(readUserChoices(key, s)).toEqual({ h264: false });
    s.m.set(key, 'not json');
    expect(readUserChoices(key, s)).toEqual({});
  });

  it('work without storage: none are kept', () => {
    const key = settingsKey('main', 'demo', 'win11');
    expect(() => writeUserChoices(key, { h264: false }, broken)).not.toThrow();
    expect(readUserChoices(key, broken)).toEqual({});
    expect(readUserChoices(key, null)).toEqual({});
  });
});

describe('the Diagnostics switch', () => {
  it('is off unless turned on, for every remote desktop of this browser', () => {
    const s = memory();
    expect(readDiagnostics(s)).toBe(false);
    writeDiagnostics(true, s);
    expect(readDiagnostics(s)).toBe(true);
    expect([...s.m.keys()]).toEqual(['hangar.console.rdp-diagnostics']);
    writeDiagnostics(false, s);
    expect(s.m.size).toBe(0);
    expect(readDiagnostics(broken)).toBe(false);
  });
});
