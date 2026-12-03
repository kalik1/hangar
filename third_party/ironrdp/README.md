# IronRDP for the RDP console

Hangar's Remote desktop (RDP) console runs [IronRDP](https://github.com/Devolutions/IronRDP)'s
web client in the browser: the `<iron-remote-desktop>` web component, its RDP backend and the
`ironrdp-web` WebAssembly module (MIT or Apache-2.0). Hangar builds it from source, from a pinned
upstream commit plus a small queue of its own patches, because the published npm packages lag
behind master (H.264 through WebCodecs, drive redirection).

| File | What |
| --- | --- |
| `upstream.env` | `IRONRDP_REPO` and the pinned `IRONRDP_COMMIT` |
| `patches/NNNN-*.patch` | Hangar's patches, `git format-patch` files applied in name order with `git am` (below) |
| `build.sh` | fetch, apply, build, check; `--help` lists the options |
| `notices.mjs` | writes the build's third-party notices (below), run by `build.sh` |

## Patches

Each patch has a number, its file's prefix (the order `git am` applies them in, kept for
good: gaps are fine, a removed patch leaves its number unused), and a name. Hangar's code and
documents cite a patch by its name ("Hangar's IronRDP patch pointer-position"), which stays
when patches come and go.

| Patch | Name | What |
| --- | --- | --- |
| `0001` | `egfx-v10-avc420` | EGFX: the version 10 capability sets also with an H.264 decoder that does AVC420 only (WebCodecs), since Windows 10 confirms H.264 only for clients advertising them. `GraphicsPipelineClient::with_v10_sets_for_avc420` in `crates/ironrdp-egfx/src/client/v10_with_avc420.rs` (with its tests), turned on in `crates/ironrdp-web/src/session.rs` |
| `0002` | `pointer-position` | Web client: the server's pointer position updates (an application moving the pointer, such as a game centring it) reach JavaScript, so the console's captured mouse stays in step. The `pointer_position` builder extension (`pointerPosition(callback)` in `iron-remote-desktop-rdp`), in `crates/ironrdp-web/src/pointer_position.rs` with its session test; hooks in `session.rs` |
| `0003` | `relative-mouse` | Web client: relative mouse input (RDP 10.12). The `relative_mouse` builder extension announces it (the connector's `relative_mouse_input`), the `relative_mouse_event` session extension sends a fast-path relative pointer event, `{ dx, dy }` or `{ button, pressed }` (`relativeMouse()`, `relativeMouseMove()`, `relativeMouseButton()` in `iron-remote-desktop-rdp`), in `crates/ironrdp-web/src/relative_mouse.rs` with its session tests |
| `0004` | `server-input-flags` | Web client: the server's input flags (Input Capability Set, again at each reactivation) reach JavaScript through the `server_input_flags` session extension (`serverInputFlags()`, `INPUT_FLAG_MOUSE_RELATIVE`), and a relative event the flags leave out is dropped (`relative_mouse_event` returns `false`): Windows 10 ends the session on one. `crates/ironrdp-web/src/server_input_flags.rs` with its session tests |
| `0005` | `audio-volume` | Sound: the web client's audio backend advertises `TSSNDCAPS_VOLUME`, so the server sends its volume (MS-RDPEA 2.2.4.1) and the page gets the `volume` messages it applies (`crates/ironrdp-web/src/audio.rs`, with a test) |
| `0006` | `file-transfer-cancel` | File transfer: `RdpFileTransferProvider.cancelDownload(transferId)` and `cancelUpload()` in `web-client/iron-remote-desktop-rdp/src/RdpFileTransferProvider.ts` (with tests in its `.test.ts`), for the console's Cancel; a chunk being written when a download is cancelled is dropped |
| `0007` | `graphics-codecs` | Web client: the graphics pipeline's confirmed capability set (version, whether it allows AVC420 and AVC444) and the updates of each codec reach JavaScript through the `graphics_codecs` session extension (`graphicsCodecs()` in `iron-remote-desktop-rdp`), for the console's Diagnostics. A handler recording them replaces the web client's no-op graphics pipeline handler; `crates/ironrdp-web/src/graphics_codecs.rs` with its tests, hooks in `session.rs` |
| `0008` | `video-stats` | Web client: how fast the session shows H.264 video (pictures received, decoded and painted, the decoder's flushes and replays, and the time to decode, copy, convert and paint) reaches JavaScript through the `video_stats` session extension (`videoStats(on)` in `iron-remote-desktop-rdp`), for the console's Diagnostics. `crates/ironrdp-web/src/video_stats.rs` with its tests; hooks in `h264/mod.rs` and `session.rs` |
| `0009` | `h264-recovery` | Web client: H.264 video survives a pause of the page (`h264/awake_clock.rs`), one flush of the browser's decoder no longer leads to the next one (`h264/stream.rs`, with tests), and a session that lost its decoder starts the graphics pipeline over, since Windows sends no new IDR picture of its own accord (`h264_recovery.rs`, MS-RDPEGFX 3.3.5.19) |
| `0010` | `yuv-simd` | EGFX: H.264 pictures convert to RGB with WebAssembly SIMD, 16 pixels at once: `crates/ironrdp-egfx/src/yuv420_row.rs`, called from `Yuv420Frame::region_to_rgba`, with its test in `crates/ironrdp-web/src/h264/yuv420_tests.rs` |

Patches `file-transfer-cancel` and `h264-recovery` are the exceptions to "new modules, few hook
points" (below). The cancel needs `RdpFileTransferProvider`'s private state (its active downloads,
the files of the last upload, the reads in flight), so it changes upstream's class in
`RdpFileTransferProvider.ts` directly instead of adding a module beside it; `h264-recovery`
changes when upstream's `h264/stream.rs` flushes the decoder. An upgrade that touches either is
where this queue is most likely to need a rebase.

## Build

```bash
third_party/ironrdp/build.sh            # add --install-tools to let it install what is missing
```

It needs git, Node 20 or newer with npm, rustup and wasm-pack. The Rust toolchain is the one
of upstream's `rust-toolchain.toml` (with the `wasm32-unknown-unknown` target) and wasm-pack the
version upstream's xtask pins; the script says which command installs a missing one. The work
tree (checkout, npm installs, Cargo's target directory, about 1 GB) is `.ironrdp/` at the
repository root; a first build takes about 5 minutes, and it is git-ignored.

The result goes to `plugin/vendor/ironrdp/<build>/` (git-ignored):

| File | Size |
| --- | --- |
| `iron-remote-desktop.js` | the web component, 130 KB |
| `iron-remote-desktop-rdp.js` | the RDP backend, 105 KB |
| `ironrdp_web_bg.wasm` | the WebAssembly module, 4.5 MB, loaded by the backend from next to itself |
| `LICENSE-MIT`, `LICENSE-APACHE`, `SOURCE.txt` | the licenses, the commit and the patches |
| `THIRD-PARTY-NOTICES.txt` | the third-party notices, 430 KB (below) |

`<build>` is the pinned commit plus a hash of `upstream.env`, `build.sh`, `notices.mjs` and the
patches (`node plugin/scripts/gen-ironrdp.mjs --print`), so a new build has new URLs and browsers
never mix it with a cached one. `npm run build` in `plugin/` copies the folder into the plugin as
`dist/ironrdp/` (`headlamp.extraDist` in `plugin/package.json`) and regenerates
`plugin/src/console/ironrdp.generated.ts` with the name; `plugin/src/console/ironrdp.ts` imports
the two modules from the plugin folder when an RDP console first opens. Without a build the
plugin still builds, without `ironrdp/`.

CI's `ironrdp` job runs `build.sh --install-tools` only when one of its inputs changes (the cache
key is the same files) and hands the folder to `plugin-build`, which builds and packages the
plugin with it for the image and the release.

### Third-party notices

`THIRD-PARTY-NOTICES.txt` lists the software inside the three built files, written by
`notices.mjs` from what the build really includes, with nothing downloaded:

- the Rust crates compiled into `ironrdp_web_bg.wasm`: the normal dependencies of
  `crates/ironrdp-web` for `wasm32-unknown-unknown`, without procedural macros, resolved for
  that crate alone as wasm-pack builds it (`cargo tree -p ironrdp-web`; `cargo metadata`
  resolves the features of the whole workspace and lists over a hundred crates more, such as
  tokio and rustls, that the WASM does not contain), with each crate's license and folder from
  `cargo metadata` (Cargo's local registry);
- the npm packages bundled into `iron-remote-desktop.js` and `iron-remote-desktop-rdp.js`
  (Svelte, esm-env and ua-parser-js at this pin), from the source maps of their Vite builds
  (`--sourcemap hidden`: the bundles do not point to them, and they are not copied) and the
  packages in `node_modules`.

For each: name, version, license expression (Cargo.toml's or package.json's `license`) and the
license and notice files the package ships (`LICENSE*`, `LICENCE*`, `COPYING*`, `COPYRIGHT*`,
`NOTICE*`, `UNLICENSE*`), each distinct text printed once; a package that ships none has its
license expression only. IronRDP's own crates are named, under IronRDP's license, and the Rust
standard library (MIT OR Apache-2.0) points to its notices in the Rust toolchain. `notices.mjs`
fails on a bundled module that is neither IronRDP's nor an npm package's, and `build.sh` fails
when the file is missing or either list is empty.

## Adding a patch

One patch per feature. Keep Hangar's code in new files of IronRDP's crates and packages, with
few hook points in the existing session code, so the patch keeps applying across upstream
changes. In a full clone of IronRDP, next to the Hangar repository:

```bash
git clone https://github.com/Devolutions/IronRDP.git && cd IronRDP
. ../hangar/third_party/ironrdp/upstream.env
git switch -c hangar "$IRONRDP_COMMIT"
git am ../hangar/third_party/ironrdp/patches/*.patch     # the queue so far, if any
# ... change, build and test (cargo xtask web install && cargo xtask web build, or build.sh) ...
git commit -a -m "hangar: <what the patch does>"           # one commit per patch

# write the new patch only, with the next free number (0011 here)
git format-patch -1 -N --zero-commit --no-signature --full-index --start-number 11 \
  -o ../hangar/third_party/ironrdp/patches HEAD
```

The patches already there keep their files: never regenerate the whole queue with one
`format-patch` (it would number the patches 0001, 0002 … again, and close the gaps). `-N` keeps
`[PATCH]` in the subject, like the other files. Add the patch's row to the table above, with a
name. Then, in the Hangar repository: `node plugin/scripts/gen-ironrdp.mjs` (the build name
changes), `third_party/ironrdp/build.sh`, the plugin's checks, and commit the patch with the
generated file.

To change an existing patch, amend its commit (`git rebase -i "$IRONRDP_COMMIT"`, `edit` on
it), then write the queue again with the loop of "Upgrading IronRDP" (step 3, with
`"$IRONRDP_COMMIT"` for `<new commit>`): each patch is written from its own commit under its own
number, so a later patch whose `index` lines name a file the change touched is updated too, and
the others come out byte for byte the same.

## Upgrading IronRDP

1. Pick the new commit (usually master) and read what changed in `crates/ironrdp-web`,
   `web-client/` and `xtask/src/web.rs`.
2. Rebase the queue in the clone above:

   ```bash
   git fetch origin && git switch -c hangar-next <new commit>
   git am -3 ../hangar/third_party/ironrdp/patches/*.patch
   # on a conflict: fix the files, git add them, git am --continue;
   # a patch upstream has taken over: git am --skip
   ```

3. Write each patch again under its own number, from its rebased commit: in the clone,

   ```bash
   cd ../hangar/third_party/ironrdp/patches && set -- *.patch && cd - >/dev/null
   for c in $(git rev-list --reverse <new commit>..HEAD); do
     n="${1%%-*}"; shift
     rm -f ../hangar/third_party/ironrdp/patches/"${n:?}"-*.patch   # its subject may have changed
     git format-patch -1 -N --zero-commit --no-signature --full-index --start-number "$n" \
       -o ../hangar/third_party/ironrdp/patches "$c"
   done
   ```

   (the commits are in the queue's order). A patch upstream has taken over (`git am --skip`)
   has no commit: remove its file and its row first, so the numbers line up, and its number
   stays unused.
4. Set `IRONRDP_COMMIT` (and its comment) in `upstream.env`.
5. `third_party/ironrdp/build.sh`. It reads the Rust toolchain and the wasm-pack version from
   the new commit; it warns when upstream's release flags for `ironrdp-web` (`xtask/src/web.rs`)
   no longer match its own, and fails when wasm-bindgen stops loading the WASM with
   `new URL('ironrdp_web_bg.wasm', import.meta.url)`: update the script then.
6. `node plugin/scripts/gen-ironrdp.mjs`, the plugin's checks, then the RDP console in the lab
   (sign-in, H.264, resize, clipboard, sound, files) before merging.

A patch that does not apply stops `build.sh` with the patch's name.

## Canary

`.github/workflows/ironrdp-canary.yaml` runs every Monday (and by hand): it applies the queue to
IronRDP's master and builds it. A failed run blocks nothing; it says the next upgrade needs the
queue rebased, before it is urgent.

## Upstreaming

Deferred: no pull requests, issues or comments on the IronRDP repository until the maintainer
decides.
