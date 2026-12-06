// The playground build pipeline, shared verbatim by the compiler Worker and
// `scripts/verify-examples.mjs`: titanc.wasm emits C, YoWASP compiles each
// unit with the driver's packed `-cc1` expansion and links with the packed
// `wasm-ld` command, `prepare_trace` extracts the compact DWARF line table
// into a v3 source map and classifies authoritative link-gated capabilities,
// slim Binaryen 133 `wasm-opt` instruments stack checks while rewriting the
// source map (`-ism/-osm/-osu`) in parallel with lazy capability-driven
// companion loading, and `build_trace` writes the trace table and embeds the
// loader. No DOM, no network: assets arrive through `AssetSource`.

import type {
  Build, Completion, Cursor, Diagnostic, Emit, Files, GeneratedBindings, GeneratedDts, Hover, Image,
  ImageCapabilities, Stage,
} from '../types.ts';
import type { BuildStore } from './build-cache.ts';
import { hasDtsFiles, isCompilerSourcePath, isValidGeneratedBindings, unsupportedDtsImports } from './paths.ts';
import { tarTree, type Tree } from './tar.ts';
import { wasmSections } from './wasm-sections.ts';

/** Playground manifest assets, however the host stores and loads them. */
export interface AssetSource {
  readonly version: string;
  bytes(path: string): Promise<Uint8Array>;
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

/** The titanc.mjs adapter (CONTRACTS.md §4). */
export interface Compiler {
  check(files: Files): Diagnostic[];
  hover(files: Files, at: Cursor): Hover | null;
  complete(files: Files, at: Cursor): Completion | null;
  emit_c(files: Files, identity: string): Emit;
  generate_dts(files: Files): GeneratedDts;
  prepare_trace(linked: Uint8Array): PreparedTrace;
  build_trace(input: BuildTraceInput): Image;
  dispose(): void;
}

type OpenCompiler = (input: {
  wasm: Uint8Array; catalog: Uint8Array; analysisTarget: Uint8Array; absentModules: Uint8Array;
}) => Promise<Compiler>;

/** Every asset `openCompiler` loads; `stdlib-sources.json` loads lazily for navigation. */
export const TIER1_PATHS: readonly string[] = ['titanc.mjs', 'titanc.wasm', 'stdlib_catalog.bin', 'analysis-target',
  'absent-modules'];

/** A failure of the C toolchain itself, never a Titan language error. */
export class ToolchainError extends Error {
  override name = 'ToolchainError';
}

/** Titan diagnostics that stopped C emission. */
export class DiagnosticsError extends Error {
  override name = 'DiagnosticsError';
  readonly diagnostics: Diagnostic[];

  constructor(diagnostics: Diagnostic[]) {
    super(diagnostics.find(d => d.severity === 'error')?.message ?? 'the project has errors');
    this.diagnostics = diagnostics;
  }
}

export async function openCompiler(assets: AssetSource): Promise<Compiler> {
  const [adapter, wasm, catalog, analysisTarget, absentModules] = await Promise.all([
    assets.importModule('titanc.mjs'),
    ...TIER1_PATHS.slice(1).map(path => assets.bytes(path)),
  ]) as [Record<string, unknown>, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  // titanc.mjs is the matched adapter of titanc.wasm; its signature is the contract.
  const open: unknown = adapter.openCompiler;
  if (typeof open !== 'function') throw new ToolchainError('titanc.mjs does not export openCompiler');
  return (open as OpenCompiler)({ wasm, catalog, analysisTarget, absentModules });
}

/**
 * Project inventory passed to `titanc.wasm`: full source text for `.titan` and
 * `.d.ts` files, and an empty-string sentinel for every other project filename
 * so `.d.ts` output collision preflight sees user-owned paths (e.g. `dom.bindings.mjs`)
 * without letting content-only `bindings.js` edits invalidate C compilation.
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
const IMAGE_RECIPE = 'titan-playground-image/4';
const OBJECT_RECIPE = 'titan-playground-object/1';

/**
 * The image identity: the asset version (SDK, tools, packed flags), this
 * pipeline's recipe version, every `.titan` / `.d.ts` path with its exact text,
 * and every non-compiler filename (as an empty sentinel) for `.d.ts` collision
 * preflight without invalidating on `bindings.js` content-only edits.
 */
export function imageIdentity(version: string, files: Files): Promise<string> {
  const sources = compilerSources(files);
  const paths = Object.keys(sources).sort();
  return recipeDigest([IMAGE_RECIPE, version, ...paths.flatMap(path => [path, sources[path]])]);
}

export interface Recipe {
  cc1: string[];
  wasmLd: string[];
  wasmOpt: string[];
  headers: { mount: string; roots: string[] };
  archives: { mount: string; names: string[] };
  placeholders: {
    unitSource: string; unitDirectory: string; unitObject: string; unitMainFile: string;
    linkOutput: string; linkEntry: string; linkUnits: string;
  };
}

export interface Llvm {
  provideResources(resources: { modules(): Promise<Record<string, WebAssembly.Module>>; archive(): Promise<ArrayBuffer> }): void;
  runLLVM(args: string[], files: Tree | Record<string, unknown>, options: {
    stdout?: (bytes: Uint8Array | null) => void; stderr?: (bytes: Uint8Array | null) => void;
    decodeASCII?: boolean; fetchProgress?: () => void;
  }): Promise<Record<string, unknown>>;
}

/** Pre-loaded YoWASP assets structured-cloned into parallel compilation sub-workers. */
export interface CompileWorkerBundle {
  readonly recipe: Recipe;
  readonly llvmModules: Record<string, WebAssembly.Module>;
  readonly llvmMjs: Uint8Array;
  readonly resourceArchive: Uint8Array;
  readonly headersTar: Uint8Array;
}

/** Optional parallel batch compiler (browser sub-workers); returns objects keyed by unit path. */
export type CompileBatch = (
  bundle: CompileWorkerBundle,
  files: Files,
  keys: readonly string[],
) => Promise<Map<string, Uint8Array>>;

export interface ToolchainOptions {
  compileBatch?: CompileBatch;
}

interface EmscriptenModule {
  FS: { writeFile(path: string, data: Uint8Array): void; readFile(path: string): Uint8Array; unlink(path: string): void };
  callMain(args: string[]): number;
}

type WasmOptFactory = (options: Record<string, unknown>) => Promise<EmscriptenModule>;

const LLVM_CORE_MODULES = ['llvm.core.wasm', 'llvm.core2.wasm', 'llvm.core3.wasm', 'llvm.core4.wasm'];
const SDK_ARCHIVES = ['titan.a', 'libtitan-lpeglabel.a', 'libtitan.a', 'liblua.a'];

/** Every asset `Toolchain.open` loads; licenses, link-plan.json and the Three graph load lazily or never. */
export const TIER2_PATHS: readonly string[] = ['llvm.mjs', ...LLVM_CORE_MODULES, 'llvm-resources-c99.tar',
  'llvm-recipe.json', 'wasm-opt.mjs', 'wasm-opt.wasm', 'headers.tar', 'titan-wasm-factory.mjs', 'titan-browser.mjs',
  ...SDK_ARCHIVES];

function dirname(key: string): string {
  const slash = key.lastIndexOf('/');
  return slash === -1 ? '' : key.slice(0, slash);
}

function join(directory: string, name: string): string | null {
  const parts = directory ? directory.split('/') : [];
  for (const part of name.split('/')) {
    if (part === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else if (part !== '.' && part !== '') {
      parts.push(part);
    }
  }
  return parts.join('/');
}

/** Generated files as the nested tree runLLVM mounts. */
export function filesTree(files: Files): Tree {
  const root: Record<string, unknown> = Object.create(null);
  for (const [key, text] of Object.entries(files)) {
    const parts = key.split('/');
    let dir = root;
    for (const part of parts.slice(0, -1)) dir = (dir[part] ??= Object.create(null)) as Record<string, unknown>;
    dir[parts[parts.length - 1]] = utf8.encode(text);
  }
  return root as Tree;
}

/**
 * The generated headers a unit can reach through quoted or angle includes,
 * resolved like the compiler: the including file's directory, then the
 * unit's own directory (its include root). SDK headers are fixed by the
 * asset version and are not part of the closure.
 */
export function headerClosure(files: Files, unit: string): string[] {
  const seen = new Set<string>();
  const pending = [unit];
  const include = /^[ \t]*#[ \t]*include[ \t]*([<"])([^>"\n]+)[>"]/gm;
  while (pending.length > 0) {
    const key = pending.pop() as string;
    for (const match of files[key].matchAll(include)) {
      const directories = match[1] === '"' ? [dirname(key), dirname(unit)] : [dirname(unit)];
      for (const directory of directories) {
        const target = join(directory, match[2]);
        if (target !== null && target in files) {
          if (!seen.has(target)) {
            seen.add(target);
            pending.push(target);
          }
          break;
        }
      }
    }
  }
  seen.delete(unit);
  return [...seen].sort();
}

/** Mounts `tree` at slash-separated `root` for `runLLVM`. */
export function mountTree(root: string, tree: Tree): Record<string, unknown> {
  const parts = root.split('/').filter(Boolean);
  let node: Record<string, unknown> = tree;
  for (const part of parts.reverse()) node = { [part]: node };
  return node;
}

/** Substitutes the per-unit placeholders in `recipe.cc1` for generated unit `key`. */
export function compileUnitArgv(recipe: Recipe, key: string): string[] {
  const p = recipe.placeholders;
  const directory = dirname(key);
  return recipe.cc1.map(arg =>
    arg === p.unitSource ? `/work/${key}` :
    arg === p.unitDirectory ? (directory ? `/work/${directory}` : '/work') :
    arg === p.unitObject ? '/unit.o' :
    arg === p.unitMainFile ? key.slice(directory ? directory.length + 1 : 0) : arg);
}

/** Runs a YoWASP LLVM tool (`clang` or `wasm-ld`), throwing `ToolchainError` with captured output on failure. */
export async function runLlvmTool(
  llvm: Llvm,
  tool: string,
  args: string[],
  files: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const decoder = new TextDecoder();
  let out = '';
  const sink = (bytes: Uint8Array | null) => { if (bytes) out += decoder.decode(bytes, { stream: true }); };
  try {
    return await llvm.runLLVM(args, files, { stdout: sink, stderr: sink, decodeASCII: false });
  } catch (error) {
    const output = (out + decoder.decode()).trim();
    throw new ToolchainError(`${tool} failed${output ? `:\n${output}` : ` (${String(error)})`}`);
  }
}

const MIN_PARALLEL_UNIT_BYTES = 32 * 1024;

interface ToolchainParts {
  llvm: Llvm;
  wasmOpt: { factory: WasmOptFactory; module: WebAssembly.Module };
  recipe: Recipe;
  headers: Tree;
  archives: Tree;
  workerBundle: CompileWorkerBundle | null;
  compileBatch: CompileBatch | null;
}

/** The Tier 2 tools, loaded once and kept warm across builds and Stop. */
export class Toolchain {
  private readonly parts: ToolchainParts;
  private readonly assets: AssetSource;
  private vfsSources: Promise<{ vfs: string; worker: string }> | null = null;
  private sqlSources: Promise<{ sql: string; sqlite: Uint8Array }> | null = null;
  private processSource: Promise<string> | null = null;
  private threadsSource: Promise<string> | null = null;
  /** Text of the SDK's `titan-wasm-factory.mjs` and `titan-browser.mjs`, for embedding. */
  readonly factory: string;
  readonly loader: string;

  private constructor(parts: ToolchainParts, assets: AssetSource, factory: string, loader: string) {
    this.parts = parts;
    this.assets = assets;
    this.factory = factory;
    this.loader = loader;
  }
  static async open(assets: AssetSource, options: ToolchainOptions = {}): Promise<Toolchain> {
    const text = async (path: string) => new TextDecoder().decode(await assets.bytes(path));
    // A packed asset written by scripts/build-playground-assets.mjs.
    const recipe = JSON.parse(await text('llvm-recipe.json')) as Recipe;
    if (recipe.archives.names.join() !== SDK_ARCHIVES.join()) throw new ToolchainError('llvm-recipe.json names other SDK archives');
    const [llvmExports, wasmOptExports, wasmOptModule, headersTar, factory, loader, archives, llvmModules, resourceArchive, llvmMjs] = await Promise.all([
      assets.importModule('llvm.mjs'),
      assets.importModule('wasm-opt.mjs'),
      assets.wasmModule('wasm-opt.wasm'),
      assets.bytes('headers.tar'),
      text('titan-wasm-factory.mjs'),
      text('titan-browser.mjs'),
      Promise.all(recipe.archives.names.map(name => assets.bytes(name))),
      Promise.all(LLVM_CORE_MODULES.map(async name => [name, await assets.wasmModule(name)] as const))
        .then(entries => Object.fromEntries(entries) as Record<string, WebAssembly.Module>),
      assets.bytes('llvm-resources-c99.tar'),
      options.compileBatch ? assets.bytes('llvm.mjs') : Promise.resolve(null),
    ]);
    const { runLLVM, provideResources } = llvmExports;
    const createWasmOpt = wasmOptExports.default;
    if (typeof runLLVM !== 'function' || typeof provideResources !== 'function') {
      throw new ToolchainError('llvm.mjs is not the packed YoWASP bundle');
    }
    if (typeof createWasmOpt !== 'function') throw new ToolchainError('wasm-opt.mjs exports no module factory');
    // The entry points of the two packed modules, checked above.
    const llvm = { runLLVM, provideResources } as Llvm;
    const archiveTree: Tree = Object.create(null);
    recipe.archives.names.forEach((name, index) => { archiveTree[name] = archives[index]; });
    llvm.provideResources({
      modules: async () => llvmModules,
      // The tar reader may keep views into this buffer; hand it a private copy.
      archive: async () => resourceArchive.slice().buffer,
    });
    // An argument-less run only stages the toolchain resources.
    await llvm.runLLVM(null as unknown as string[], {}, { fetchProgress: () => {} });
    const workerBundle: CompileWorkerBundle | null = options.compileBatch && llvmMjs
      ? { recipe, llvmModules, llvmMjs, resourceArchive, headersTar }
      : null;
    return new Toolchain({
      llvm,
      wasmOpt: { factory: createWasmOpt as WasmOptFactory, module: wasmOptModule },
      recipe,
      headers: tarTree(headersTar),
      archives: archiveTree,
      workerBundle,
      compileBatch: options.compileBatch ?? null,
    }, assets, factory, loader);
  }

  /** Compiles generated unit `key` of `files` to a relocatable object. */
  async compile(files: Files, key: string): Promise<Uint8Array> {
    const { llvm, recipe, headers } = this.parts;
    const argv = compileUnitArgv(recipe, key);
    const tree = { work: filesTree(files), ...mountTree(recipe.headers.mount, headers) };
    const result = await runLlvmTool(llvm, 'clang', argv, tree);
    const object = result['unit.o'];
    if (!(object instanceof Uint8Array)) throw new ToolchainError(`clang produced no object for ${key}`);
    return object;
  }

  /** Compiles `keys` of `files`, fanning out to `compileBatch` when 2+ substantial units are uncached. */
  async compileMany(files: Files, keys: readonly string[]): Promise<Map<string, Uint8Array>> {
    if (keys.length === 0) return new Map();
    if (keys.length === 1) return new Map([[keys[0], await this.compile(files, keys[0])]]);
    const sorted = [...keys].sort((a, b) => (files[b]?.length ?? 0) - (files[a]?.length ?? 0));
    const bigCount = sorted.filter(key => (files[key]?.length ?? 0) >= MIN_PARALLEL_UNIT_BYTES).length;
    if (this.parts.compileBatch && this.parts.workerBundle && bigCount >= 2) {
      try {
        return await this.parts.compileBatch(this.parts.workerBundle, files, sorted);
      } catch (error) {
        if (error instanceof ToolchainError) throw error;
      }
    }
    const out = new Map<string, Uint8Array>();
    for (const key of sorted) out.set(key, await this.compile(files, key));
    return out;
  }
  /** Links the entry and unit objects with the SDK archives. */
  async link(entry: Uint8Array, units: Uint8Array[]): Promise<Uint8Array> {
    const { recipe, archives } = this.parts;
    const p = recipe.placeholders;
    const objects: Tree = Object.create(null);
    units.forEach((object, index) => { objects[`${index}.o`] = object; });
    const argv = recipe.wasmLd.flatMap(arg =>
      arg === p.linkOutput ? ['/image.wasm'] :
      arg === p.linkEntry ? ['/entry.o'] :
      arg === p.linkUnits ? units.map((_, index) => `/objects/${index}.o`) : [arg]);
    const tree = { 'entry.o': entry, objects, ...mountTree(recipe.archives.mount, archives) };
    const result = await runLlvmTool(this.parts.llvm, 'wasm-ld', argv, tree);
    const image = result['image.wasm'];
    if (!(image instanceof Uint8Array)) throw new ToolchainError('wasm-ld produced no image');
    return image;
  }

  /** Lazily fetches only the runtime sources the compiler's capability classifier requested. */
  async runtimeSources(capabilities: ImageCapabilities): Promise<{
    vfs?: string; sql?: string; worker?: string; sqlite?: Uint8Array; process?: string; threads?: string;
  }> {
    const text = async (path: string) => new TextDecoder().decode(await this.assets.bytes(path));
    const tasks: Promise<void>[] = [];
    const out: { vfs?: string; sql?: string; worker?: string; sqlite?: Uint8Array; process?: string; threads?: string } = {};
    if (capabilities.storage !== null) {
      this.vfsSources ??= Promise.all([
        text('titan-browser-vfs.mjs'),
        text('titan-storage-worker.mjs'),
      ]).then(([vfs, worker]) => ({ vfs, worker }));
      this.vfsSources.catch(() => { this.vfsSources = null; });
      tasks.push(this.vfsSources.then(sources => { Object.assign(out, sources); }));
      if (capabilities.storage === 'sql') {
        this.sqlSources ??= Promise.all([
          text('titan-browser-sql.mjs'),
          this.assets.bytes('titan-sqlite3-service.wasm'),
        ]).then(([sql, sqlite]) => ({ sql, sqlite }));
        this.sqlSources.catch(() => { this.sqlSources = null; });
        tasks.push(this.sqlSources.then(sources => { Object.assign(out, sources); }));
      } else {
        // `titanc.mjs` expects all four storage fields when passing the 'storage'
        // tag, while `playground.lua` ignores sql/sqlite for 'vfs'-only images.
        out.sql = '';
        out.sqlite = new Uint8Array(0);
      }
    }
    if (capabilities.process) {
      this.processSource ??= text('titan-browser-process.mjs');
      this.processSource.catch(() => { this.processSource = null; });
      tasks.push(this.processSource.then(source => { out.process = source; }));
    }
    if (capabilities.threads) {
      this.threadsSource ??= text('titan-browser-thread.mjs');
      this.threadsSource.catch(() => { this.threadsSource = null; });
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
        '/in.wasm', ...this.parts.recipe.wasmOpt,
        '-ism', '/in.map', '-osm', '/out.map', '-osu', 'app.wasm.map', '-o', '/out.wasm',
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
}

/** Keeps recent unit objects keyed by generated TU, header closure and recipe. */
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

/** Turns a project snapshot into a deployable image, reusing unchanged objects and persisted builds. */
export class Builder {
  private readonly objects = new ObjectCache();
  private readonly compiler: Compiler;
  private readonly store: BuildStore | null;
  /** The last successful build; an unchanged identity (e.g. a bindings-only edit) returns it as is. */
  private last: { identity: string; units: string[]; build: Build } | null = null;
  readonly version: string;

  constructor(compiler: Compiler, version: string, store: BuildStore | null = null) {
    this.compiler = compiler;
    this.version = version;
    this.store = store;
  }

  async emit(files: Files): Promise<Emit> {
    return this.compiler.emit_c(compilerSources(files), await imageIdentity(this.version, files));
  }

  clearObjects(): void {
    this.objects.clear();
    this.last = null;
  }

  /** Returns a previously built image matching `files` (in-memory or persisted), or `null`. */
  async cachedBuild(files: Files): Promise<Build | null> {
    const sources = compilerSources(files);
    const requiresDts = hasDtsFiles(sources);
    const identity = await imageIdentity(this.version, sources);
    if (this.last?.identity === identity) {
      if (isValidGeneratedBindings(this.last.build.generatedBindings, requiresDts)) {
        return { ...this.last.build, reused: this.last.units, ms: { check: 0, compile: 0, link: 0 } };
      }
      this.last = null;
    }
    const persisted = await this.store?.getBuild(identity);
    if (!persisted) return null;
    if (!isValidGeneratedBindings(persisted.build.generatedBindings, requiresDts)) return null;
    this.last = { identity, units: persisted.units, build: persisted.build };
    return { ...persisted.build, reused: persisted.units, ms: { check: 0, compile: 0, link: 0 } };
  }

  async build(files: Files, toolchain: Toolchain, onStage: StageListener = () => {}): Promise<Build> {
    const timed = async <T>(stage: Stage, work: () => Promise<T>): Promise<[T, number]> => {
      onStage(stage, 'start');
      const started = performance.now();
      const value = await work();
      const ms = performance.now() - started;
      onStage(stage, 'end', ms);
      return [value, ms];
    };
    const cached = await this.cachedBuild(files);
    if (cached) return cached;
    const sources = compilerSources(files);
    const identity = await imageIdentity(this.version, sources);
    const [[emit, generatedBindings], check] = await timed('check', async () => {
      let generated: GeneratedBindings | null = null;
      if (hasDtsFiles(sources)) {
        const dts = this.compiler.generate_dts(sources);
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
      const emitted = this.compiler.emit_c(sources, identity);
      if (emitted.diagnostics.some(d => d.severity === 'error')) throw new DiagnosticsError(emitted.diagnostics);
      return [emitted, generated] as const;
    });
    const reused: string[] = [];
    const [[entry, units], compile] = await timed('compile', async () => {
      const allKeys = [...emit.units, emit.entry];
      const cacheKeys = await Promise.all(allKeys.map(key => {
        const closure = headerClosure(emit.files, key);
        return recipeDigest([OBJECT_RECIPE, this.version, key, emit.files[key],
          ...closure.flatMap(header => [header, emit.files[header]])]);
      }));
      const resolved = new Map<string, Uint8Array>();
      const missing: { key: string; cacheKey: string }[] = [];
      await Promise.all(allKeys.map(async (key, index) => {
        const cacheKey = cacheKeys[index];
        let object = this.objects.get(cacheKey);
        if (!object) {
          object = await this.store?.getObject(cacheKey);
          if (object) this.objects.set(cacheKey, object);
        }
        if (object) resolved.set(key, object);
        else missing.push({ key, cacheKey });
      }));
      for (const key of emit.units) if (resolved.has(key)) reused.push(key);
      if (missing.length > 0) {
        const compiled = await toolchain.compileMany(emit.files, missing.map(item => item.key));
        for (const { key, cacheKey } of missing) {
          const object = compiled.get(key);
          if (!object) throw new ToolchainError(`clang produced no object for ${key}`);
          resolved.set(key, object);
          this.objects.set(cacheKey, object);
          await this.store?.putObject(cacheKey, object);
        }
      }
      return [resolved.get(emit.entry) as Uint8Array, emit.units.map(key => resolved.get(key) as Uint8Array)] as const;
    });
    const [image, link] = await timed('link', async () => {
      const linked = await toolchain.link(entry, units);
      const prep = this.compiler.prepare_trace(linked);
      const [optimized, runtimes] = await Promise.all([
        toolchain.optimize(prep.wasm, prep.map),
        toolchain.runtimeSources(prep.capabilities),
      ]);
      return this.compiler.build_trace({
        linked: optimized.wasm,
        map: optimized.map,
        identity,
        factory: toolchain.factory,
        loader: toolchain.loader,
        ...runtimes,
      });
    });
    const build: Build = {
      image,
      sections: wasmSections(image.wasm),
      reused,
      ms: { check, compile, link },
      ...(generatedBindings !== null ? { generatedBindings } : {}),
    };
    this.last = { identity, units: emit.units, build };
    await this.store?.putBuild(identity, { units: emit.units, build });
    return build;
  }
}
