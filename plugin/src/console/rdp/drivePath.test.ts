import { describe, expect, it } from 'vitest';
import { confinePath, listQuery, nameMatches } from './drivePath';
import { NT } from './ntstatus';

describe('a path of the shared folder, as the VM sends it', () => {
  it('names something inside the folder: components below it, the folder itself being none', () => {
    expect(confinePath('')).toEqual({ ok: true, parts: [] });
    expect(confinePath('\\')).toEqual({ ok: true, parts: [] });
    expect(confinePath('\\docs\\report.txt')).toEqual({ ok: true, parts: ['docs', 'report.txt'] });
    expect(confinePath('docs\\report.txt')).toEqual({ ok: true, parts: ['docs', 'report.txt'] });
    expect(confinePath('\\docs\\')).toEqual({ ok: true, parts: ['docs'] });
    expect(confinePath('\\Räume und Pläne\\a b.txt')).toEqual({ ok: true, parts: ['Räume und Pläne', 'a b.txt'] });
  });

  it('is refused when it climbs out with ..', () => {
    for (const p of ['..', '\\..', '\\..\\secret.txt', '\\docs\\..\\..\\secret.txt', '\\docs\\..', 'docs\\..\\notes.txt']) {
      expect(confinePath(p), p).toEqual({ ok: false, status: NT.ACCESS_DENIED });
    }
  });

  it('is refused when it is absolute: a drive letter, a UNC or device path, a Unix path', () => {
    for (const p of ['C:\\Windows\\win.ini', '\\C:\\Windows', '\\\\server\\share\\x', '\\\\?\\C:\\x', '\\\\.\\PhysicalDrive0', '/etc/passwd']) {
      expect(confinePath(p).ok, p).toBe(false);
    }
  });

  it('separates with \\ only: a / is not a separator and is refused, so is an empty component', () => {
    expect(confinePath('docs/../../secret.txt')).toEqual({ ok: false, status: NT.OBJECT_NAME_INVALID });
    expect(confinePath('\\docs/report.txt')).toEqual({ ok: false, status: NT.OBJECT_NAME_INVALID });
    expect(confinePath('\\docs\\\\report.txt')).toEqual({ ok: false, status: NT.OBJECT_NAME_INVALID });
  });

  it('is refused with names Windows does not allow: streams, wildcards, control characters, .', () => {
    for (const p of ['\\a.txt:Zone.Identifier', '\\a.txt::$DATA', '\\*.txt', '\\a?.txt', '\\a<b', '\\a>b', '\\a"b', '\\a|b', '\\a\u0000b', '\\a\u001fb', '\\.', '\\docs\\.\\a.txt']) {
      expect(confinePath(p), JSON.stringify(p)).toEqual({ ok: false, status: NT.OBJECT_NAME_INVALID });
    }
  });
});

describe('a listing the VM asks for: a folder and a pattern', () => {
  it('splits the last name off as the pattern; no pattern lists everything', () => {
    expect(listQuery('\\docs\\*.txt')).toEqual({ ok: true, dir: ['docs'], pattern: '*.txt' });
    expect(listQuery('\\*')).toEqual({ ok: true, dir: [], pattern: '*' });
    // A name without wildcards: that entry of its folder (the folder itself here).
    expect(listQuery('\\docs')).toEqual({ ok: true, dir: [], pattern: 'docs' });
    expect(listQuery('\\')).toEqual({ ok: true, dir: [], pattern: '*' });
    expect(listQuery('')).toEqual({ ok: true, dir: [], pattern: '*' });
    expect(listQuery('\\docs\\<"txt')).toEqual({ ok: true, dir: ['docs'], pattern: '<"txt' });
  });

  it('is confined like any path: wildcards only in the pattern', () => {
    expect(listQuery('\\..\\*')).toEqual({ ok: false, status: NT.ACCESS_DENIED });
    expect(listQuery('\\docs\\..\\..\\*')).toEqual({ ok: false, status: NT.ACCESS_DENIED });
    expect(listQuery('\\docs\\..')).toEqual({ ok: false, status: NT.ACCESS_DENIED });
    expect(listQuery('\\do*\\a.txt')).toEqual({ ok: false, status: NT.OBJECT_NAME_INVALID });
    expect(listQuery('\\\\server\\share\\*')).toEqual({ ok: false, status: NT.OBJECT_NAME_INVALID });
    expect(listQuery('\\docs\\a:b*')).toEqual({ ok: false, status: NT.OBJECT_NAME_INVALID });
    expect(listQuery('\\docs/*')).toEqual({ ok: false, status: NT.OBJECT_NAME_INVALID });
  });

  it('matches names as Windows does: ignoring case, * and ? (and their DOS forms)', () => {
    const yes: [string, string][] = [
      ['Report.TXT', '*.txt'],
      ['report.txt', 'r?port.*'],
      ['notes', '*.*'],
      ['README', 'readme'],
      ['a+b (1).txt', 'a+b (1).txt'],
      ['archive.tar.gz', '<.gz'],
      ['ab', 'a>'],
      ['a.b', 'a"b'],
      ['.', '*'],
    ];
    const no: [string, string][] = [
      ['a.txt', 'b*'],
      ['report.txt', 'r?port'],
      ['abc', 'a?'],
      ['a.txt', 'a.tx'],
    ];
    for (const [n, p] of yes) expect(nameMatches(n, p), `${n} ~ ${p}`).toBe(true);
    for (const [n, p] of no) expect(nameMatches(n, p), `${n} !~ ${p}`).toBe(false);
  });
});
