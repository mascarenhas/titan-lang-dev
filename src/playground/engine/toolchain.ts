// The playground build pipeline, shared verbatim by the compiler Worker and
// `scripts/verify-examples.mjs`: ABI 3 `titanc.wasm` checks, analyzes, runs
// offline `.d.ts` bindgen, and emits compact binary `TLB\1` IR units; the
// offline WebAssembly LLVM+LLD reactor (`llvm-worker.wasm`) lowers each unit to
// a relocatable `.o` and links `app.wasm` in-memory; `prepare_trace` extracts
// the compact DWARF line table into a v3 source map and classifies authoritative
// link-gated capabilities; slim Binaryen 133 `wasm-opt` instruments stack checks
// while rewriting the source map (`-ism/-osm/-osu`); and `build_trace` writes
// the deterministic `.wasm.trace.gz` table and embeds the loader.
// No DOM, no network: assets arrive through `AssetSource`.

import type {
  Build, Completion, Cursor, Diagnostic, Emit, EmittedProvider, EmittedUnit, Files, GeneratedBindings,
  GeneratedDts, Hover, Image, ImageCapabilities, PlaygroundManifest, PlaygroundProviderDescriptor, ProfileKey,
  ProviderId, Stage, TirInspectOptResult, TirInspectResult,
} from '../types.ts';
import type { BuildStore } from './build-cache.ts';
import {
  hasDtsFiles, isCompilerSourcePath, isValidBuildProviders, isValidGeneratedBindings, unsupportedDtsImports,
} from './paths.ts';
import { buildProfile, detectProviderConflicts, detectReachedCuiHud, detectReachedGpuWebgl } from './providers.ts';
import { wasmSections } from './wasm-sections.ts';

/** Playground manifest assets, however the host stores and loads them. */
export interface AssetSource {
  readonly version: string;
  readonly scope?: string;
  readonly manifest?: PlaygroundManifest;
  bytes(path: string): Promise<Uint8Array>;
  sha256?(path: string): Promise<string>;
  evict?(path: string, expectedBytes?: Uint8Array): Promise<void>;
  wasmModule(path: string): Promise<WebAssembly.Module>;
  importModule(path: string): Promise<Record<string, unknown>>;
}

export interface PreparedTrace {
  wasm: Uint8Array;
  map: Uint8Array;
  capabilities: ImageCapabilities;
}

export interface BuildTraceInput {
  linked: Uint8Array;
  map?: Uint8Array | string;
  identity: string;
  factory: string;
  loader: string;
  vfs?: string;
  sql?: string;
  worker?: string;
  sqlite?: Uint8Array;
  process?: string;
  threads?: string;
}

/** The ABI 3 `titanc.mjs` adapter. */
export interface Compiler {
  check(files: Files): Promise<Diagnostic[]>;
  hover(files: Files, at: Cursor): Promise<Hover | null>;
  complete(files: Files, at: Cursor): Promise<Completion | null>;
  emit(files: Files, identity: string): Promise<Emit>;
  generate_dts(files: Files): Promise<GeneratedDts>;
  /** Absent from toolchains before Titan 0.7.2. */
  inspect_tir?(files: Files, moduleName?: string): Promise<TirInspectResult>;
  /** Absent from toolchains before Titan 0.7.3. */
  inspect_tir_opt?(files: Files, moduleName?: string, optimize?: boolean): Promise<TirInspectOptResult>;
  prepare_trace(linked: Uint8Array): Promise<PreparedTrace>;
  build_trace(input: BuildTraceInput): Promise<Image>;
  dispose(): Promise<void>;
}

export interface ProviderCatalogInput {
  lock: Record<string, string>;
  catalog: Uint8Array;
}

/** Opaque frozen handle to a provider archive authenticated and privately owned by one `Toolchain`. */
export interface VerifiedProviderArchive {
  readonly id: ProviderId;
  readonly name: string;
  readonly sha256: string;
}

export interface LinkPlanTarget {
  readonly abi_key: string;
  readonly cpu: string;
  readonly data_layout: string;
  readonly features: string;
  readonly profile: string;
  readonly triple: string;
}

export interface LinkPlanArtifact {
  readonly bytes: number;
  readonly encoding?: string;
  readonly path: string;
  readonly sha256: string;
  readonly runner?: string;
  readonly worker?: string;
}

export interface LinkPlan {
  readonly abi: number;
  readonly compiler_wasm: LinkPlanArtifact;
  readonly dts_bundle: LinkPlanArtifact;
  readonly link_flags: readonly string[];
  readonly llvm_worker: LinkPlanArtifact;
  readonly optimizer_flags: readonly string[];
  readonly provider_archive: LinkPlanArtifact;
  readonly runtime_inputs: readonly string[];
  readonly target: LinkPlanTarget;
}

export interface Tier1Assets {
  adapter: Record<string, unknown>;
  runner: (options?: Record<string, unknown>) => unknown;
  wasm: Uint8Array;
  targetPack: Uint8Array;
  catalog: Uint8Array;
  absentModules: Uint8Array;
  dtsBundle: Uint8Array;
  linkPlan: LinkPlan;
}

export interface OpenCompilerOptions {
  providers?: readonly ProviderCatalogInput[];
  /** Pre-loaded Tier 1 bytes (`Uint8Array`, never `WebAssembly.Module`). */
  tier1?: Tier1Assets;
}

type OpenCompiler = (input: {
  wasm: Uint8Array;
  runner: (options?: Record<string, unknown>) => unknown;
  targetPack: Uint8Array;
  catalog: Uint8Array;
  sdkSha256: string;
  absentModules: Uint8Array;
  dtsBundle: Uint8Array;
  providers?: readonly ProviderCatalogInput[];
}) => Promise<Compiler>;

interface LlvmWorker {
  emitObject(options: {
    triple: string;
    cpu: string;
    features: string;
    dataLayout: string;
    optimized: boolean;
    commands: Uint8Array;
  }): Uint8Array;
  mountFiles(fileMap: Record<string, Uint8Array>): void;
  link(options: { files: Record<string, Uint8Array>; args: string[]; outputPath: string }): Uint8Array;
  dispose(): void;
}

interface ParsedBrowserTargetPack {
  triple: string;
  cpu: string;
  features: string;
  dataLayout: string;
  abiKey: Uint8Array;
  packKey: Uint8Array;
  profile: string;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

interface EmscriptenModule {
  FS: { writeFile(path: string, data: Uint8Array): void; readFile(path: string): Uint8Array; unlink(path: string): void };
  callMain(args: string[]): number;
}

type WasmOptFactory = (options: Record<string, unknown>) => Promise<EmscriptenModule>;

export const TIER1_PATHS: readonly string[] = [
  'titanc.mjs',
  'titanc.runner.mjs',
  'titanc.wasm',
  'target.tpk',
  'stdlib_catalog.bin',
  'absent-modules',
  'dts-bundle.lua',
  'link-plan.json',
];

export const RUNTIME_INPUTS: readonly string[] = [
  'crt1-reactor.o',
  'titan-runtime.a',
  'liblua.a',
  'libsetjmp.a',
  'libwasi-emulated-getpid.a',
  'libwasi-emulated-signal.a',
  'libwasi-emulated-process-clocks.a',
  'libc.a',
  'libclang_rt.builtins.a',
];

/** Every asset `Toolchain.open` loads eagerly; licenses and lazy companions load separately. */
export const TIER2_PATHS: readonly string[] = [
  'llvm_worker.mjs',
  'llvm-worker.wasm',
  'wasm-opt.mjs',
  'wasm-opt.wasm',
  'titan-wasm-factory.mjs',
  'titan-browser.mjs',
  'titan.a',
  ...RUNTIME_INPUTS,
];

/** A failure of the LLVM/LLD/Binaryen toolchain itself, never a Titan language error. */
export class ToolchainError extends Error {
  override name = 'ToolchainError';
}

/** Titan diagnostics that stopped compilation. */
export class DiagnosticsError extends Error {
  override name = 'DiagnosticsError';
  readonly diagnostics: Diagnostic[];

  constructor(diagnostics: Diagnostic[]) {
    super(diagnostics.find(d => d.severity === 'error')?.message ?? 'the project has errors');
    this.diagnostics = diagnostics;
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
const LOCK_FIELDS = [
  'abi_key',
  'archive_sha256',
  'catalog_sha256',
  'format',
  'members_sha256',
  'name',
  'sdk_sha256',
] as const;
const bufferDigestCache = new WeakMap<Uint8Array, Promise<string>>();

/**
 * Computes SHA-256 hex once per immutable `Uint8Array` object identity.
 * Always hashes the exact passed `bytes` buffer — never re-fetching by `path`.
 */
export function hashPayload(bytes: Uint8Array): Promise<string> {
  let cached = bufferDigestCache.get(bytes);
  if (!cached) {
    cached = Promise.resolve(crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)).then(buf =>
      Array.from(new Uint8Array(buf), byte => byte.toString(16).padStart(2, '0')).join(''));
    cached.catch(() => { if (bufferDigestCache.get(bytes) === cached) bufferDigestCache.delete(bytes); });
    bufferDigestCache.set(bytes, cached);
  }
  return cached;
}

function validateLinkPlan(raw: unknown): LinkPlan {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ToolchainError('link-plan.json must be an object');
  }
  const plan = raw as Record<string, unknown>;
  if (plan.abi !== 3) throw new ToolchainError(`link-plan.json must declare abi 3 (got ${String(plan.abi)})`);
  const checkArtifact = (key: string) => {
    const a = plan[key] as Record<string, unknown> | undefined;
    if (!a || typeof a !== 'object' || typeof a.path !== 'string' || !a.path ||
        typeof a.sha256 !== 'string' || !HEX64.test(a.sha256) ||
        typeof a.bytes !== 'number' || !Number.isSafeInteger(a.bytes) || a.bytes < 0) {
      throw new ToolchainError(`link-plan.json ${key} entry is invalid`);
    }
  };
  checkArtifact('compiler_wasm');
  checkArtifact('dts_bundle');
  checkArtifact('llvm_worker');
  checkArtifact('provider_archive');
  for (const key of ['link_flags', 'optimizer_flags', 'runtime_inputs'] as const) {
    const arr = plan[key];
    if (!Array.isArray(arr) || arr.length === 0 || !arr.every(v => typeof v === 'string' && v.length > 0)) {
      throw new ToolchainError(`link-plan.json ${key} must be a non-empty string array`);
    }
  }
  const runtimeInputs = plan.runtime_inputs as string[];
  if (runtimeInputs.join(',') !== RUNTIME_INPUTS.join(',')) {
    throw new ToolchainError(`link-plan.json runtime_inputs mismatch (${runtimeInputs.join(',')})`);
  }
  const t = plan.target as Record<string, unknown> | undefined;
  if (!t || typeof t !== 'object' || t.profile !== 'validation' ||
      typeof t.abi_key !== 'string' || !HEX64.test(t.abi_key) ||
      typeof t.triple !== 'string' || !t.triple ||
      typeof t.cpu !== 'string' || !t.cpu ||
      typeof t.features !== 'string' || !t.features ||
      typeof t.data_layout !== 'string' || !t.data_layout) {
    throw new ToolchainError('link-plan.json target descriptor is invalid');
  }
  return raw as LinkPlan;
}

/** Loads and authenticates Tier 1 ABI 3 compiler adapter, runner, target pack, catalog, `.d.ts` bundle, and link plan. */
export async function loadTier1Assets(assets: AssetSource): Promise<Tier1Assets> {
  const [adapter, runnerMod, wasm, targetPack, catalog, absentModules, dtsBundle, linkPlanBytes] = await Promise.all([
    assets.importModule('titanc.mjs'),
    assets.importModule('titanc.runner.mjs'),
    assets.bytes('titanc.wasm'),
    assets.bytes('target.tpk'),
    assets.bytes('stdlib_catalog.bin'),
    assets.bytes('absent-modules'),
    assets.bytes('dts-bundle.lua'),
    assets.bytes('link-plan.json'),
  ]) as [
    Record<string, unknown>,
    Record<string, unknown>,
    Uint8Array,
    Uint8Array,
    Uint8Array,
    Uint8Array,
    Uint8Array,
    Uint8Array,
  ];
  if (typeof adapter.openCompiler !== 'function') throw new ToolchainError('titanc.mjs does not export openCompiler');
  if (typeof runnerMod.default !== 'function') throw new ToolchainError('titanc.runner.mjs does not export a default factory');
  let parsedPlan: unknown;
  try {
    parsedPlan = JSON.parse(new TextDecoder().decode(linkPlanBytes));
  } catch (error) {
    await assets.evict?.('link-plan.json', linkPlanBytes);
    throw new ToolchainError(`link-plan.json is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  const linkPlan = validateLinkPlan(parsedPlan);
  const [wasmSha, dtsSha, absentSha] = await Promise.all([
    hashPayload(wasm),
    hashPayload(dtsBundle),
    hashPayload(absentModules),
  ]);
  if (wasmSha !== linkPlan.compiler_wasm.sha256) {
    await assets.evict?.('titanc.wasm', wasm);
    throw new ToolchainError(`titanc.wasm digest mismatch (${wasmSha} != ${linkPlan.compiler_wasm.sha256})`);
  }
  if (dtsSha !== linkPlan.dts_bundle.sha256) {
    await assets.evict?.('dts-bundle.lua', dtsBundle);
    throw new ToolchainError(`dts-bundle.lua digest mismatch (${dtsSha} != ${linkPlan.dts_bundle.sha256})`);
  }
  if (assets.manifest?.sdkArchiveSha256 && linkPlan.provider_archive.sha256 !== assets.manifest.sdkArchiveSha256) {
    await assets.evict?.('link-plan.json', linkPlanBytes);
    throw new ToolchainError(
      `link-plan.json titan.a digest ${linkPlan.provider_archive.sha256} does not match manifest ${assets.manifest.sdkArchiveSha256}`,
    );
  }
  if (assets.manifest?.sdkAbsentSha256 && absentSha !== assets.manifest.sdkAbsentSha256) {
    await assets.evict?.('absent-modules', absentModules);
    throw new ToolchainError(`absent-modules digest mismatch (${absentSha} != ${assets.manifest.sdkAbsentSha256})`);
  }
  if (assets.manifest?.sdkTargetAbiKey && linkPlan.target.abi_key !== assets.manifest.sdkTargetAbiKey) {
    await assets.evict?.('link-plan.json', linkPlanBytes);
    throw new ToolchainError(
      `link-plan.json target ABI key ${linkPlan.target.abi_key} does not match manifest ${assets.manifest.sdkTargetAbiKey}`,
    );
  }
  return {
    adapter,
    runner: runnerMod.default as (options?: Record<string, unknown>) => unknown,
    wasm,
    targetPack,
    catalog,
    absentModules,
    dtsBundle,
    linkPlan,
  };
}

/**
 * Loads and authenticates an extra provider's format-2 lock and `TPG\1` semantic catalog.
 * Passes the nested `lockWrapper.lock` (never the outer wrapper) to `titanc.mjs`,
 * evicting ONLY the offending path on mismatch.
 */
export async function loadProviderCatalog(assets: AssetSource, id: ProviderId): Promise<ProviderCatalogInput> {
  const desc = assets.manifest?.providers?.[id];
  if (!desc) throw new ToolchainError(`playground manifest does not declare provider '${id}'`);
  const [lockBytes, catalog] = await Promise.all([
    assets.bytes(desc.lockPath),
    assets.bytes(desc.catalogPath),
  ]);
  const catalogSha = await hashPayload(catalog);
  if (catalogSha !== desc.catalogSha256) {
    await assets.evict?.(desc.catalogPath, catalog);
    throw new ToolchainError(`${desc.catalogPath} digest mismatch (${catalogSha} != ${desc.catalogSha256})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(lockBytes));
  } catch (error) {
    await assets.evict?.(desc.lockPath, lockBytes);
    throw new ToolchainError(`${desc.lockPath} is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  const wrapper = parsed as { lock?: unknown } | null;
  if (!wrapper || typeof wrapper !== 'object' || Array.isArray(wrapper) ||
      !wrapper.lock || typeof wrapper.lock !== 'object' || Array.isArray(wrapper.lock)) {
    await assets.evict?.(desc.lockPath, lockBytes);
    throw new ToolchainError(`${desc.lockPath} must contain a nested lock object`);
  }
  const rawLock = wrapper.lock as Record<string, unknown>;
  const lock: Record<string, string> = {};
  for (const key of LOCK_FIELDS) {
    const val = rawLock[key];
    if (typeof val !== 'string' || !val) {
      await assets.evict?.(desc.lockPath, lockBytes);
      throw new ToolchainError(`${desc.lockPath} lock.${key} must be a non-empty string`);
    }
    lock[key] = val;
  }
  if (lock.format !== '2' || !HEX64.test(lock.abi_key) || !HEX64.test(lock.members_sha256) || !HEX64.test(lock.sdk_sha256)) {
    await assets.evict?.(desc.lockPath, lockBytes);
    throw new ToolchainError(`${desc.lockPath} is not a valid ABI 3 format-2 provider lock`);
  }
  if (lock.name !== desc.archiveName || lock.archive_sha256 !== desc.archiveSha256 ||
      lock.catalog_sha256 !== desc.catalogSha256) {
    await assets.evict?.(desc.lockPath, lockBytes);
    throw new ToolchainError(`${desc.lockPath} does not match manifest provider descriptor for '${id}'`);
  }
  if (assets.manifest?.sdkArchiveSha256 && lock.sdk_sha256 !== assets.manifest.sdkArchiveSha256) {
    await assets.evict?.(desc.lockPath, lockBytes);
    throw new ToolchainError(`${desc.lockPath} sdk_sha256 does not match manifest sdkArchiveSha256`);
  }
  if (assets.manifest?.sdkTargetAbiKey && lock.abi_key !== assets.manifest.sdkTargetAbiKey) {
    await assets.evict?.(desc.lockPath, lockBytes);
    throw new ToolchainError(`${desc.lockPath} abi_key does not match manifest sdkTargetAbiKey`);
  }
  return { lock, catalog };
}

export async function openCompiler(assets: AssetSource, options: OpenCompilerOptions = {}): Promise<Compiler> {
  const tier1 = options.tier1 ?? await loadTier1Assets(assets);
  const open: unknown = tier1.adapter.openCompiler;
  if (typeof open !== 'function') throw new ToolchainError('titanc.mjs does not export openCompiler');
  const providers = options.providers ?? [];
  return (open as OpenCompiler)({
    wasm: tier1.wasm,
    runner: tier1.runner,
    targetPack: tier1.targetPack,
    catalog: tier1.catalog,
    sdkSha256: tier1.linkPlan.provider_archive.sha256,
    absentModules: tier1.absentModules,
    dtsBundle: tier1.dtsBundle,
    ...(providers.length > 0 ? { providers } : {}),
  });
}

export interface VerifiedLinkPlan {
  orderedNames: string[];
  extraIds: ProviderId[];
  expectedByName: Map<string, string>;
}

/**
 * Fail-closed pre-`lld` verification of `emit.providers`:
 * enforces non-empty `{ name, archiveSha256 }[]`, exactly one `'titan.a'` anchor
 * matching the mounted SDK archive digest (and manifest `sdkArchiveSha256`),
 * unique known extra provider archive names matching manifest descriptors, and
 * exact emitted dependency link order.
 */
export function verifyEmittedProviders(
  emitted: readonly EmittedProvider[] | undefined,
  sdkArchiveSha256: string,
  manifest?: PlaygroundManifest | null,
): VerifiedLinkPlan {
  if (!Array.isArray(emitted) || emitted.length === 0) {
    throw new ToolchainError('compiler emit returned no provider link list');
  }
  if (manifest?.sdkArchiveSha256 && sdkArchiveSha256 !== manifest.sdkArchiveSha256) {
    throw new ToolchainError(`mounted titan.a digest ${sdkArchiveSha256} does not match manifest ${manifest.sdkArchiveSha256}`);
  }
  const byArchiveName = new Map<string, PlaygroundProviderDescriptor>();
  if (manifest?.providers) {
    for (const desc of Object.values(manifest.providers)) {
      if (desc) byArchiveName.set(desc.archiveName, desc);
    }
  }
  const seen = new Set<string>();
  const orderedNames: string[] = [];
  const extraIds: ProviderId[] = [];
  const expectedByName = new Map<string, string>();
  let sdkCount = 0;
  for (const item of emitted) {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name ||
        typeof item.archiveSha256 !== 'string' || !HEX64.test(item.archiveSha256)) {
      throw new ToolchainError('compiler emit returned a malformed provider entry');
    }
    if (seen.has(item.name)) {
      throw new ToolchainError(`compiler emit named duplicate provider archive '${item.name}'`);
    }
    seen.add(item.name);
    orderedNames.push(item.name);
    expectedByName.set(item.name, item.archiveSha256);
    if (item.name === 'titan.a') {
      sdkCount++;
      if (item.archiveSha256 !== sdkArchiveSha256) {
        throw new ToolchainError(
          `emitted titan.a digest ${item.archiveSha256} does not match mounted SDK archive ${sdkArchiveSha256}`,
        );
      }
    } else {
      const desc = byArchiveName.get(item.name);
      if (!desc) {
        throw new ToolchainError(`compiler emit requested unknown provider archive '${item.name}'`);
      }
      if (item.archiveSha256 !== desc.archiveSha256) {
        throw new ToolchainError(
          `emitted ${item.name} digest ${item.archiveSha256} does not match manifest ${desc.archiveSha256}`,
        );
      }
      extraIds.push(desc.id);
    }
  }
  if (sdkCount !== 1) {
    throw new ToolchainError(`compiler emit must anchor titan.a exactly once (found ${sdkCount})`);
  }
  return { orderedNames, extraIds, expectedByName };
}

/**
 * Project inventory passed to `titanc.wasm`: full source text for `.titan` and
 * `.d.ts` files, and an empty-string sentinel for every other project filename
 * so `.d.ts` output collision preflight sees user-owned paths without letting
 * content-only `bindings.js` edits invalidate compilation.
 */
export function compilerSources(files: Files): Files {
  const sources: Files = {};
  for (const [path, text] of Object.entries(files)) sources[path] = isCompilerSourcePath(path) ? text : '';
  return sources;
}

const utf8 = new TextEncoder();

/** SHA-256 over length-delimited UTF-8 fields, so no field can bleed into the next. */
async function recipeDigest(fields: string[]): Promise<string> {
  const parts = fields.map(field => utf8.encode(field));
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length + 12, 0));
  let offset = 0;
  for (const part of parts) {
    const length = utf8.encode(`${part.length}:`);
    out.set(length, offset);
    out.set(part, offset + length.length);
    offset += length.length + part.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', out.subarray(0, offset)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

// Bump when this file changes how sources become an image or an object.
const IMAGE_RECIPE = 'titan-playground-image/7';
const OBJECT_RECIPE = 'titan-playground-object/2';

/**
 * The image identity: the cache scope (version, Titan revision, SDK/provider
 * digests, target ABI key), compiler profile, this pipeline's recipe version,
 * every `.titan` / `.d.ts` path with its exact text, and every non-compiler
 * filename (as an empty sentinel) for `.d.ts` collision preflight.
 */
export function imageIdentity(scope: string, files: Files, profile: ProfileKey = 'base'): Promise<string> {
  const sources = compilerSources(files);
  const paths = Object.keys(sources).sort();
  return recipeDigest([IMAGE_RECIPE, scope, profile, ...paths.flatMap(path => [path, sources[path]])]);
}

interface ToolchainParts {
  worker: LlvmWorker;
  wasmOpt: { factory: WasmOptFactory; module: WebAssembly.Module };
  linkPlan: LinkPlan;
}

/** The Tier 2 tools (offline LLVM+LLD reactor, Binaryen, mounted SDK archives), kept warm across builds and Stop. */
export class Toolchain {
  private readonly parts: ToolchainParts;
  private readonly assets: AssetSource;
  private vfsSources: Promise<{ vfs: string; worker: string }> | null = null;
  private sqlSources: Promise<{ sql: string; sqlite: Uint8Array }> | null = null;
  private processSource: Promise<string> | null = null;
  private threadsSource: Promise<string> | null = null;
  private readonly providerArchives = new Map<ProviderId, Promise<VerifiedProviderArchive>>();
  /** Private verified archive records keyed strictly by opaque handles issued by this `Toolchain`. */
  private readonly verifiedArchiveRecords = new WeakMap<
    VerifiedProviderArchive,
    { id: ProviderId; name: string; sha256: string; bytes: Uint8Array }
  >();
  readonly factory: string;
  readonly loader: string;
  /** Memoized SHA-256 of the mounted SDK `titan.a` archive. */
  readonly sdkArchiveSha256: string;
  readonly linkPlan: LinkPlan;

  private constructor(
    parts: ToolchainParts,
    assets: AssetSource,
    factory: string,
    loader: string,
    sdkArchiveSha256: string,
  ) {
    this.parts = parts;
    this.assets = assets;
    this.factory = factory;
    this.loader = loader;
    this.sdkArchiveSha256 = sdkArchiveSha256;
    this.linkPlan = parts.linkPlan;
  }

  get manifest(): PlaygroundManifest | undefined {
    return this.assets.manifest;
  }

  static async open(assets: AssetSource): Promise<Toolchain> {
    const decoder = new TextDecoder();
    const [
      llvmMod,
      llvmWasm,
      llvmModule,
      wasmOptExports,
      wasmOptModule,
      factoryBytes,
      loaderBytes,
      linkPlanBytes,
      targetPackBytes,
      titanArchive,
      runtimeBytes,
    ] = await Promise.all([
      assets.importModule('llvm_worker.mjs'),
      assets.bytes('llvm-worker.wasm'),
      assets.wasmModule('llvm-worker.wasm'),
      assets.importModule('wasm-opt.mjs'),
      assets.wasmModule('wasm-opt.wasm'),
      assets.bytes('titan-wasm-factory.mjs'),
      assets.bytes('titan-browser.mjs'),
      assets.bytes('link-plan.json'),
      assets.bytes('target.tpk'),
      assets.bytes('titan.a'),
      Promise.all(RUNTIME_INPUTS.map(async name => [name, await assets.bytes(name)] as const)),
    ]);
    const openWorker = llvmMod.openLlvmWorker;
    const parsePack = llvmMod.parseBrowserTargetPack;
    if (typeof openWorker !== 'function' || typeof parsePack !== 'function') {
      throw new ToolchainError('llvm_worker.mjs does not export openLlvmWorker and parseBrowserTargetPack');
    }
    const createWasmOpt = wasmOptExports.default;
    if (typeof createWasmOpt !== 'function') throw new ToolchainError('wasm-opt.mjs exports no module factory');
    let parsedPlan: unknown;
    try {
      parsedPlan = JSON.parse(decoder.decode(linkPlanBytes));
    } catch (error) {
      await assets.evict?.('link-plan.json', linkPlanBytes);
      throw new ToolchainError(`link-plan.json is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
    }
    const linkPlan = validateLinkPlan(parsedPlan);
    const parsedPack = (parsePack as (bytes: Uint8Array) => ParsedBrowserTargetPack)(targetPackBytes);
    const parsedAbiKey = bytesToHex(parsedPack.abiKey);
    if (parsedPack.profile !== 'validation' || parsedAbiKey !== linkPlan.target.abi_key) {
      await assets.evict?.('target.tpk', targetPackBytes);
      throw new ToolchainError(
        `target.tpk (${parsedPack.profile}/${parsedAbiKey}) does not match link-plan.json (${linkPlan.target.profile}/${linkPlan.target.abi_key})`,
      );
    }
    const [llvmSha, sdkArchiveSha256] = await Promise.all([
      hashPayload(llvmWasm),
      hashPayload(titanArchive),
    ]);
    if (llvmSha !== linkPlan.llvm_worker.sha256) {
      await assets.evict?.('llvm-worker.wasm', llvmWasm);
      throw new ToolchainError(`llvm-worker.wasm digest mismatch (${llvmSha} != ${linkPlan.llvm_worker.sha256})`);
    }
    if (sdkArchiveSha256 !== linkPlan.provider_archive.sha256) {
      await assets.evict?.('titan.a', titanArchive);
      throw new ToolchainError(`titan.a digest mismatch (${sdkArchiveSha256} != ${linkPlan.provider_archive.sha256})`);
    }
    if (assets.manifest?.sdkArchiveSha256 && sdkArchiveSha256 !== assets.manifest.sdkArchiveSha256) {
      await assets.evict?.('titan.a', titanArchive);
      throw new ToolchainError(`titan.a digest mismatch (${sdkArchiveSha256} != ${assets.manifest.sdkArchiveSha256})`);
    }
    const worker = await (openWorker as (opts: { module: WebAssembly.Module }) => Promise<LlvmWorker>)({
      module: llvmModule,
    });
    const mounted: Record<string, Uint8Array> = { '/sdk/titan.a': titanArchive.slice() };
    for (const [name, bytes] of runtimeBytes) mounted[`/sdk/${name}`] = bytes.slice();
    worker.mountFiles(mounted);
    return new Toolchain(
      { worker, wasmOpt: { factory: createWasmOpt as WasmOptFactory, module: wasmOptModule }, linkPlan },
      assets,
      decoder.decode(factoryBytes),
      decoder.decode(loaderBytes),
      sdkArchiveSha256,
    );
  }

  /**
   * Lazily loads, snapshots privately, authenticates, and memoizes one extra provider archive.
   * Returns an opaque frozen handle; the verified archive bytes remain private to this `Toolchain`.
   */
  loadProviderArchive(id: ProviderId): Promise<VerifiedProviderArchive> {
    let cached = this.providerArchives.get(id);
    if (!cached) {
      const desc = this.assets.manifest?.providers?.[id];
      if (!desc) return Promise.reject(new ToolchainError(`playground manifest does not declare provider '${id}'`));
      const pending = this.assets.bytes(desc.archivePath).then(async loaded => {
        const privateBytes = loaded.slice();
        const digest = await hashPayload(privateBytes);
        if (digest !== desc.archiveSha256) {
          await this.assets.evict?.(desc.archivePath, loaded);
          throw new ToolchainError(`${desc.archivePath} digest mismatch (${digest} != ${desc.archiveSha256})`);
        }
        const handle: VerifiedProviderArchive = Object.freeze({ id, name: desc.archiveName, sha256: digest });
        this.verifiedArchiveRecords.set(handle, { id, name: desc.archiveName, sha256: digest, bytes: privateBytes });
        return handle;
      });
      this.providerArchives.set(id, pending);
      pending.catch(() => {
        if (this.providerArchives.get(id) === pending) this.providerArchives.delete(id);
      });
      cached = pending;
    }
    return cached;
  }

  /** Lowers one `TLB\1` IR command stream to a relocatable WebAssembly `.o` object. */
  emitObject(unit: EmittedUnit): Uint8Array {
    const { target } = this.parts.linkPlan;
    try {
      const object = this.parts.worker.emitObject({
        triple: target.triple,
        cpu: target.cpu,
        features: target.features,
        dataLayout: target.data_layout,
        optimized: false,
        commands: unit.payload,
      });
      if (object.length === 0) throw new ToolchainError(`LLVM emitted an empty object for ${unit.name}`);
      return object;
    } catch (error) {
      if (error instanceof ToolchainError) throw error;
      throw new ToolchainError(`LLVM emit failed for ${unit.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Links the launcher and unit objects with the mounted SDK archives and any
   * toolchain-authenticated extra provider archives spliced in exact emitted
   * dependency order (`outputPath: '/out/app.wasm'`).
   */
  link(
    launcher: Uint8Array,
    units: Uint8Array[],
    emittedProviders: readonly EmittedProvider[],
    extraArchives: readonly VerifiedProviderArchive[] = [],
  ): Uint8Array {
    const { linkPlan, worker } = this.parts;
    const plan = verifyEmittedProviders(emittedProviders, this.sdkArchiveSha256, this.assets.manifest);
    const extraByName = new Map<string, { id: ProviderId; name: string; sha256: string; bytes: Uint8Array }>();
    for (const handle of extraArchives) {
      const record = this.verifiedArchiveRecords.get(handle);
      if (!record) {
        throw new ToolchainError(
          `mounted provider archive '${handle?.name ?? 'unknown'}' handle was not authenticated by this Toolchain`,
        );
      }
      extraByName.set(record.name, record);
    }
    const files: Record<string, Uint8Array> = { '/work/launcher.o': launcher };
    const unitPaths = ['/work/launcher.o'];
    for (let i = 0; i < units.length; i++) {
      const path = `/work/u_${i}.o`;
      files[path] = units[i];
      unitPaths.push(path);
    }
    const archiveArgs: string[] = [];
    for (const name of plan.orderedNames) {
      if (name === 'titan.a') {
        archiveArgs.push('/sdk/titan.a');
        continue;
      }
      const record = extraByName.get(name);
      if (!record) throw new ToolchainError(`missing mounted provider archive '${name}' before wasm-ld`);
      const expected = plan.expectedByName.get(name);
      if (record.sha256 !== expected) {
        throw new ToolchainError(`mounted ${name} authenticated digest ${record.sha256} does not match emitted ${expected}`);
      }
      const workPath = `/work/${name}`;
      files[workPath] = record.bytes;
      archiveArgs.push(workPath);
    }
    const args = [
      'wasm-ld',
      ...linkPlan.link_flags,
      '/sdk/crt1-reactor.o',
      ...unitPaths,
      ...archiveArgs,
      ...linkPlan.runtime_inputs.slice(1).map(name => `/sdk/${name}`),
      '-o',
      '/out/app.wasm',
    ];
    try {
      return worker.link({ files, args, outputPath: '/out/app.wasm' });
    } catch (error) {
      throw new ToolchainError(`wasm-ld failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Lazily fetches only the runtime sources the compiler's capability classifier requested. */
  async runtimeSources(capabilities: ImageCapabilities): Promise<{
    vfs?: string; sql?: string; worker?: string; sqlite?: Uint8Array; process?: string; threads?: string;
  }> {
    const decoder = new TextDecoder();
    const text = async (path: string) => decoder.decode(await this.assets.bytes(path));
    const tasks: Promise<void>[] = [];
    const out: { vfs?: string; sql?: string; worker?: string; sqlite?: Uint8Array; process?: string; threads?: string } = {};
    if (capabilities.storage !== null) {
      if (!this.vfsSources) {
        const pending = Promise.all([
          text('titan-browser-vfs.mjs'),
          text('titan-storage-worker.mjs'),
        ]).then(([vfs, worker]) => ({ vfs, worker }));
        this.vfsSources = pending;
        pending.catch(() => { if (this.vfsSources === pending) this.vfsSources = null; });
      }
      tasks.push(this.vfsSources.then(sources => { Object.assign(out, sources); }));
      if (capabilities.storage === 'sql') {
        if (!this.sqlSources) {
          const pending = Promise.all([
            text('titan-browser-sql.mjs'),
            this.assets.bytes('titan-sqlite3-service.wasm'),
          ]).then(([sql, sqlite]) => ({ sql, sqlite }));
          this.sqlSources = pending;
          pending.catch(() => { if (this.sqlSources === pending) this.sqlSources = null; });
        }
        tasks.push(this.sqlSources.then(sources => { Object.assign(out, sources); }));
      } else {
        // `titanc.mjs` expects all four storage fields when passing the 'storage'
        // tag, while `playground.titan` ignores sql/sqlite for 'vfs'-only images.
        out.sql = '';
        out.sqlite = new Uint8Array(0);
      }
    }
    if (capabilities.process) {
      if (!this.processSource) {
        const pending = text('titan-browser-process.mjs');
        this.processSource = pending;
        pending.catch(() => { if (this.processSource === pending) this.processSource = null; });
      }
      tasks.push(this.processSource.then(source => { out.process = source; }));
    }
    if (capabilities.threads) {
      if (!this.threadsSource) {
        const pending = text('titan-browser-thread.mjs');
        this.threadsSource = pending;
        pending.catch(() => { if (this.threadsSource === pending) this.threadsSource = null; });
      }
      tasks.push(this.threadsSource.then(source => { out.threads = source; }));
    }
    if (tasks.length > 0) await Promise.all(tasks);
    return out;
  }

  /** Binaryen `wasm-opt` with `-ism/-osm/-osu` source-map rewrite in private MEMFS. */
  async optimize(stripped: Uint8Array, inMap: Uint8Array): Promise<{ wasm: Uint8Array; map: Uint8Array }> {
    const output: string[] = [];
    const { factory, module } = this.parts.wasmOpt;
    let instance: EmscriptenModule;
    try {
      instance = await factory({
        noInitialRun: true,
        print: (line: string) => output.push(line),
        printErr: (line: string) => output.push(line),
        // Synchronous on purpose: Emscripten calls this hook inside a Promise
        // executor, so a failed instantiation rejects the factory's promise.
        instantiateWasm(imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance) => void) {
          done(new WebAssembly.Instance(module, imports));
          return {};
        },
      });
    } catch (error) {
      throw new ToolchainError(`wasm-opt failed to start: ${error instanceof Error ? error.message : String(error)}`);
    }
    instance.FS.writeFile('/in.wasm', stripped);
    instance.FS.writeFile('/in.map', inMap);
    let status: number;
    try {
      status = instance.callMain([
        ...this.parts.linkPlan.optimizer_flags,
        '/in.wasm',
        '-ism', '/in.map',
        '-osm', '/out.map',
        '-osu', 'app.wasm.map',
        '-o', '/out.wasm',
      ]);
    } catch (error) {
      // Emscripten reports exit(N) from main as a thrown ExitStatus.
      if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') {
        status = error.status;
      } else {
        status = -1;
        output.push(String(error));
      }
    }
    if (status !== 0) throw new ToolchainError(`wasm-opt failed (status ${status}):\n${output.join('\n')}`);
    return { wasm: instance.FS.readFile('/out.wasm'), map: instance.FS.readFile('/out.map') };
  }

  dispose(): void {
    this.parts.worker.dispose();
  }
}

/** Keeps recent unit objects keyed by `TLB\1` payload digest, target ABI key, and recipe. */
class ObjectCache {
  private readonly objects = new Map<string, Uint8Array>();
  private readonly capacity = 96;

  get(key: string): Uint8Array | undefined {
    const object = this.objects.get(key);
    if (object) {
      this.objects.delete(key);
      this.objects.set(key, object);
    }
    return object;
  }

  set(key: string, object: Uint8Array): void {
    this.objects.delete(key);
    this.objects.set(key, object);
    while (this.objects.size > this.capacity) this.objects.delete(this.objects.keys().next().value as string);
  }

  clear(): void {
    this.objects.clear();
  }
}

export type StageListener = (stage: Stage, state: 'start' | 'end', ms?: number) => void;

export type CompilerResolver = Compiler | ((profile: ProfileKey) => Promise<Compiler>);

export interface BuildOptions {
  /** Returns true when a newer sync or clearCache has superseded this build. */
  isCancelled?: () => boolean;
  /** Optional custom error factory when cancelled (defaults to `ToolchainError('build cancelled')`). */
  onCancelled?: () => Error;
}

/** Turns a project snapshot into a deployable image, reusing unchanged objects and persisted builds. */
export class Builder {
  private readonly objects = new ObjectCache();
  private readonly resolver: CompilerResolver;
  private readonly store: BuildStore | null;
  private readonly manifest: PlaygroundManifest | null;
  /** The last successful build; an unchanged identity (e.g. a bindings-only edit) returns it as is. */
  private last: { identity: string; units: string[]; build: Build } | null = null;
  readonly version: string;

  constructor(
    compiler: CompilerResolver,
    scope: string,
    store: BuildStore | null = null,
    manifest: PlaygroundManifest | null = null,
  ) {
    this.resolver = compiler;
    this.version = scope;
    this.store = store;
    this.manifest = manifest;
  }

  private async compilerFor(profile: ProfileKey): Promise<Compiler> {
    return typeof this.resolver === 'function' ? await this.resolver(profile) : this.resolver;
  }

  async emit(files: Files): Promise<Emit> {
    const conflicts = detectProviderConflicts(files, 'reached');
    if (conflicts.length > 0) {
      return { launcher: { name: '', payload: new Uint8Array(0) }, units: [], providers: [], diagnostics: conflicts };
    }
    const sources = compilerSources(files);
    const profile = buildProfile(files);
    const compiler = await this.compilerFor(profile);
    return compiler.emit(sources, await imageIdentity(this.version, sources, profile));
  }

  clearObjects(): void {
    this.objects.clear();
    this.last = null;
  }

  /** Returns a previously built image matching `files` (in-memory or persisted) without opening extra compilers or Toolchain. */
  async cachedBuild(files: Files, options: BuildOptions = {}): Promise<Build | null> {
    const checkCancelled = () => {
      if (options.isCancelled?.()) throw options.onCancelled ? options.onCancelled() : new ToolchainError('build cancelled');
    };
    checkCancelled();
    if (detectProviderConflicts(files, 'reached').length > 0) return null;
    const sources = compilerSources(files);
    const profile = buildProfile(files);
    const requiresDts = hasDtsFiles(sources);
    const identity = await imageIdentity(this.version, sources, profile);
    checkCancelled();
    if (this.last?.identity === identity) {
      if (isValidGeneratedBindings(this.last.build.generatedBindings, requiresDts) &&
          isValidBuildProviders(this.last.build.providers)) {
        return { ...this.last.build, reused: this.last.units, ms: { check: 0, compile: 0, link: 0 } };
      }
      this.last = null;
    }
    const persisted = await this.store?.getBuild(identity);
    checkCancelled();
    if (!persisted) return null;
    if (!isValidGeneratedBindings(persisted.build.generatedBindings, requiresDts) ||
        !isValidBuildProviders(persisted.build.providers)) return null;
    this.last = { identity, units: persisted.units, build: persisted.build };
    return { ...persisted.build, reused: persisted.units, ms: { check: 0, compile: 0, link: 0 } };
  }

  async build(
    files: Files,
    toolchain: Toolchain,
    onStage: StageListener = () => {},
    options: BuildOptions = {},
  ): Promise<Build> {
    const checkCancelled = () => {
      if (options.isCancelled?.()) throw options.onCancelled ? options.onCancelled() : new ToolchainError('build cancelled');
    };
    const timed = async <T>(stage: Stage, work: () => Promise<T>): Promise<[T, number]> => {
      onStage(stage, 'start');
      const started = performance.now();
      const value = await work();
      const ms = performance.now() - started;
      onStage(stage, 'end', ms);
      return [value, ms];
    };
    const conflicts = detectProviderConflicts(files, 'reached');
    if (conflicts.length > 0) throw new DiagnosticsError(conflicts);
    const cached = await this.cachedBuild(files, options);
    if (cached) return cached;
    checkCancelled();
    const sources = compilerSources(files);
    const profile = buildProfile(files);
    const identity = await imageIdentity(this.version, sources, profile);
    const compiler = await this.compilerFor(profile);
    checkCancelled();
    const [[emit, generatedBindings, linkPlan], check] = await timed('check', async () => {
      let generated: GeneratedBindings | null = null;
      if (hasDtsFiles(sources)) {
        const dts = await compiler.generate_dts(sources);
        if (dts.diagnostics.some(d => d.severity === 'error')) throw new DiagnosticsError(dts.diagnostics);
        const unsupported = unsupportedDtsImports(dts.imports);
        if (unsupported.length > 0) {
          throw new ToolchainError(
            `unsupported bare ES module import(s) in .d.ts: ${unsupported.join(', ')} (playground bundles only "three")`,
          );
        }
        if (typeof dts.combined_bindings !== 'string' || dts.combined_bindings.length === 0) {
          throw new ToolchainError('compiler produced no combined_bindings module for project .d.ts files');
        }
        generated = {
          combined: dts.combined_bindings,
          imports: dts.imports,
        };
      }
      const emitted = await compiler.emit(sources, identity);
      if (emitted.diagnostics.some(d => d.severity === 'error')) throw new DiagnosticsError(emitted.diagnostics);
      // Fail closed on emitted provider/SDK digests BEFORE compiling or fetching archives.
      const plan = verifyEmittedProviders(emitted.providers, toolchain.sdkArchiveSha256, this.manifest ?? toolchain.manifest);
      return [emitted, generated, plan] as const;
    });
    checkCancelled();
    const reused: string[] = [];
    const unitNames = emit.units.map(u => u.name);
    const [[launcherObj, unitObjs, extraArchives], compile] = await timed('compile', async () => {
      const archiveTask = linkPlan.extraIds.length > 0
        ? Promise.all(linkPlan.extraIds.map(id => toolchain.loadProviderArchive(id)))
        : Promise.resolve<VerifiedProviderArchive[]>([]);
      archiveTask.catch(() => {}); // reported by the await below
      const allUnits: Array<{ key: string; unit: EmittedUnit }> = [
        { key: `__launcher__:${emit.launcher.name}`, unit: emit.launcher },
        ...emit.units.map(unit => ({ key: unit.name, unit })),
      ];
      const abiKey = toolchain.linkPlan.target.abi_key;
      const cacheKeys = await Promise.all(allUnits.map(async ({ key, unit }) =>
        recipeDigest([OBJECT_RECIPE, this.version, abiKey, key, await hashPayload(unit.payload)])));
      const resolved = new Map<string, Uint8Array>();
      const missing: Array<{ key: string; cacheKey: string; unit: EmittedUnit }> = [];
      await Promise.all(allUnits.map(async ({ key, unit }, index) => {
        const cacheKey = cacheKeys[index];
        let object = this.objects.get(cacheKey);
        if (!object) {
          object = await this.store?.getObject(cacheKey);
          if (object && !options.isCancelled?.()) this.objects.set(cacheKey, object);
        }
        if (object) resolved.set(key, object);
        else missing.push({ key, cacheKey, unit });
      }));
      checkCancelled();
      for (const name of unitNames) if (resolved.has(name)) reused.push(name);
      for (const { key, cacheKey, unit } of missing) {
        checkCancelled();
        const object = toolchain.emitObject(unit);
        resolved.set(key, object);
        this.objects.set(cacheKey, object);
        await this.store?.putObject(cacheKey, object);
      }
      const archives = await archiveTask;
      checkCancelled();
      return [
        resolved.get(allUnits[0].key) as Uint8Array,
        unitNames.map(name => resolved.get(name) as Uint8Array),
        archives,
      ] as const;
    });
    checkCancelled();
    const [image, link] = await timed('link', async () => {
      const linked = toolchain.link(launcherObj, unitObjs, emit.providers, extraArchives);
      checkCancelled();
      const prep = await compiler.prepare_trace(linked);
      const [optimized, runtimes] = await Promise.all([
        toolchain.optimize(prep.wasm, prep.map),
        toolchain.runtimeSources(prep.capabilities),
      ]);
      checkCancelled();
      return compiler.build_trace({
        linked: optimized.wasm,
        map: optimized.map,
        identity,
        factory: toolchain.factory,
        loader: toolchain.loader,
        ...runtimes,
      });
    });
    checkCancelled();
    const cuiHud = linkPlan.extraIds.includes('cui') && detectReachedCuiHud(files, unitNames);
    const gpuWebgl = linkPlan.extraIds.includes('gpu') && detectReachedGpuWebgl(files, unitNames);
    const build: Build = {
      image,
      sections: wasmSections(image.wasm),
      reused,
      ms: { check, compile, link },
      ...(generatedBindings !== null ? { generatedBindings } : {}),
      ...(linkPlan.extraIds.length > 0 ? { providers: linkPlan.extraIds } : {}),
      ...(cuiHud ? { cuiHud: true } : {}),
      ...(gpuWebgl ? { gpuWebgl: true } : {}),
    };
    await this.store?.putBuild(identity, { units: unitNames, build });
    checkCancelled();
    this.last = { identity, units: unitNames, build };
    return build;
  }
}
