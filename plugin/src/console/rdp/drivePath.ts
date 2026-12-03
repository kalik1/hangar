/*
 * Paths of the shared folder (useSharedFolder.ts), as the VM sends them
 * through IronRDP's drive redirection: `\`-separated, from the drive's
 * root. The console confines every path to the folder the user picked
 * itself (IronRDP passes what the VM sends): a path is a list of names
 * below the folder, and anything that could name something else is
 * refused before the folder is touched.
 */

import { NT } from './ntstatus';

/** Names below the shared folder ([] is the folder itself), or why the path is refused. */
export type Confined = { ok: true; parts: string[] } | { ok: false; status: number };

/** Characters Windows allows in no name (the wildcards among them), and / (not a separator here). */
const NOT_IN_NAMES = /[\u0000-\u001f<>:"/\\|?*]/;

/**
 * The names a path stands for, below the shared folder. One leading and
 * one trailing `\` are allowed; `..` (leaving the folder) is refused with
 * STATUS_ACCESS_DENIED; an empty name (`\\`: UNC and device paths), `.`,
 * a drive letter or stream (`:`), `/`, wildcards and control characters
 * with STATUS_OBJECT_NAME_INVALID.
 */
export function confinePath(path: string): Confined {
  const parts = path.split('\\');
  if (parts[0] === '') parts.shift();
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  if (parts.includes('..')) return { ok: false, status: NT.ACCESS_DENIED };
  if (parts.some(p => p === '' || p === '.' || NOT_IN_NAMES.test(p))) return { ok: false, status: NT.OBJECT_NAME_INVALID };
  return { ok: true, parts };
}

/** A listing: the folder (names below the shared folder) and the pattern its entries must match. */
export type ListQuery = { ok: true; dir: string[]; pattern: string } | { ok: false; status: number };

/** Characters a pattern may not hold; it may hold the wildcards * ? and their DOS forms < > ". */
const NOT_IN_PATTERNS = /[\u0000-\u001f:/\\|]/;

/**
 * A listing the VM asks for, `\dir\pattern`: the entries of dir whose names
 * match the pattern (a name without wildcards is that one entry). No
 * pattern (`\`, `\dir\`) is every entry. The folder part is confined like
 * any path.
 */
export function listQuery(path: string): ListQuery {
  const at = path.lastIndexOf('\\');
  const pattern = path.slice(at + 1) || '*';
  if (pattern === '..') return { ok: false, status: NT.ACCESS_DENIED };
  const dir = confinePath(at < 0 ? '' : path.slice(0, at));
  if (dir.ok === false) return dir;
  if (NOT_IN_PATTERNS.test(pattern)) return { ok: false, status: NT.OBJECT_NAME_INVALID };
  return { ok: true, dir: dir.parts, pattern };
}

/**
 * A test for names against a pattern, as Windows matches them: ignoring
 * case, `*` any characters, `?` one; the DOS forms `<`, `>` and `"` (which
 * Windows' file APIs may send for `*`, `?` and `.`) are taken as those, and
 * `*.*` is every name, dot or not.
 */
export function namePattern(pattern: string): (name: string) => boolean {
  if (pattern === '*' || pattern === '*.*') return () => true;
  let source = '';
  for (const c of pattern) {
    if (c === '*' || c === '<') source += '.*';
    else if (c === '?' || c === '>') source += '.';
    else if (c === '"') source += '\\.';
    else source += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  const re = new RegExp(`^${source}$`, 'isu');
  return name => re.test(name);
}

export const nameMatches = (name: string, pattern: string) => namePattern(pattern)(name);
