#!/usr/bin/env bash
# build.sh: build IronRDP's web client for Hangar's RDP console.
#
#   third_party/ironrdp/build.sh [--install-tools] [--ref REF] [--apply-only]
#                                [--work DIR] [--out DIR]
#
# 1. Fetches IRONRDP_COMMIT of IRONRDP_REPO (upstream.env), or REF with --ref
#    (the weekly canary builds --ref master).
# 2. Applies patches/*.patch in name order with `git am`; a patch that does
#    not apply stops the build and names the patch. --apply-only stops here.
# 3. Builds crates/ironrdp-web with wasm-pack, using the Rust toolchain of
#    upstream's rust-toolchain.toml and the wasm-pack version of its xtask,
#    and the two web packages (iron-remote-desktop, iron-remote-desktop-rdp)
#    with their own Vite builds, keeping the WASM a separate file.
# 4. Checks the result and writes it to OUT/<build>/ (OUT defaults to
#    plugin/vendor/ironrdp, which the plugin build copies into the plugin
#    folder as ironrdp/: package.json, headlamp.extraDist), with the
#    third-party notices of what it includes (THIRD-PARTY-NOTICES.txt, by
#    notices.mjs: the Rust crates compiled into the WASM, the npm packages
#    bundled into the two modules). <build> is
#    `node plugin/scripts/gen-ironrdp.mjs --print`, the name the plugin
#    loads; with --ref it is <commit>-unpinned.
#
# Needs git, node and npm (Node 20 or newer), rustup and wasm-pack. With
# --install-tools it installs the toolchain, the wasm32 target and wasm-pack
# when they are missing (CI does); otherwise it prints the commands.
# WORK (default .ironrdp/ at the repository root, git-ignored) keeps the
# checkout, the npm installs and Cargo's target directory between runs.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"

install_tools=false
apply_only=false
ref=""
work="$repo/.ironrdp"
out="$repo/plugin/vendor/ironrdp"
while [ $# -gt 0 ]; do
  case "$1" in
    --install-tools) install_tools=true ;;
    --apply-only) apply_only=true ;;
    --ref) ref="${2:?--ref needs a branch, tag or commit}"; shift ;;
    --work) work="${2:?--work needs a directory}"; shift ;;
    --out) out="${2:?--out needs a directory}"; shift ;;
    -h | --help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) echo "build.sh: unknown argument $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '\n== %s\n' "$*"; }
# fail MESSAGE [FILE]: also a GitHub Actions error annotation in CI.
fail() {
  if [ "${GITHUB_ACTIONS:-}" = true ]; then
    echo "::error${2:+ file=$2}::${1//$'\n'/%0A}"
  fi
  printf '\nbuild.sh: %s\n' "$1" >&2
  exit 1
}

# shellcheck source=upstream.env
. "$here/upstream.env"
: "${IRONRDP_REPO:?upstream.env sets no IRONRDP_REPO}" "${IRONRDP_COMMIT:?upstream.env sets no IRONRDP_COMMIT}"

src="$work/src"
export CARGO_TARGET_DIR="$work/target"
mkdir -p "$work"

# ---- 1. Upstream source ----------------------------------------------------
want="${ref:-$IRONRDP_COMMIT}"
say "IronRDP ${want} from ${IRONRDP_REPO}"
if [ ! -d "$src/.git" ]; then
  rm -rf "$src"
  git init -q "$src"
fi
git -C "$src" remote remove origin 2>/dev/null || true
git -C "$src" remote add origin "$IRONRDP_REPO"
if [ -n "$ref" ] || ! git -C "$src" cat-file -e "${want}^{commit}" 2>/dev/null; then
  git -C "$src" fetch -q --depth 1 origin "$want"
  commit="$(git -C "$src" rev-parse FETCH_HEAD)"
else
  commit="$want"
fi
git -C "$src" am --abort >/dev/null 2>&1 || true
git -C "$src" checkout -q -f --detach "$commit"
git -C "$src" clean -q -ffdx
echo "at $(git -C "$src" log -1 --format='%H %cs %s')"

# ---- 2. Patch queue ----------------------------------------------------------
shopt -s nullglob
patches=("$here"/patches/*.patch)
shopt -u nullglob
say "Hangar patches: ${#patches[@]}"
for p in "${patches[@]}"; do
  name="${p#"$repo"/}"
  if ! log="$(GIT_COMMITTER_NAME=hangar-build GIT_COMMITTER_EMAIL=hangar-build@localhost \
    git -C "$src" -c commit.gpgSign=false am --quiet --no-3way --committer-date-is-author-date "$p" 2>&1)"; then
    git -C "$src" am --abort >/dev/null 2>&1 || true
    # git am's own advice (--continue, --skip) is for an interactive rebase.
    log="$(grep -E '^(error|fatal|warning):' <<<"$log" || echo "$log")"
    fail "patch ${name} does not apply to IronRDP ${commit}:
${log}
Rebase it on this commit (git am -3) and regenerate it: third_party/ironrdp/README.md, \"Upgrading IronRDP\"." "$name"
  fi
  echo "applied ${name}"
done
if $apply_only; then
  say "the patch queue applies to ${commit}"
  exit 0
fi

# ---- 3. Tools and build -----------------------------------------------------
toolchain="$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$src/rust-toolchain.toml")"
[ -n "$toolchain" ] || fail "no channel in IronRDP's rust-toolchain.toml"
# crates/ironrdp-web has its own rust-toolchain.toml without a channel (it
# would mean "stable"); upstream's xtask runs wasm-pack under the root one.
export RUSTUP_TOOLCHAIN="$toolchain"
targets="$(rustup target list --installed --toolchain "$toolchain" 2>/dev/null || true)"
if ! grep -qx wasm32-unknown-unknown <<<"$targets"; then
  cmd="rustup toolchain install $toolchain --profile minimal --target wasm32-unknown-unknown"
  $install_tools || fail "Rust $toolchain with the wasm32-unknown-unknown target is missing: $cmd"
  $cmd
fi
wasm_pack_version="$(sed -n 's/.*CargoPackage::new("wasm-pack", "\([^"]*\)").*/\1/p' "$src/xtask/src/bin_version.rs")"
[ -n "$wasm_pack_version" ] || fail "no wasm-pack version in IronRDP's xtask/src/bin_version.rs"
if [ "$(wasm-pack --version 2>/dev/null || true)" != "wasm-pack $wasm_pack_version" ]; then
  cmd="cargo install wasm-pack --version $wasm_pack_version --locked"
  $install_tools || fail "wasm-pack $wasm_pack_version is needed (found: $(wasm-pack --version 2>/dev/null || echo none)): $cmd"
  $cmd
fi
echo "$(rustc --version), $(wasm-pack --version), node $(node --version), npm $(npm --version)"

# The release flags of xtask/src/web.rs for ironrdp-web.
rustflags='-Ctarget-feature=+simd128,+bulk-memory --cfg getrandom_backend="wasm_js" -Copt-level=s -Ccodegen-units=1 -Cllvm-args=-enable-dfa-jump-thread'
if ! grep -qF -e "${rustflags//\"/\\\"}" "$src/xtask/src/web.rs"; then
  msg="IronRDP's xtask/src/web.rs no longer builds ironrdp-web with the flags of build.sh; compare and update rustflags"
  if [ "${GITHUB_ACTIONS:-}" = true ]; then echo "::warning::$msg"; fi
  echo "warning: $msg" >&2
fi

say "ironrdp-web (wasm-pack)"
(cd "$src/crates/ironrdp-web" && RUSTFLAGS="$rustflags" wasm-pack build --target web --release -- --locked)

# wasm-bindgen loads the WASM with new URL('ironrdp_web_bg.wasm', import.meta.url).
# Vite inlines that file as base64 in a library build; hide the pattern from it
# so the bundle keeps loading the WASM next to itself, as a separate file.
glue="$src/crates/ironrdp-web/pkg/ironrdp_web.js"
pattern="new URL('ironrdp_web_bg.wasm', import.meta.url)"
[ "$(grep -cF "$pattern" "$glue")" = 1 ] ||
  fail "wasm-bindgen's ironrdp_web.js no longer loads the WASM with ${pattern}: update build.sh"
sed -i.orig "s|new URL('ironrdp_web_bg.wasm', import.meta.url)|new URL('ironrdp_web_bg.wasm', import.meta['url'])|" "$glue"
rm -f "$glue.orig"

# The source maps (hidden: the bundles do not point to them, and they are not
# copied) tell notices.mjs which npm packages each bundle includes.
for pkg in iron-remote-desktop iron-remote-desktop-rdp; do
  say "$pkg (Vite)"
  (cd "$src/web-client/$pkg" && npm ci --no-audit --no-fund && npx --no-install vite build --sourcemap hidden)
done

# ---- 4. Check and copy ------------------------------------------------------
if [ -n "$ref" ]; then
  build="${commit:0:12}-unpinned"
else
  build="$(node "$repo/plugin/scripts/gen-ironrdp.mjs" --print)"
fi
dest="$out/$build"
say "check and copy to ${dest#"$repo"/}"
rm -rf "$out"
mkdir -p "$dest"
cp "$src/web-client/iron-remote-desktop/dist/iron-remote-desktop.js" \
  "$src/web-client/iron-remote-desktop-rdp/dist/iron-remote-desktop-rdp.js" \
  "$src/crates/ironrdp-web/pkg/ironrdp_web_bg.wasm" \
  "$src/LICENSE-MIT" "$src/LICENSE-APACHE" "$dest/"
{
  echo "IronRDP's web client (iron-remote-desktop, iron-remote-desktop-rdp, ironrdp-web),"
  echo "MIT or Apache-2.0 (LICENSE-MIT, LICENSE-APACHE), built for Hangar's RDP console"
  echo "by third_party/ironrdp/build.sh in https://github.com/kalik1/hangar."
  echo
  echo "Upstream: ${IRONRDP_REPO} $(git -C "$src" log -1 --format='%H (%cs)' "$commit")"
  echo "Hangar patches:"
  if [ "${#patches[@]}" = 0 ]; then echo "  none"; fi
  git -C "$src" log --reverse --format='  %s' "$commit..HEAD"
  echo "Built with $(rustc --version), $(wasm-pack --version), node $(node --version)"
  echo "The third-party software in these files: THIRD-PARTY-NOTICES.txt"
} >"$dest/SOURCE.txt"

say "third-party notices"
node "$here/notices.mjs" "$src" "$dest/THIRD-PARTY-NOTICES.txt" ||
  fail "the third-party notices of IronRDP ${commit} could not be written (above)"

node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --input-type=module - "$dest" <<'JS' ||
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const dir = process.argv[2];
const read = f => fs.readFileSync(path.join(dir, f));
const wasm = read('ironrdp_web_bg.wasm');
await WebAssembly.compile(wasm);
const rdp = read('iron-remote-desktop-rdp.js').toString();
if (rdp.includes('data:application/wasm')) throw new Error('the WASM is inlined in iron-remote-desktop-rdp.js');
if (!rdp.includes('new URL("ironrdp_web_bg.wasm", import.meta.url)'))
  throw new Error('iron-remote-desktop-rdp.js does not load ironrdp_web_bg.wasm next to itself');
const backend = await import(pathToFileURL(path.join(dir, 'iron-remote-desktop-rdp.js')).href);
for (const name of ['init', 'clientName', 'gfxH264', 'displayControl', 'audioPlayback', 'pointerPosition', 'relativeMouse', 'relativeMouseMove', 'relativeMouseButton', 'serverInputFlags', 'graphicsCodecs', 'videoStats'])
  if (typeof backend[name] !== 'function') throw new Error(`iron-remote-desktop-rdp.js exports no ${name}()`);
if (typeof backend.Backend?.SessionBuilder !== 'function') throw new Error('iron-remote-desktop-rdp.js exports no Backend');
// File transfer (console/rdp/fileTransfer.ts): the provider with patch file-transfer-cancel's cancel, and the storage detection.
for (const name of ['cancelDownload', 'cancelUpload'])
  if (typeof backend.RdpFileTransferProvider?.prototype?.[name] !== 'function')
    throw new Error(`iron-remote-desktop-rdp.js: RdpFileTransferProvider has no ${name}()`);
if (typeof backend.detectStorageBackend !== 'function') throw new Error('iron-remote-desktop-rdp.js exports no detectStorageBackend()');
// The printer (console/rdp/printJobs.ts): the job callbacks and the one printer's name, driver and device.
for (const name of ['printJobStreamCallbacks', 'printerName', 'printerDriverName', 'printerDeviceId'])
  if (typeof backend[name] !== 'function') throw new Error(`iron-remote-desktop-rdp.js exports no ${name}()`);
if (!read('iron-remote-desktop.js').includes('customElements.define("iron-remote-desktop"'))
  throw new Error('iron-remote-desktop.js does not define <iron-remote-desktop>');
// The third-party notices (notices.mjs), with both of their lists.
const notices = fs.existsSync(path.join(dir, 'THIRD-PARTY-NOTICES.txt')) ? read('THIRD-PARTY-NOTICES.txt').toString() : '';
if (!/^Rust crates \([1-9]/m.test(notices) || !/^npm packages \([1-9]/m.test(notices))
  throw new Error('THIRD-PARTY-NOTICES.txt is missing or empty, or lists no Rust crates or no npm packages');
for (const f of fs.readdirSync(dir)) console.log(`${String(fs.statSync(path.join(dir, f)).size).padStart(9)}  ${f}`);
JS
  fail "the built files of IronRDP ${commit} failed the check above"
say "IronRDP ${build} ready in ${dest#"$repo"/}"
