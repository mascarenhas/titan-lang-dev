// Shared playground contract: project model, compiler Worker protocol, and the
// engine surface the UI consumes. Plain structured-clone records only; byte
// payloads are Uint8Arrays. Every position is a 0-based UTF-16 offset into the
// exact current text, and every range is half-open (CodeMirror offsets).

/** Project files keyed by relative POSIX path (see `engine/paths.ts`). */
export type Files = Record<string, string>;

export type PreviewMode = 'console' | 'canvas2d' | 'dom' | 'three' | 'cui';

export type ProviderId = 'cui' | 'gpu';

export type ProfileKey = 'base' | 'cui' | 'gpu' | 'cui+gpu';

/** Explicit opt-in host OPFS storage profile for standalone ZIP exports (never inferred). */
export interface BundleStorageProfile {
  mountPath: string;
  directory: string;
  args: readonly string[];
}

export interface ExampleDefinition {
  slug: string;
  title: string;
  category: 'Language' | 'Runtime' | 'Browser' | 'CUI';
  summary: string;
  bookLink: string;
  bookLabel?: string;
  previewMode: PreviewMode;
  providers?: readonly ProviderId[];
  bundleStorage?: BundleStorageProfile;
  files: Files;
}

export interface Project {
  v: 1;
  files: Files;
  previewMode: PreviewMode;
  bundleStorage?: BundleStorageProfile;
}

export interface Snapshot {
  revision: number;
  files: Files;
}

export interface Span {
  path: string;
  from: number;
  to: number;
}

export interface Diagnostic {
  message: string;
  severity: 'error' | 'warning';
  at?: Span;
}

export interface HoverSection {
  heading: string;
  lines: string[];
}

export interface HoverTag {
  name: string;
  value: string;
}

export interface HoverOrigin {
  path: string;
  line: number;
  col: number;
  endCol?: number;
}

export interface Hover {
  at: Span;
  signature: string;
  summary?: string;
  description?: string;
  sections?: HoverSection[];
  tags?: HoverTag[];
  origin?: HoverOrigin;
  declaration?: Span & { line?: number };
}

export interface Candidate {
  label: string;
  kind: string;
  detail?: string;
  summary?: string;
}

export interface Completion {
  replace: Span;
  items: Candidate[];
}

/** Archive entry emitted by `titanc.wasm` `emit` in dependency link order. */
export interface EmittedProvider {
  name: string;
  archiveSha256: string;
}

/** One compact binary `TLB\1` IR command stream emitted by ABI 3 `titanc.wasm`. */
export interface EmittedUnit {
  name: string;
  payload: Uint8Array;
}

/** Emitted launcher and module `TLB\1` units plus linked providers in dependency order. */
export interface Emit {
  launcher: EmittedUnit;
  units: EmittedUnit[];
  providers: EmittedProvider[];
  diagnostics: Diagnostic[];
}

/** Result of compiling project `.d.ts` files through `titanc`'s built-in bindgen. */
export interface GeneratedDts {
  files: Files;
  bindings: Files;
  combined_bindings: string | null;
  imports: string[];
  requested_roots: string[];
  requested_global_anchors: string[];
  diagnostics: Diagnostic[];
}

/** Generated `.bindings.mjs` payload carried alongside a built image when `.d.ts` files are present. */
export interface GeneratedBindings {
  combined: string;
  imports: string[];
}

/**
 * Where a function or block starts in its source. `from`/`to` are present only
 * for project files; a module generated from `.d.ts` has just a line and byte column.
 */
export interface TirSpan {
  path: string;
  line: number;
  col: number;
  from?: number;
  to?: number;
}

export interface TirModuleEntry {
  name: string;
  paths: string[];
}

export type TirEdgeKind = 'normal' | 'true' | 'false' | 'variant' | 'error' | 'cleanup';

export interface TirEdge {
  from_id: number;
  to_id: number;
  kind: TirEdgeKind;
  label: string;
}

/** One basic block; IDs are 1-based and `scope_id` 0 means no region. */
export interface TirBlockInfo {
  id: number;
  params: number;
  insts: number;
  scope_id: number;
  term_kind: string;
  term_summary: string;
  dump: string;
  span: TirSpan | null;
}

export interface TirHomeCounts {
  total: number;
  stable_local: number;
  root_slot: number;
  recovery_field: number;
  cell: number;
  tail: number;
  foreign_auto: number;
}

export interface TirFuncGraph {
  name: string;
  role: string;
  entry_id: number;
  blocks: TirBlockInfo[];
  edges: TirEdge[];
  homes: TirHomeCounts;
  regions: number;
  inst_total: number;
  dump: string;
  span: TirSpan | null;
}

export interface TirTlbStats {
  bytes: number;
  functions: number;
  blocks: number;
  values: number;
  dwarf_nodes: number;
  commands: number;
  sha256: string;
}

export interface TirTimings {
  snapshot_ms: number;
  lower_ms: number;
  verify_ms: number;
  physical_ms: number;
  llvm_ms: number;
  total_ms: number;
}

/**
 * One module's Semantic and Physical SSA TIR. The graphs are present exactly when
 * `tlb` is; `modules` lists only modules that checked, so it can lack `module_name`.
 */
export interface TirInspectResult {
  diagnostics: Diagnostic[];
  modules: TirModuleEntry[];
  module_name: string;
  semantic: TirFuncGraph[];
  physical: TirFuncGraph[];
  tlb: TirTlbStats | null;
  timings: TirTimings;
}

/** How often one kind of rewrite applied; toolchains may add kinds. */
export interface TirOptStat {
  name: string;
  count: number;
}

/** An inspection before or after Titan's own optimizer, which changes both graphs. */
export interface TirInspectOptResult extends TirInspectResult {
  optimized: boolean;
  opt_ms: number;
  opt_stats: TirOptStat[];
}

/** `can_optimize` is false for toolchains before Titan 0.7.3, which show only unoptimized TIR. */
export interface TirInspection extends TirInspectOptResult {
  can_optimize: boolean;
}

export interface ImageCapabilities {
  storage: 'vfs' | 'sql' | null;
  process: boolean;
  threads: boolean;
}

/** A deployable image: `app.mjs`, `app.wasm`, `app.wasm.trace.gz`, `app.wasm.map`, companions, and capabilities. */
export interface Image {
  mjs: string;
  wasm: Uint8Array;
  trace: Uint8Array;
  map: string;
  companions: Record<string, Uint8Array>;
  capabilities: ImageCapabilities;
}

export interface Section {
  name: string;
  bytes: number;
}

export interface Build {
  image: Image;
  sections: Section[];
  /** Module object names whose cached `.o` this build reused. */
  reused: string[];
  /** `link` covers wasm-ld, wasm-opt, and the trace table. */
  ms: { check: number; compile: number; link: number };
  /** Generated `.bindings.mjs` bundle when the project includes `.d.ts` files. */
  generatedBindings?: GeneratedBindings | null;
  /** Linked extra provider IDs reached by `emit` in dependency link order (e.g. `['gpu', 'cui']`). */
  providers?: ProviderId[];
  /** Whether any reached emitted module imports `cui.web` (activates optional HUD bindings). */
  cuiHud?: boolean;
  /** Whether any reached emitted module imports `gpu` or `gpu.cui` (activates WebGL2 GPU bindings). */
  gpuWebgl?: boolean;
}

export interface Cursor {
  path: string;
  offset: number;
}

export type Level = 'log' | 'info' | 'warn' | 'error';
export type Stage = 'check' | 'compile' | 'link';

export type AssetEncoding = 'identity' | 'gzip';

export interface PlaygroundAsset {
  path: string;
  tier: 1 | 2;
  bytes: number;
  mime: string;
  encoding: AssetEncoding;
  wireBytes: number;
}

export interface PlaygroundCuiProviderDescriptor {
  id: 'cui';
  repo: 'mascarenhas/titan-cui';
  revision: string;
  version: string;
  archiveName: 'cui.a';
  lockPath: 'providers/cui/cui.lock.json';
  catalogPath: 'providers/cui/cui_catalog.bin';
  archivePath: 'providers/cui/cui.a';
  archiveSha256: string;
  catalogSha256: string;
  bindings: {
    base: 'providers/cui/cui.bindings.mjs';
    panel: 'providers/cui/cui-panel.bindings.mjs';
    webgl: 'providers/cui/cui-webgl.bindings.mjs';
    hud: 'providers/cui/cui-hud.bindings.mjs';
  };
  noticesPath: 'licenses/cui-NOTICES.txt';
}

export interface PlaygroundGpuProviderDescriptor {
  id: 'gpu';
  repo: 'mascarenhas/titan-gpu';
  revision: string;
  version: string;
  archiveName: 'gpu.a';
  lockPath: 'providers/gpu/gpu.lock.json';
  catalogPath: 'providers/gpu/gpu_catalog.bin';
  archivePath: 'providers/gpu/gpu.a';
  archiveSha256: string;
  catalogSha256: string;
  bindings: {
    webgl: 'providers/gpu/gpu-webgl.bindings.mjs';
  };
  noticesPath: 'licenses/gpu-NOTICES.txt';
}

export type PlaygroundProviderDescriptor =
  | PlaygroundCuiProviderDescriptor
  | PlaygroundGpuProviderDescriptor;

export interface PlaygroundProviders {
  cui?: PlaygroundCuiProviderDescriptor;
  gpu?: PlaygroundGpuProviderDescriptor;
}

export interface PlaygroundManifest {
  schema: 3;
  version: string;
  titanRevision: string;
  profile: 'validation';
  /** Top-level SDK digests and target ABI key for link/relay authentication (asset rows stay digest-free). */
  sdkArchiveSha256?: string;
  sdkAbsentSha256?: string;
  sdkTargetAbiKey?: string;
  sdkSqliteSha256?: string;
  sdkStorageWorkerSha256?: string;
  providers?: PlaygroundProviders;
  assets: PlaygroundAsset[];
}

/** Request argument and reply value of each compiler Worker operation. */
export interface Operations {
  init: [{ manifest: PlaygroundManifest; base: string }, null];
  sync: [Snapshot, null];
  warm: [{ tier: 1 | 2 }, null];
  check: [null, Diagnostic[]];
  hover: [Cursor, Hover | null];
  complete: [Cursor, Completion | null];
  emit: [null, Emit];
  generate_dts: [null, GeneratedDts];
  inspect_tir: [{ moduleName?: string; optimize?: boolean }, TirInspection];
  cachedBuild: [null, Build | null];
  build: [null, Build];
  stdlib: [null, Files];
  clearCache: [null, null];
}

export type Op = keyof Operations;

export type Request = {
  [K in Op]: { id: number; revision: number; op: K; args: Operations[K][0] };
}[Op];

export type ReplyFailureCode = 'stale' | 'diagnostics' | 'toolchain';

export type Reply =
  | { [K in Op]: { id: number; revision: number; op: K; ok: true; value: Operations[K][1] } }[Op]
  | {
      id: number;
      revision: number;
      op: Op;
      ok: false;
      code: ReplyFailureCode;
      message: string;
      diagnostics?: Diagnostic[];
    };
export type Progress =
  | { event: 'asset'; tier: 1 | 2; path: string; loaded: number; total: number; cached: boolean }
  | { event: 'stage'; id: number; revision: number; stage: Stage; state: 'start' | 'end'; ms?: number }
  /** Whether assets persist in Cache Storage; `false` means they last for this session only. */
  | { event: 'storage'; persistent: boolean };

export type RunEvent =
  | { type: 'stream'; channel: 'stdout' | 'stderr'; bytes: Uint8Array }
  | { type: 'console'; level: Level; text: string }
  | { type: 'bindings'; names: string[] }
  | { type: 'ready' }
  | { type: 'stop-request' }
  | { type: 'stopped' }
  | { type: 'result'; kind: 'returned' | 'exited' | 'failed'; status: number; bytes: Uint8Array; trace: Uint8Array }
  | { type: 'error'; message: string };

export interface RunOptions {
  build: Build;
  project: Project;
  revision: number;
  preview: HTMLElement;
  stdin?: string;
  onEvent: (event: RunEvent) => void;
}

export interface Engine {
  request<K extends Op>(op: K, args: Operations[K][0], revision: number): Promise<Operations[K][1]>;
  run(options: RunOptions): { stop(): void };
  dispose(): void;
}

/** A failed compiler request: the Worker's failure code and any diagnostics. */
export interface EngineRequestError extends Error {
  code: ReplyFailureCode;
  diagnostics?: Diagnostic[];
}
