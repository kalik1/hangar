// notices.mjs: write the third-party notices of IronRDP's web client as
// build.sh builds it, from what the build really includes:
//
//   node third_party/ironrdp/notices.mjs SRC OUT
//
// SRC is the built IronRDP checkout (build.sh's .ironrdp/src), OUT the file to
// write (THIRD-PARTY-NOTICES.txt next to the built files).
//
// - Rust: the crates compiled into ironrdp_web_bg.wasm, the normal
//   dependencies of crates/ironrdp-web for wasm32-unknown-unknown without
//   procedural macros, resolved for that crate alone as wasm-pack builds it
//   (`cargo tree -p ironrdp-web`; `cargo metadata` resolves the features of
//   the whole workspace and would add crates the WASM does not contain), with
//   each crate's license and folder from `cargo metadata`.
// - npm: the packages bundled into iron-remote-desktop.js and
//   iron-remote-desktop-rdp.js, from the source maps of their Vite builds
//   (build.sh builds them with --sourcemap hidden; the maps are not shipped).
//
// For each package: name, version, license expression and the license and
// notice files it ships (LICENSE*, LICENCE*, COPYING*, COPYRIGHT*, NOTICE*,
// UNLICENSE*), each distinct text printed once. Only cargo, rustc and the
// files of the build are used: nothing is downloaded (cargo runs --offline).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const LICENSE_FILE = /^(licen[cs]e|copying|copyright|notice|unlicense)/i;
const NODE_MODULES = `${path.sep}node_modules${path.sep}`;
const BUNDLES = ['iron-remote-desktop', 'iron-remote-desktop-rdp'];
const WIDTH = 80;

function fail(message) {
  console.error(`notices.mjs: ${message}`);
  process.exit(1);
}

function run(cmd, args, cwd) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 256 << 20,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
  } catch (e) {
    fail(`${cmd} ${args.join(' ')} failed (above): ${e.message.split('\n')[0]}`);
  }
}

/** A license or notice text, with LF line ends, no trailing spaces and no blank lines around it. */
function normalize(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(l => l.trimEnd())
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
}

/** The license and notice files at the top of a package's folder (or in such a folder there, like LICENSES/). */
function licenseFiles(dir, extra = []) {
  const found = new Map();
  const add = rel => {
    const full = path.join(dir, rel);
    if (!fs.existsSync(full)) return;
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      for (const f of fs.readdirSync(full).sort()) add(path.join(rel, f));
    } else if (st.isFile() && !found.has(rel)) {
      found.set(rel, normalize(fs.readFileSync(full, 'utf8')));
    }
  };
  for (const f of fs.readdirSync(dir).sort()) if (LICENSE_FILE.test(f)) add(f);
  for (const f of extra) add(f);
  return [...found].filter(([, text]) => text !== '').map(([name, text]) => ({ name, text }));
}

/** The crates compiled into the WASM: [{ name, version, license, files }] and IronRDP's own (path) crates. */
function rustCrates(src) {
  const manifest = path.join(src, 'crates', 'ironrdp-web', 'Cargo.toml');
  const tree = run(
    'cargo',
    [
      'tree',
      '--locked',
      '--offline',
      '--manifest-path',
      manifest,
      '-p',
      'ironrdp-web',
      '--target',
      'wasm32-unknown-unknown',
      '-e',
      'normal,no-proc-macro',
      '--prefix',
      'none',
      '-f',
      '{p}',
    ],
    src
  );
  // Lines are "name vX.Y.Z", with " (/path)" for a path crate and " (url#rev)" for a git one, and
  // " (*)" on a crate listed before. The same name and version can come twice, from IronRDP's
  // workspace and from crates.io (ironrdp-error).
  const compiled = new Map();
  for (const line of tree.split('\n')) {
    const m = line.match(/^(\S+) v(\S+)(?: \(([^)]*)\))?/);
    if (m && m[3] !== '*')
      compiled.set(`${m[1]} ${m[2]} ${m[3] ?? ''}`, {
        name: m[1],
        version: m[2],
        from: m[3] ?? '',
      });
  }
  if (![...compiled.values()].some(c => c.name === 'ironrdp-web'))
    fail('cargo tree does not list ironrdp-web');

  const meta = JSON.parse(
    run(
      'cargo',
      ['metadata', '--format-version', '1', '--locked', '--offline', '--manifest-path', manifest],
      src
    )
  );
  const isFrom = (p, from) =>
    from === ''
      ? p.source?.startsWith('registry+')
      : from.startsWith('/')
      ? p.source === null && path.dirname(p.manifest_path) === from
      : p.source?.includes(from.split('#')[0]);
  const packages = [...compiled.values()].map(c => {
    const found = meta.packages.filter(
      p => p.name === c.name && p.version === c.version && isFrom(p, c.from)
    );
    if (found.length !== 1)
      fail(`cargo metadata has ${found.length} packages for ${c.name} ${c.version} ${c.from}`);
    return found[0];
  });

  const own = [];
  const crates = [];
  for (const p of packages) {
    const dir = path.dirname(p.manifest_path);
    const license = p.license ?? (p.license_file ? `see ${p.license_file}` : 'not stated');
    if (p.source === null) {
      // A crate of IronRDP's own workspace, under IronRDP's license.
      if (!dir.startsWith(src + path.sep)) fail(`path crate ${p.name} is outside IronRDP: ${dir}`);
      own.push({ name: p.name, version: p.version, license });
      continue;
    }
    crates.push({
      name: p.name,
      version: p.version,
      license,
      files: licenseFiles(dir, p.license_file ? [p.license_file] : []),
    });
  }
  return { crates, own };
}

/** The npm packages the two Vite bundles include, from their source maps. */
function npmPackages(root) {
  const dirs = new Set();
  for (const bundle of BUNDLES) {
    const dist = path.join(root, 'web-client', bundle, 'dist');
    const mapFile = path.join(dist, `${bundle}.js.map`);
    if (!fs.existsSync(mapFile))
      fail(
        `no ${path.relative(root, mapFile)}: build.sh builds the bundles with --sourcemap hidden`
      );
    const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
    for (const s of map.sources) {
      const file = path.resolve(dist, map.sourceRoot ?? '', s);
      const i = file.lastIndexOf(NODE_MODULES) + NODE_MODULES.length;
      if (i >= NODE_MODULES.length) {
        // The package's folder: node_modules/<name> or node_modules/@<scope>/<name>.
        const [first, second] = file.slice(i).split(path.sep);
        dirs.add(file.slice(0, i) + (first.startsWith('@') ? path.join(first, second) : first));
      } else if (!file.startsWith(root + path.sep)) {
        // IronRDP's own sources are in the checkout; anything else needs a notice this script cannot find.
        fail(
          `${bundle}.js bundles ${s}, which is neither IronRDP's nor an npm package's: update notices.mjs`
        );
      }
    }
  }
  return [...dirs].map(dir => {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const license =
      typeof pkg.license === 'string'
        ? pkg.license
        : Array.isArray(pkg.licenses)
        ? pkg.licenses.map(l => l.type ?? l).join(' OR ')
        : pkg.license?.type ?? 'not stated';
    return { name: pkg.name, version: pkg.version, license, files: licenseFiles(dir) };
  });
}

/** PREFIX then ITEMS, each but the last followed by SEP and the last by END, wrapped at WIDTH between items. */
function wrap(prefix, items, { indent = '', sep = ',', end = '' } = {}) {
  const lines = [];
  let line = prefix;
  for (const [i, item] of items.entries()) {
    const piece = item + (i < items.length - 1 ? sep : end);
    if (line.trim() && line.length + 1 + piece.length > WIDTH) {
      lines.push(line);
      line = indent + piece;
    } else {
      line = line ? `${line} ${piece}` : piece;
    }
  }
  lines.push(line);
  return lines.join('\n');
}

/** TEXT's words filled into lines of at most WIDTH, the lines after the first indented. */
const fill = (text, indent = '') => wrap('', text.split(' '), { indent, sep: '' });

if (process.argv.length !== 4) fail('usage: node notices.mjs SRC OUT');
const [src, out] = process.argv.slice(2).map(a => path.resolve(a));

const versions = new Intl.Collator('en', { numeric: true });
const byName = (a, b) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : versions.compare(a.version, b.version);
const { crates, own } = rustCrates(src);
const groups = [
  ['Rust crates', crates.sort(byName)],
  ['npm packages', npmPackages(src).sort(byName)],
];
for (const [title, list] of groups)
  if (list.length === 0) fail(`no ${title}: the build is not where notices.mjs looks`);

// Each distinct text once (texts that differ in white space only are one), numbered in the order
// the packages list them.
const texts = new Map();
for (const [, list] of groups) {
  for (const p of list) {
    for (const f of p.files) {
      const key = f.text.replace(/\s+/g, ' ');
      if (!texts.has(key)) texts.set(key, { n: texts.size + 1, text: f.text, users: [] });
      const { users } = texts.get(key);
      if (users.at(-1) !== `${p.name} ${p.version}`) users.push(`${p.name} ${p.version}`);
      f.n = texts.get(key).n;
    }
  }
}

const rustc = run('rustc', ['--version'], src).trim();
const rule = '-'.repeat(WIDTH);
const withoutFiles = groups.flatMap(([, list]) => list).filter(p => p.files.length === 0).length;
const lines = [
  "Third-party notices of IronRDP's web client, as built for Hangar",
  '',
  fill(
    "iron-remote-desktop.js, iron-remote-desktop-rdp.js and ironrdp_web_bg.wasm in this folder are IronRDP's " +
      "web client: MIT OR Apache-2.0 (LICENSE-MIT, LICENSE-APACHE); SOURCE.txt has the commit and Hangar's " +
      'patches. They contain the software below, each under its own license:'
  ),
  '',
  fill(
    '- the Rust crates compiled into ironrdp_web_bg.wasm (the normal dependencies of crates/ironrdp-web for ' +
      'wasm32-unknown-unknown, without procedural macros), whose JavaScript bindings wasm-bindgen also writes ' +
      'into iron-remote-desktop-rdp.js;',
    '  '
  ),
  fill(
    '- the npm packages bundled into iron-remote-desktop.js and iron-remote-desktop-rdp.js.',
    '  '
  ),
  '',
  fill(
    "Each package has its name, version, license expression (Cargo.toml's or package.json's license) and the " +
      'license and notice files it ships, numbered: each distinct text is printed once, under TEXTS. A package ' +
      'that ships none has its license expression only.'
  ),
  '',
  wrap(
    "IronRDP's own crates, under IronRDP's license:",
    own.sort(byName).map(c => `${c.name} ${c.version}`),
    { end: '.' }
  ),
  '',
  fill(
    `The Rust standard library compiled into the WASM (${rustc}) is MIT OR Apache-2.0; its notices are ` +
      'share/doc/rust/COPYRIGHT-library.html in the Rust toolchain.'
  ),
  '',
  fill(
    'Generated by third_party/ironrdp/build.sh (notices.mjs) in https://github.com/kalik1/hangar.'
  ),
  '',
  '',
  'PACKAGES',
];
for (const [title, list] of groups) {
  lines.push('', `${title} (${list.length})`, '');
  for (const p of list) {
    const files = p.files.length
      ? p.files.map(f => `[${f.n}] ${f.name}`).join(', ')
      : 'no license file';
    lines.push(`${p.name} ${p.version}: ${p.license}; ${files}`);
  }
}
lines.push('', '', 'TEXTS');
for (const { n, text, users } of texts.values()) {
  lines.push('', rule, wrap(`[${n}] Shipped by:`, users, { indent: '    ' }), rule, '', text);
}

fs.writeFileSync(out, lines.join('\n') + '\n');
console.log(
  `${path.basename(out)}: ${groups.map(([t, l]) => `${l.length} ${t}`).join(', ')} ` +
    `(and ${own.length} of IronRDP's own crates), ${texts.size} distinct texts, ` +
    `${withoutFiles} packages without a license file, ${fs.statSync(out).size} bytes`
);
