---
title: "Changelog"
description: "Release notes and milestones for the Titan programming language."
---

# Changelog

Release highlights for the [Titan programming language](https://github.com/mascarenhas/titan/releases). See the [Installation Guide](/book/installation/) for prefix layout and upgrade rules.

## v0.6.3

*Tag: [`v0.6.3`](https://github.com/mascarenhas/titan/releases/tag/v0.6.3) · Commit `f21f426`*

- **Static linter, nominal-layout privacy, and dependency checks (`titan#450`, `titan#451`, `titan#452`, `titan#454`, `titan#456`, `titan#459`):** Added `titanc --lint` (19 static lint rules across dead code, shadowing, unused values, and suspicious constructs), restricted cross-module nominal C struct layout exposure for source imports (`titan#450`), added the `gc.keep_alive` liveness intrinsic (`titan#452`), lint-cleaned the standard library and test suite, and added automated freshness checks and updates for bundled dependencies (`titan#456`, `titan#459`).
- **Browser target filesystem, SQLite, virtual processes, and threads (`titan#455`, `titan#460`, `titan#461`, `titan#467`):** Expanded the `--target browser` standard provider to 24 modules with a `uwasi` virtual filesystem and optional durable OPFS mounts (`titan.fs`), worker-backed asynchronous `titan.sqlite3`, Web Worker virtual child processes (`titan.os` `spawn`, `Process`, `ExitStatus`), and `titan.thread` channels, worker handles, and `Group` pools over Web Workers and growable `SharedArrayBuffer` (including `blob:` module URL child `locateFile` support in `titan#467`).
- **Language, transfer, concurrency, and runtime ergonomics (`titan#463`, `titan#464`, `titan#465`):** Allowed lexical same-module `const` reads inside `const` initializers and definite-assignment uninitialized typed locals (`local x: T`), added portable non-yielding `timer.monotonic_ns`, added packed scalar Array, top-level Array, counted primitive `owned T[]`, and fixed `foreign T[N]` support across `titan.protobuf` and cross-state `TransferValue` channels/closures, added bounded `thread.map` worker pools, and shared refcounted `libbacktrace` symbol caches across Lua states with a Windows PE/COFF string-table lifetime fix.
- **Browser Playground v2 (`titan#466`):** Cut link and `wasm-opt` latency via pre-optimizer DWARF source-map extraction (`prepare_trace` + `wasm-opt -ism/-osm/-osu` + `build_trace`) and pure-Lua VLQ/LEB fast paths, replaced raw `titan.a` with canonical `titan.a.gz` and `schema: 2` `< 25 MiB` gzipped CDN assets, enabled scoped `/play/` `COOP`/`COEP` cross-origin isolation, refactored the interactive showcases (*Mini-React*, *Huygens Landing on Titan*, and calibrated three-body *3D Gravity Assist Simulator*) onto thin primitive `bindings.js` shims, and added three browser console showcases (*VFS & SQLite*, *Web Worker Threads*, and *Virtual Processes*).

## v0.6.2

*Tag: [`v0.6.2`](https://github.com/mascarenhas/titan/releases/tag/v0.6.2) · Commit `c9f8322`*

- **Browser target migrated to `wasi-sdk` 34 and Binaryen 133 (`titan#448`):** Replaced Emscripten with `wasi-sdk` 34 (`wasm32-wasi` with standard WebAssembly `exnref` exception handling) and Binaryen 133 (`wasm-opt --stack-check`), shipping a zero-dependency WebAssembly factory (`titan-wasm-factory.mjs`), pure-Lua DWARF `.debug_line` trace tables and source maps (`.wasm.trace` and `.wasm.map`), `production` and `validation` browser profiles, and `titan-browser-run` for Node 26+ and JSPI Chromium.
- **Reproducible browser compiler bundle (`titan#449`):** Added `make playground-sdk` producing a byte-reproducible `titanc.wasm` + `titanc.mjs` adapter (`check`, `hover`, `complete`, `emit_c`, `build_trace`), lean browser `titan.a` (omitting `*_titan_source` while retaining `.debug_line`), `stdlib_catalog.bin`, `link-plan.json`, and blob-safe browser module embedding.
- **Client-side Browser Playground (`/play/`):** Launched the zero-server [Titan Browser Playground](/play/) with instant `titanc.wasm` type checking, hovers, completion, and generated C99 inspection paired with in-tab `@yowasp/clang`, `wasi-sdk` 34 C99 headers, and single-threaded Binaryen 133 `wasm-opt` compilation, clickable source-mapped stack traces, local `#v1=` URL sharing, deployable `.zip` export, and 10 curated examples featuring inspectable, editable `bindings.js` showcases (*Mini-React*, *Huygens Landing on Titan*, and *3D Gravity Assist Simulator*).
- **`@titan-lang/cassini` site and PDF fixes (`titan-lang-dev#2`):** Fixed dark-theme Shiki font weight/style/decoration overrides, switched the Typst PDF math placeholder to an unescaped private-use sentinel, raised Paper `--brand-accent-muted` and Dark/Paper `--ink-faint` contrast to WCAG AA, added accessible compact mobile navigation, and computed the PDF edition chapter count dynamically from the Book TOC.

## v0.6.1

*Tag: [`v0.6.1`](https://github.com/mascarenhas/titan/releases/tag/v0.6.1) · Commit `704d481`*

- **Library-series artifact compatibility:** Compiled native providers, browser `analysis-target` descriptors and semantic companion packs, and saved language-server project manifests now check compatibility by Titan library series (`0.6`) rather than exact patch number, keeping patch upgrades drop-in compatible whenever ABI, artifact format versions, and the pinned Emscripten version are unchanged.
- **Relocation and POSIX path robustness:** Decoded C `#line` control string literals during relocation and preserved POSIX backslash filenames in compiler inputs.
- **Windows OpenSSL DLL discovery:** Automatically discovers and stages the exact `libcrypto` / `libssl` DLL basenames referenced by the active MSYS2 OpenSSL import libraries (supporting both OpenSSL 3 and OpenSSL 4 SDKs).

## v0.6.0

*Tag: [`v0.6.0`](https://github.com/mascarenhas/titan/releases/tag/v0.6.0) · Commit `bf85a3a`*

- **Browser WebAssembly target (`--target browser`):** Complete Emscripten compilation target shipping 21 standard library modules (including browser `io`, `os`, `lua`, `http` fetch client, `websocket` client, and browser-only `titan.browser` JavaScript bridge), source-attributed Wasm traces, Windows-host browser builds, and tool-free semantic companion packs for the language server.
- **Networking, HTTP, and PEG improvements:**
  - `net` and `ssl`: immutable `net.Address` snapshots from `Server:local_address` and `Connection:local_address` / `peer_address`, and default `TCP_NODELAY` with `Connection:set_no_delay`.
  - `http`: `Server:local_address`, `Request:local_address` / `peer_address`, `Response:is_committed`, header+first-body write coalescing, and skipped unread-body drains on non-reusable exchanges.
  - `peg`: cached wrapped match programs per `Pattern` to avoid recompiling LPegLabel wrappers on every `match` call.
- **Packaging and static composition:** First-class LuaRocks library module publishing (`titan-install`, per-module `titan-uninstall`, installed-source fallback), paired `.so`/`.a` outputs, static archive import closure for `--static` executables, and source-backed nominal recovery from compiled providers for semantic clients.
- **Type system and FFI refinements:** Maybe-const Arrays (`const? { T }`), preserved generic container views across erased boundaries, structured foreign function body grammar with zeroed automatic locals, Clang 23 `#line` literal compatibility, and hosted GitHub Actions CI across Linux, macOS, and Windows.
- **Reorganized documentation:** Complete rewrite of [The Titan Programming Language](/book/) (Parts I–IV, 27 standard library module chapters, Appendices A–D) and the [Effective Titan Style Guide](/book/style-guide/).
