import { describe, expect, it } from 'vitest';
import {
  connectionDesktopSize,
  coolDownKey,
  readCoolUntil,
  readUserName,
  userNameKey,
  writeCoolUntil,
  writeUserName,
} from './signIn';

const memory = () => {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};

describe('the remembered user name', () => {
  it('is kept per cluster, folder and VM, next to the other console choices', () => {
    expect(userNameKey('main', 'demo', 'win11')).toBe('hangar.console.rdp-user/main/demo/win11');
    const s = memory();
    writeUserName(userNameKey('main', 'demo', 'win11'), 'CORP\\alice', s);
    expect(readUserName(userNameKey('main', 'demo', 'win11'), s)).toBe('CORP\\alice');
    expect(readUserName(userNameKey('main', 'demo', 'win10'), s)).toBe('');
    expect(readUserName(userNameKey('lab', 'demo', 'win11'), s)).toBe('');
    expect([...s.m.keys()]).toEqual(['hangar.console.rdp-user/main/demo/win11']);
  });

  it('is forgotten when cleared, and works without storage', () => {
    const s = memory();
    const key = userNameKey('main', 'demo', 'win11');
    writeUserName(key, 'alice', s);
    writeUserName(key, '  ', s);
    expect(s.m.size).toBe(0);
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
    expect(readUserName(key, broken)).toBe('');
    expect(() => writeUserName(key, 'alice', broken)).not.toThrow();
    expect(readUserName(key, null)).toBe('');
  });
});

describe('the desktop size of a connection', () => {
  it("is the console's screen, with an even width", () => {
    expect(connectionDesktopSize({ width: 1279.6, height: 801.2 })).toEqual({ width: 1280, height: 801 });
    expect(connectionDesktopSize({ width: 1281, height: 720 })).toEqual({ width: 1280, height: 720 });
  });

  it('stays within 640 x 480 and 8192 x 8192', () => {
    expect(connectionDesktopSize({ width: 300, height: 200 })).toEqual({ width: 640, height: 480 });
    expect(connectionDesktopSize({ width: 9000, height: 9000 })).toEqual({ width: 8192, height: 8192 });
  });

  it('is 1280 x 800 while the screen has no size', () => {
    expect(connectionDesktopSize(null)).toEqual({ width: 1280, height: 800 });
    expect(connectionDesktopSize({ width: 0, height: 0 })).toEqual({ width: 1280, height: 800 });
  });
});

describe('the cool-down after a session, across a reload or another tab', () => {
  it('is kept per cluster, folder and VM until it is over', () => {
    const key = coolDownKey('main', 'demo', 'win11');
    expect(key).toBe('hangar.console.rdp-cool-until/main/demo/win11');
    const s = memory();
    writeCoolUntil(key, 13000, s);
    expect(readCoolUntil(key, 10000, s)).toBe(13000);
    expect(readCoolUntil(coolDownKey('main', 'demo', 'win10'), 10000, s)).toBeUndefined();
    // Over: forgotten.
    expect(readCoolUntil(key, 13000, s)).toBeUndefined();
    expect(s.m.size).toBe(0);
  });

  it('ignores what makes no sense, and works without storage', () => {
    const key = coolDownKey('main', 'demo', 'win11');
    const s = memory();
    s.setItem(key, 'soon');
    expect(readCoolUntil(key, 10000, s)).toBeUndefined();
    // Never longer than a minute from now (another clock, a hand edit).
    writeCoolUntil(key, 10000 + 61000, s);
    expect(readCoolUntil(key, 10000, s)).toBeUndefined();
    expect(readCoolUntil(key, 10000, null)).toBeUndefined();
    writeCoolUntil(key, 13000, null);
  });
});
