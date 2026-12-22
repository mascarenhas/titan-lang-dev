---
title: "Changelog"
description: "Release notes and milestones for the Titan programming language."
---

# Changelog

Release highlights for the [Titan programming language](https://github.com/mascarenhas/titan/releases). See the [Installation Guide](/book/installation/) for prefix layout and upgrade rules.

## v0.7.0

*Tag: [`v0.7.0`](https://github.com/mascarenhas/titan/releases/tag/v0.7.0)*

- **Self-hosted Titan compiler and ABI 3 (`titan#484`):** Replaced the legacy Lua 0.6 compiler and generated-C pipeline with the self-hosted Titan compiler emitting LLVM IR directly, ABI 3 container/object metadata (`TTMD`/`TPK`/`TLB\1`), and single-executable Windows builds (no per-app DLL). Legacy `titan-compiler/*.lua`, Busted specs, and `TITAN_EXTRA_*`/`--cflag` knobs are retired; use `TITAN_PATH_0_7` and built-in `--coverage`.
- **Browser Playground v3:** Upgraded `/play/` (`0.7.0-1`) from YoWASP Clang to the self-hosted `titanc.wasm` compiler and single-threaded offline LLVM/LLD WebAssembly reactor (`llvm-worker.wasm.gz`), with format-2 extra providers, `.wasm.trace.gz` source-mapped stack traces, and `titan-playground-v3-` Cache Storage scoping.
- **Ecosystem 0.7 compatibility (`titan-cui` `0.5.0`, `titan-gpu` `0.3.0`, `titan-mk` `0.2.0`, `foundry-relay` `0.2.0`, `vscode-titan` `0.2.0`):** Each package requires Titan `0.7.x` (`~> 0.7`). Projects pinned to Titan `0.6.7` should stay on `titan-cui` `0.4.0`, `titan-gpu` `0.2.1`, `titan-mk` `0.1.1`, `foundry-relay` `0.1.0`, and `vscode-titan` `0.1.3`.

## v0.6.7

*Tag: [`v0.6.7`](https://github.com/mascarenhas/titan/releases/tag/v0.6.7) · Commit `0164473`*

- **Browser page-unload JSPI stack retirement (`titan#481`, `titan#483`):** Reloading or leaving a page no longer leaves a suspended Titan drive rooting the old `Window`, `Document`, DOM tree, and `WebAssembly.Memory` across Chromium, Firefox, and WebKit. The browser loader skips automatic shutdown on back/forward cache entry (`event.persisted === true`) and abandons synchronously on nonpersisted `pagehide` so JSPI stacks unwind cleanly (including detached iframes).
- **Browser reflection hot-path optimization (`titan#482`, `titan#483`):** Eliminates ~98% of per-frame transient JavaScript allocations and repeated UTF-8 member-name decoding across the capability-attenuated reflection bridge (`titan-browser.mjs` + closure-free forwarding in `titan-wasm-factory.mjs`), roughly halving JS bridge CPU time on dense WebGL draw submissions with zero ABI or capability-manifest changes.
- **`titan-cui` `0.3.3`, `titan-gpu` `0.2.0`, and `vscode-titan` `0.1.3` ([cui.titan-lang.dev](https://cui.titan-lang.dev), [gpu.titan-lang.dev](https://gpu.titan-lang.dev)):** Upgraded `/play/` to Titan `0.6.7`, `titan-cui` `0.3.3` (removing the two per-frame `GlPresenter` `gl.getError()` IPC stalls), and `titan-gpu` `0.2.0` (`titan-gpu#3`, default-unchecked buffer/texture uploads plus opt-in `Device:set_checked_uploads(enabled)`), alongside `vscode-titan` `0.1.3` bundled with Titan `0.6.7`.
- **`titan-cui` `0.4.0` and `titan-gpu` `0.2.1` in `/play/` ([cui.titan-lang.dev](https://cui.titan-lang.dev), [gpu.titan-lang.dev](https://gpu.titan-lang.dev)):** Upgraded `/play/` (`0.6.7-2`) to `titan-cui` `0.4.0` (native touch-scrolling with inertia, slider directional lock and `cui.DENSITY_TOUCH`, visible missing-glyph `.notdef` rendering with `theme.has_glyph`, 32 new Lucide 1.91.0 icons (`168 → 200`), real browser multi-touch slot routing and virtual-keyboard discipline, viewport touch/safe-area metadata, and window close interception) and `titan-gpu` `0.2.1` (widening `titan-cui` compatibility to `>= 0.3.0, < 0.5`).

## v0.6.6

*Tag: [`v0.6.6`](https://github.com/mascarenhas/titan/releases/tag/v0.6.6) · Commit `532910a`*

- **Static linter rules (`titan#475`, `titan#480`):** Added two opt-in `titanc --lint` hints — `tautological-boolean-test` (flagging `is boolean` / `is boolean?` tests lowered via Lua truthiness) and `falsy-ternary-branch` (flagging unparenthesized `a and b or c` ternaries where `b` can be falsy) — and fixed `const` wording in `boolean-option-silent-truthiness-local`.
- **Browser `WebAssembly.Module` reuse (`titan#476`):** Exported named `compile(options)` alongside default `create(options)` in generated browser wrappers and accepted `{ wasmModule, traceBytes }` in `create(options)` so multi-instance hosts can compile once and instantiate many times without refetching.
- **Readable uncaught `Error` values (`titan#477`):** Added `string.convertible<|T|>(v, fn)` for `__tostring` registration, registered formatters across all seven standard-library `Error` families (`async`, `json`, `sqlite3`, `ssl`, `thread`, `url`, `websocket`), and wrapped native standalone entrypoint error printing in protected `__tostring` formatting.
- **Language, stdlib, and CLI ergonomics (`titan#478`, `titan#479`, `titan-skills#68`):** Added integer `math.imin` / `math.imax`, repeatable `_` discard parameters, `{}` empty-table context propagation across `or` fallbacks, accumulating repeated `-t` / `--tree` flags, actionable `--exe` entrypoint mismatch diagnostics, and targeted syntax diagnostics for nested `local function` declarations inside blocks.
- **`titan-cui` `0.3.2` and `titan-gpu` `0.1.1` in `/play/` ([cui.titan-lang.dev](https://cui.titan-lang.dev), [gpu.titan-lang.dev](https://gpu.titan-lang.dev)):** Upgraded the Browser Playground to Titan `0.6.6`, `titan-cui` `0.3.2` (browser pointer/wheel `ui:key_mods()` synchronization, release-time modifier barriers, dual-mode UI + headless `compile()` guidance, and readable uncaught `cui.Error`), and `titan-gpu` `0.1.1` (`gpu.BLEND_PREMULTIPLIED_ADDITIVE` preset, straight-alpha `BLEND_ADDITIVE` documentation, and readable uncaught `gpu.Error`).

## v0.6.5

*Tag: [`v0.6.5`](https://github.com/mascarenhas/titan/releases/tag/v0.6.5) · Commit `537af67`*

- **C99 FFI ergonomics and ownership safety (`titan#474`, `titan-skills#67`):** Bridged `foreign bool` with Titan `boolean`, restricted `string` coercion to `const char *` (explicit cast required for mutable `char *`), added C struct and union compound literals (`foreign T { ... }`), added value-checked implicit C integer constant conversions (including bit-fields and probed enum carriers), published typed compound-literal object macros, rendered macro-shadowed C types with `__typeof__(T)`, and added a static checker error rejecting escaping temporary `owned` C values decaying to borrowed pointers.
- **Scoped synchronous C-to-Titan callbacks (`titan#474`):** Added runtime-lifted `titan_scope` and `titan_scope_token` (`titan/scope.h`) with the zero-new-keyword `in <exp> do ... catch ... [else ...] end` statement inside `foreign function` bodies, supporting direct synchronous callback adoption, unassignable `const`-field C aggregate returns, and pinned-coroutine yield refusal; migrated all 52 `titan.uv` and `titan.http` native callbacks onto direct state scopes with zero new public stdlib APIs.
- **Browser packaging, pointer sinks, and multi-provider playground (`titan#474`):** Added `dist/browser/` staging in `titan-install` / `titan-uninstall`, `--export-lib` and `--export-framework` library export flags, external browser archive mode for third-party `titanc --target browser` libraries, bounded pointer-source WebGL2 / Canvas 2D leaf sinks in `titan.browser`, and format-2 lock-authenticated `make playground-provider` bundles.
- **`titan-cui` `0.1.0` and Browser Playground CUI showcases ([cui.titan-lang.dev](https://cui.titan-lang.dev)):** Upgraded `/play/` to Titan `0.6.5` with lazy on-demand `titan-cui` loading (zero CUI bytes fetched for non-CUI programs), host-owned ephemeral SQLite storage relay for opaque preview frames, standalone OPFS ZIP parity, six unified native/browser CUI showcases (*Hello CUI*, *Todo CUI*, *Caffeine Instrument*, *Async Dashboard*, *Orbital HUD*, and *Workbench Studio*), and editable Markdown `README.md` guides across all 19 Playground examples.
- **`titan-cui` `0.2.0` / `0.3.1`, `titan-gpu` `0.1.0`, and Browser Playground GPU showcases ([gpu.titan-lang.dev](https://gpu.titan-lang.dev)):** Upgraded `/play/` to `titan-cui` `0.3.1` (high-level typed `cui.views`, `cui.kanban`, `cui.forms`, and `cui.commands`, zero-copy OpenGL/WebGL2 texture-lease viewports, and mobile touch/pinch-to-zoom fixes) and added lazy on-demand `titan-gpu` `0.1.0` support with two unified native/browser GPU+CUI showcases (*3D Gravity Assist (GPU)* and *Arcane Library (GPU)* with collapsible mobile HUD and touch controls) alongside improved 2-space CodeMirror indentation and context-gated completions.

## v0.6.4

*Tag: [`v0.6.4`](https://github.com/mascarenhas/titan/releases/tag/v0.6.4) · Commit `96f83c0`*

- **`titan.browser` runtime primitives and offline `.d.ts` binding generator (`titan#468`, `titan#472`, `titan-skills#66`):** Expanded `titan.browser` with safe integers (`BrowserValue.safe_int`), outbound `BrowserOptions` bags, capability-attenuated reflection manifests, bulk byte transfers and zero-copy leaf sinks, Promise async wrappers, synchronous JS callbacks, coalescing DOM/rAF/ResizeObserver event adapters, and RAII `HandleScope`. Added `titan-dts-gen` (zero-dependency LPegLabel `.d.ts` parser and emitter with `@titan-rename`, automatic `snake_case`, generated and custom `bindings.js` composition, `--bindings` / `--import-map` runner support, and structured `.d.ts` source provenance docs), plus the companion `titan-dts-bindings` agent skill.
- **Compile, link, and trace speedups (`titan#469`, `titan#471`):** Compacted generated C99 across Lua-interop helpers, closed-program local wrapper sealing, cold `value`-call outlining, module string-literal pooling, fresh-white nominal allocation, and statement-scoped temp slot reuse, and accelerated DWARF `.debug_line`, source-map, and trace-table encoding in native C (`titan_browsertrace.h`), cutting cold browser playground builds by ~2× and shrinking linked `.wasm` images by 16–22% with zero runtime regression. Also fixed signed comparisons against unary `#string` lengths (`tsslen`).
- **`titan-browser` LuaRocks package (`titan#470`):** Published `titan-browser` on LuaRocks so the `wasi-sdk` 34 / Binaryen 133 browser Lua runtime and 24-module SDK install directly via `luarocks install titan-browser`.
- **Browser Playground `.d.ts` editing, speedups, and persistence (`titan-lang-dev#5`, `titan-lang-dev#8`):** Added editable `.d.ts` files with Tier-1 in-browser binding generation, a read-only `Generated bindings` drawer, incremental `titanc.wasm` analysis caching, VS Code-parity hover cards with clickable `.d.ts` provenance links, priority/superseding worker queues, per-example source and compiled IndexedDB persistence with `Reset`, geometric buffer growth for YoWASP Clang, and parallel TU compilation—eliminating all 398 lines of handwritten `bindings.js` across *Mini-React*, *Huygens Landing on Titan*, and *3D Gravity Assist Simulator*.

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
