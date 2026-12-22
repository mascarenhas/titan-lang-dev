// The engine's asset manager: every manifest file is fetched once from the
// versioned base, checked against its exact wire byte size, boundedly
// decompressed when `encoding === 'gzip'` (checking gzip framing and exact
// decoded size), and kept decoded in the `titan-playground-v3-<version>` Cache
// Storage bucket for later visits. When Cache Storage is unavailable, or fails
// later, assets last for the session and a `storage` progress event says so;
// network, size, and decompression failures still fail the request.
import type { PlaygroundAsset, PlaygroundManifest, PlaygroundProviderDescriptor, Progress } from '../types.ts';
import type { AssetSource } from './toolchain.ts';

const CACHE_PREFIX = 'titan-playground-v3-';
const LEGACY_CACHE_PREFIXES = ['titan-playground-v2-', 'titan-playground-v1-'] as const;
/** Cloudflare Workers Static Assets and R2 per-object wire limit (strictly < 25 MiB). */
export const MAX_WIRE_BYTES = 25 * 1024 * 1024;
/** Hard upper bound on any single decompressed asset (128 MiB). */
export const MAX_DECODED_BYTES = 128 * 1024 * 1024;
const VERSION_ID = /^[A-Za-z0-9._-]+$/;
const ASSET_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ALLOWED_CUI_REPO = 'mascarenhas/titan-cui';
const ALLOWED_GPU_REPO = 'mascarenhas/titan-gpu';
const ALLOWED_BINDING_KEYS: Record<'cui' | 'gpu', Record<string, true>> = {
  cui: { base: true, panel: true, webgl: true, hud: true },
  gpu: { webgl: true },
};
/** Computes the dev-safe cache bucket & IndexedDB scope for a validated manifest (Addendum A4, B6.4). */
export function manifestCacheScope(manifest: PlaygroundManifest): string {
  const parts = [manifest.version, manifest.titanRevision.slice(0, 12)];
  if (manifest.sdkArchiveSha256) parts.push(manifest.sdkArchiveSha256.slice(0, 8));
  if (manifest.sdkAbsentSha256) parts.push(manifest.sdkAbsentSha256.slice(0, 8));
  if (manifest.sdkTargetAbiKey) parts.push(manifest.sdkTargetAbiKey.slice(0, 8));
  if (manifest.sdkSqliteSha256) parts.push(manifest.sdkSqliteSha256.slice(0, 8));
  if (manifest.sdkStorageWorkerSha256) parts.push(manifest.sdkStorageWorkerSha256.slice(0, 8));
  const cui = manifest.providers?.cui;
  if (cui) {
    parts.push(cui.revision.slice(0, 12), cui.catalogSha256.slice(0, 8), cui.archiveSha256.slice(0, 8));
  }
  const gpu = manifest.providers?.gpu;
  if (gpu) {
    parts.push('gpu', gpu.revision.slice(0, 12), gpu.catalogSha256.slice(0, 8), gpu.archiveSha256.slice(0, 8));
  }
  return parts.join(':');
}
/** Physical relative path under `<version>/`: `<path>.gz` for gzip rows, `<path>` for identity rows. */
export function physicalAssetPath(row: Pick<PlaygroundAsset, 'path' | 'encoding'>): string {
  return row.encoding === 'gzip' ? `${row.path}.gz` : row.path;
}

/** Validates one manifest row's structural invariants and size caps without allocating. */
export function validateAssetRow(row: PlaygroundAsset): void {
  if (!row || typeof row !== 'object') throw new Error('playground asset row must be an object');
  const { path, tier, bytes, mime, encoding, wireBytes } = row;
  if (typeof path !== 'string' || !ASSET_PATH.test(path) || path.split('/').some(seg => seg === '.' || seg === '..')) {
    throw new Error(`invalid playground asset path ${JSON.stringify(path)}`);
  }
  if (path.endsWith('.gz')) throw new Error(`${path}: logical asset path must not end in .gz`);
  if (tier !== 1 && tier !== 2) throw new Error(`${path}: tier must be 1 or 2`);
  if (encoding !== 'identity' && encoding !== 'gzip') throw new Error(`${path}: unsupported encoding ${String(encoding)}`);
  if (!Number.isSafeInteger(wireBytes) || wireBytes < 0 || wireBytes >= MAX_WIRE_BYTES) {
    throw new Error(`${path}: wireBytes ${String(wireBytes)} out of bounds (< ${MAX_WIRE_BYTES})`);
  }
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_DECODED_BYTES) {
    throw new Error(`${path}: bytes ${String(bytes)} out of bounds (<= ${MAX_DECODED_BYTES})`);
  }
  if (typeof mime !== 'string' || !mime) throw new Error(`${path}: missing mime`);
  if (encoding === 'identity' && wireBytes !== bytes) {
    throw new Error(`${path}: identity row wireBytes must equal bytes`);
  }
}

/** Validates manifest structure (schema 3, version folder ID, caps, collision-free paths) synchronously. */
export function validateManifestStructure(manifest: unknown): asserts manifest is PlaygroundManifest {
  if (!manifest || typeof manifest !== 'object') throw new Error('the playground asset manifest is invalid');
  const candidate = manifest as Record<string, unknown>;
  if (candidate.schema !== 3) throw new Error(`unsupported playground manifest schema ${String(candidate.schema)}`);
  if (candidate.profile !== 'validation') throw new Error('unsupported playground manifest profile');
  if (typeof candidate.titanRevision !== 'string' || !candidate.titanRevision) throw new Error('missing titanRevision');
  if (typeof candidate.version !== 'string' || candidate.version.length === 0 || candidate.version.length > 128 ||
      candidate.version === '.' || candidate.version === '..' || !VERSION_ID.test(candidate.version)) {
    throw new Error('invalid playground manifest version');
  }
  if (!Array.isArray(candidate.assets) || candidate.assets.length === 0) throw new Error('playground manifest has no assets');
  const physicalKeys = new Set<string>(['playground-assets.json']);
  const byPath = new Map<string, PlaygroundAsset>();
  let previous: string | null = null;
  for (const row of candidate.assets as PlaygroundAsset[]) {
    validateAssetRow(row);
    if (previous !== null && !(previous < row.path)) {
      throw new Error(`playground manifest rows are not sorted and unique at ${row.path}`);
    }
    previous = row.path;
    const physical = physicalAssetPath(row);
    if (physicalKeys.has(physical)) throw new Error(`playground manifest physical key collision at ${physical}`);
    physicalKeys.add(physical);
    byPath.set(row.path, row);
  }
  for (const digestField of ['sdkArchiveSha256', 'sdkAbsentSha256', 'sdkTargetAbiKey', 'sdkSqliteSha256', 'sdkStorageWorkerSha256'] as const) {
    const val = candidate[digestField];
    if (val !== undefined && (typeof val !== 'string' || !HEX64.test(val))) {
      throw new Error(`playground manifest ${digestField} must be a 64-hex lowercase digest`);
    }
  }
  if (candidate.sdkStorageWorkerSha256 !== undefined) {
    const relayRow = byPath.get('titan-storage-relay-worker.mjs');
    if (!relayRow || relayRow.tier !== 2 || relayRow.encoding !== 'identity') {
      throw new Error('playground manifest with sdkStorageWorkerSha256 must declare tier-2 identity titan-storage-relay-worker.mjs');
    }
  }
  if (byPath.has('providers/gpu/gpu-capture.bindings.mjs')) {
    throw new Error('playground manifest must not include providers/gpu/gpu-capture.bindings.mjs');
  }
  if (candidate.providers !== undefined) {
    if (!candidate.providers || typeof candidate.providers !== 'object' || Array.isArray(candidate.providers)) {
      throw new Error('playground manifest providers must be an object');
    }
    for (const [id, rawDesc] of Object.entries(candidate.providers as Record<string, unknown>)) {
      if (id !== 'cui' && id !== 'gpu') throw new Error(`unsupported playground provider ${JSON.stringify(id)}`);
      if (!rawDesc || typeof rawDesc !== 'object' || Array.isArray(rawDesc)) {
        throw new Error(`playground provider ${id} descriptor must be an object`);
      }
      const desc = rawDesc as Partial<PlaygroundProviderDescriptor>;
      const expectedRepo = id === 'cui' ? ALLOWED_CUI_REPO : ALLOWED_GPU_REPO;
      const expectedArchive = `${id}.a`;
      if (desc.id !== id || desc.repo !== expectedRepo || desc.archiveName !== expectedArchive) {
        throw new Error(`playground provider ${id} has invalid identity or repository`);
      }
      if (typeof desc.revision !== 'string' || !HEX40.test(desc.revision)) {
        throw new Error(`playground provider ${id} revision must be a 40-hex lowercase commit SHA`);
      }
      if (typeof desc.version !== 'string' || !desc.version || desc.version.length > 64) {
        throw new Error(`playground provider ${id} version is invalid`);
      }
      if (typeof desc.archiveSha256 !== 'string' || !HEX64.test(desc.archiveSha256) ||
          typeof desc.catalogSha256 !== 'string' || !HEX64.test(desc.catalogSha256)) {
        throw new Error(`playground provider ${id} digests must be 64-hex lowercase SHA-256`);
      }
      if (!desc.bindings || typeof desc.bindings !== 'object' || Array.isArray(desc.bindings)) {
        throw new Error(`playground provider ${id} bindings map is missing`);
      }
      const rawBindings = desc.bindings as Record<string, unknown>;
      const allowedKeys = ALLOWED_BINDING_KEYS[id];
      for (const key of Object.keys(rawBindings)) {
        if (!Object.hasOwn(allowedKeys, key)) {
          throw new Error(`playground provider ${id} declares unexpected binding key ${JSON.stringify(key)}`);
        }
      }
      const expectedRows: ReadonlyArray<readonly [unknown, 1 | 2, 'identity' | 'gzip', string]> = id === 'cui'
        ? [
          [desc.lockPath, 1, 'identity', 'providers/cui/cui.lock.json'],
          [desc.catalogPath, 1, 'gzip', 'providers/cui/cui_catalog.bin'],
          [desc.archivePath, 2, 'gzip', 'providers/cui/cui.a'],
          [rawBindings.base, 2, 'identity', 'providers/cui/cui.bindings.mjs'],
          [rawBindings.panel, 2, 'identity', 'providers/cui/cui-panel.bindings.mjs'],
          [rawBindings.webgl, 2, 'identity', 'providers/cui/cui-webgl.bindings.mjs'],
          [rawBindings.hud, 2, 'identity', 'providers/cui/cui-hud.bindings.mjs'],
          [desc.noticesPath, 2, 'identity', 'licenses/cui-NOTICES.txt'],
        ]
        : [
          [desc.lockPath, 1, 'identity', 'providers/gpu/gpu.lock.json'],
          [desc.catalogPath, 1, 'gzip', 'providers/gpu/gpu_catalog.bin'],
          [desc.archivePath, 2, 'gzip', 'providers/gpu/gpu.a'],
          [rawBindings.webgl, 2, 'identity', 'providers/gpu/gpu-webgl.bindings.mjs'],
          [desc.noticesPath, 2, 'identity', 'licenses/gpu-NOTICES.txt'],
        ];
      for (const [assetPath, tier, encoding, expectedPath] of expectedRows) {
        if (assetPath !== expectedPath) {
          throw new Error(`playground provider ${id} expected path ${expectedPath}, got ${String(assetPath)}`);
        }
        const row = byPath.get(expectedPath);
        if (!row) throw new Error(`playground provider ${id} asset ${expectedPath} is missing from manifest.assets`);
        if (row.tier !== tier || row.encoding !== encoding) {
          throw new Error(`playground provider ${id} asset ${expectedPath} must have tier ${tier} and encoding ${encoding}`);
        }
      }
      if (typeof candidate.sdkArchiveSha256 !== 'string' || !HEX64.test(candidate.sdkArchiveSha256)) {
        throw new Error(`playground manifest with providers.${id} must declare sdkArchiveSha256`);
      }
      if (typeof candidate.sdkTargetAbiKey !== 'string' || !HEX64.test(candidate.sdkTargetAbiKey)) {
        throw new Error(`playground manifest with providers.${id} must declare sdkTargetAbiKey`);
      }
    }
  }
}

/** Reads an exact-length stream into a single preallocated buffer, canceling on overflow. */
export async function readBoundedExact(
  body: ReadableStream<Uint8Array>,
  expectedBytes: number,
  label: string,
  kind: string,
  onChunk?: (loaded: number) => void,
): Promise<Uint8Array> {
  const reader = body.getReader();
  const out = new Uint8Array(expectedBytes);
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.length > expectedBytes) {
      await reader.cancel();
      throw new Error(`${label}: ${kind} payload larger than its manifest size`);
    }
    out.set(value, loaded);
    loaded += value.length;
    onChunk?.(loaded);
  }
  if (loaded !== expectedBytes) {
    throw new Error(`${label}: ${kind} payload size mismatch (${loaded}/${expectedBytes} bytes)`);
  }
  return out;
}

/** Reads a Response body enforcing a strict `< maxExclusiveBytes` limit before buffering. */
export async function readBoundedMax(response: Response, maxExclusiveBytes: number, label: string): Promise<Uint8Array> {
  const cl = response.headers.get('content-length');
  if (cl !== null && /^\d+$/.test(cl.trim()) && Number(cl.trim()) >= maxExclusiveBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${label}: response exceeds ${maxExclusiveBytes} bytes`);
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.length >= maxExclusiveBytes) {
      await reader.cancel();
      throw new Error(`${label}: response exceeds ${maxExclusiveBytes} bytes`);
    }
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Decompresses a gzip wire payload while enforcing `expectedBytes` before copying. */
async function gunzipBounded(wire: Uint8Array, expectedBytes: number, label: string): Promise<Uint8Array> {
  let offset = 0;
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (offset >= wire.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + 65536, wire.length);
      controller.enqueue(wire.subarray(offset, end) as Uint8Array<ArrayBuffer>);
      offset = end;
    },
  });
  try {
    return await readBoundedExact(source.pipeThrough(new DecompressionStream('gzip')), expectedBytes, label, 'decoded');
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`${label}:`)) throw error;
    throw new Error(`${label}: invalid gzip payload (${error instanceof Error ? error.message : String(error)})`);
  }
}

export class AssetManager implements AssetSource {
  readonly version: string;
  readonly scope: string;
  readonly manifest: PlaygroundManifest;
  private persistent: boolean | null = null;
  private readonly rows = new Map<string, PlaygroundAsset>();
  private readonly payloads = new Map<string, Promise<Uint8Array>>();
  private readonly settledPayloads = new Set<string>();
  private readonly modules = new Map<string, Promise<WebAssembly.Module>>();
  private readonly settledModules = new Set<string>();
  private readonly digests = new Map<string, Promise<string>>();
  private generation = 0;
  private readonly pathEpoch = new Map<string, number>();
  private readonly payloadOwners = new WeakMap<Uint8Array, { path: string; generation: number; pathEpoch: number }>();
  private cache: Promise<Cache | null>;
  private readonly base: string;
  private onProgress: (event: Progress) => void;
  constructor(manifest: PlaygroundManifest, base: string, onProgress: (event: Progress) => void) {
    validateManifestStructure(manifest);
    this.manifest = manifest;
    this.version = manifest.version;
    this.scope = manifestCacheScope(manifest);
    this.base = base;
    this.onProgress = onProgress;
    for (const row of manifest.assets) this.rows.set(row.path, row);
    this.cache = this.openCache();
  }

  /** Rebinds the progress listener (used so `pageAssets()` reports logical requests to the active engine). */
  setProgressListener(onProgress: (event: Progress) => void): void {
    this.onProgress = onProgress;
  }

  private storage(persistent: boolean): void {
    if (this.persistent === persistent || this.persistent === false) return;
    this.persistent = persistent;
    this.onProgress({ event: 'storage', persistent });
  }

  private async openCache(): Promise<Cache | null> {
    try {
      const name = CACHE_PREFIX + this.scope;
      // Older versions' buckets (including v1 and v2) are ours to drop; the current one is kept.
      for (const key of await caches.keys()) {
        if ((key.startsWith(CACHE_PREFIX) && key !== name) || LEGACY_CACHE_PREFIXES.some(p => key.startsWith(p))) {
          await caches.delete(key);
        }
      }
      const cache = await caches.open(name);
      this.storage(true);
      return cache;
    } catch {
      this.storage(false);
      return null;
    }
  }

  /** A Cache Storage operation whose failure only ends persistence. */
  private async cached<T>(operation: (cache: Cache) => Promise<T>): Promise<T | undefined> {
    const cache = await this.cache;
    if (!cache || this.persistent === false) return undefined;
    try {
      return await operation(cache);
    } catch {
      this.storage(false);
      return undefined;
    }
  }

  /** Physical wire URL for a manifest asset (`<version>/<path>.gz` for gzip rows). */
  url(path: string): string {
    return new URL(`${this.version}/${physicalAssetPath(this.row(path))}`, this.base).href;
  }

  /** Logical Cache Storage key for decoded bytes. */
  private cacheUrl(path: string): string {
    return new URL(`${this.version}/${path}`, this.base).href;
  }

  private row(path: string): PlaygroundAsset {
    const row = this.rows.get(path);
    if (!row) throw new Error(`playground asset ${path} is not in the manifest`);
    return row;
  }

  private async load(row: PlaygroundAsset): Promise<Uint8Array> {
    validateAssetRow(row);
    const startGen = this.generation;
    const startPathEpoch = this.pathEpoch.get(row.path) ?? 0;
    const isCurrent = () => this.generation === startGen && (this.pathEpoch.get(row.path) ?? 0) === startPathEpoch;
    const cacheKey = this.cacheUrl(row.path);
    const cachedResponse = await this.cached(cache => cache.match(cacheKey));
    if (cachedResponse) {
      let stored: Uint8Array | null = null;
      const cl = cachedResponse.headers.get('content-length');
      const declared = cl !== null && /^\d+$/.test(cl.trim()) ? Number(cl.trim()) : null;
      if (declared !== null && declared !== row.bytes) {
        await cachedResponse.body?.cancel().catch(() => {});
      } else if (cachedResponse.body) {
        try {
          stored = await readBoundedExact(cachedResponse.body, row.bytes, row.path, 'cached');
        } catch {
          stored = null;
        }
      } else if (row.bytes === 0) {
        stored = new Uint8Array(0);
      }
      if (stored && stored.length === row.bytes) {
        this.payloadOwners.set(stored, { path: row.path, generation: startGen, pathEpoch: startPathEpoch });
        if (isCurrent()) {
          this.onProgress({ event: 'asset', tier: row.tier, path: row.path, loaded: row.wireBytes, total: row.wireBytes, cached: true });
        }
        return stored;
      }
      if (isCurrent()) await this.cached(cache => cache.delete(cacheKey));
    }
    if (isCurrent()) {
      this.onProgress({ event: 'asset', tier: row.tier, path: row.path, loaded: 0, total: row.wireBytes, cached: false });
    }
    const fetchUrl = this.url(row.path);
    const response = await fetch(fetchUrl, { credentials: 'omit' });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`${row.path}: request failed (${response.status})`);
    }
    if (row.encoding === 'gzip') {
      const cl = response.headers.get('content-length');
      if (cl !== null && /^\d+$/.test(cl.trim()) && Number(cl.trim()) !== row.wireBytes) {
        await response.body.cancel().catch(() => {});
        throw new Error(`${row.path}: wire payload size mismatch (${cl.trim()}/${row.wireBytes} bytes)`);
      }
    }
    const wire = await readBoundedExact(response.body, row.wireBytes, row.path, 'wire', loaded => {
      if (isCurrent()) {
        this.onProgress({ event: 'asset', tier: row.tier, path: row.path, loaded, total: row.wireBytes, cached: false });
      }
    });
    if (row.wireBytes === 0 && isCurrent()) {
      this.onProgress({ event: 'asset', tier: row.tier, path: row.path, loaded: 0, total: 0, cached: false });
    }
    const decoded = row.encoding === 'gzip'
      ? await gunzipBounded(wire, row.bytes, row.path)
      : wire;
    // Never publish a pre-clear / pre-evict fetch into a newly reopened bucket (`P4C-4`).
    if (isCurrent()) {
      await this.cached(cache => {
        if (!isCurrent()) return Promise.resolve();
        return cache.put(cacheKey, new Response(decoded as Uint8Array<ArrayBuffer>, { headers: { 'Content-Type': row.mime } }));
      });
    }
    this.payloadOwners.set(decoded, { path: row.path, generation: startGen, pathEpoch: startPathEpoch });
    return decoded;
  }

  bytes(path: string): Promise<Uint8Array> {
    const row = this.row(path);
    let payload = this.payloads.get(path);
    if (payload) {
      // Only settled entries emit `cached: true, loaded: wireBytes`; in-flight joiners
      // receive truthful live chunk/completion progress from the active load (`P4C-9`).
      if (this.settledPayloads.has(path)) {
        this.onProgress({ event: 'asset', tier: row.tier, path: row.path, loaded: row.wireBytes, total: row.wireBytes, cached: true });
      }
    } else {
      const pending = this.load(row);
      this.payloads.set(path, pending);
      pending.then(
        () => {
          if (this.payloads.get(path) === pending) this.settledPayloads.add(path);
        },
        () => {
          if (this.payloads.get(path) === pending) {
            this.payloads.delete(path);
            this.settledPayloads.delete(path);
          }
        },
      );
      payload = pending;
    }
    return payload;
  }

  /**
   * Addendum A1: computes and memoizes the SHA-256 of an immutable asset once
   * per cache lifetime, invalidated on `evict()` / `clear()`.
   */
  sha256(path: string): Promise<string> {
    let cached = this.digests.get(path);
    if (!cached) {
      const pending = this.bytes(path).then(async data => {
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>));
        return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
      });
      this.digests.set(path, pending);
      pending.catch(() => {
        if (this.digests.get(path) === pending) this.digests.delete(path);
      });
      cached = pending;
    }
    return cached;
  }

  /** Compiles a verified `.wasm`; only the module, not its bytes, stays in memory. */
  wasmModule(path: string): Promise<WebAssembly.Module> {
    const row = this.row(path);
    let module = this.modules.get(path);
    if (module) {
      if (this.settledModules.has(path)) {
        this.onProgress({ event: 'asset', tier: row.tier, path: row.path, loaded: row.wireBytes, total: row.wireBytes, cached: true });
      }
    } else {
      const pending = this.load(row).then(bytes => WebAssembly.compile(bytes as Uint8Array<ArrayBuffer>));
      this.modules.set(path, pending);
      pending.then(
        () => {
          if (this.modules.get(path) === pending) this.settledModules.add(path);
        },
        () => {
          if (this.modules.get(path) === pending) {
            this.modules.delete(path);
            this.settledModules.delete(path);
          }
        },
      );
      module = pending;
    }
    return module;
  }

  /** Imports a verified ES module asset; its versioned URL exists only at run time. */
  async importModule(path: string): Promise<Record<string, unknown>> {
    const row = this.row(path);
    const url = URL.createObjectURL(new Blob([await this.bytes(path) as Uint8Array<ArrayBuffer>], { type: row.mime }));
    try {
      return await import(/* @vite-ignore */ url) as Record<string, unknown>;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /**
   * Evicts one corrupt or mismatched entry from memory and Cache Storage without wiping healthy assets.
   * When `expectedBytes` is provided (`P4C-4`), eviction proceeds ONLY if those bytes belong to the
   * current `(generation, pathEpoch)` of `path`, so a late verifier from an older generation can
   * never evict a healthy replacement.
   */
  async evict(path: string, expectedBytes?: Uint8Array): Promise<void> {
    if (expectedBytes !== undefined) {
      const owner = this.payloadOwners.get(expectedBytes);
      if (!owner || owner.path !== path || owner.generation !== this.generation ||
          owner.pathEpoch !== (this.pathEpoch.get(path) ?? 0)) {
        return;
      }
    }
    const evictGen = this.generation;
    const nextEpoch = (this.pathEpoch.get(path) ?? 0) + 1;
    this.pathEpoch.set(path, nextEpoch);
    this.payloads.delete(path);
    this.settledPayloads.delete(path);
    this.modules.delete(path);
    this.settledModules.delete(path);
    this.digests.delete(path);
    if (!this.rows.has(path)) return;
    const cacheKey = this.cacheUrl(path);
    await this.cached(cache => {
      if (this.generation !== evictGen || (this.pathEpoch.get(path) ?? 0) !== nextEpoch || this.settledPayloads.has(path)) {
        return Promise.resolve(false);
      }
      return cache.delete(cacheKey);
    });
  }

  /** Drops the playground's own Cache Storage buckets and the in-memory copies. */
  async clear(): Promise<void> {
    this.generation++;
    this.payloads.clear();
    this.settledPayloads.clear();
    this.modules.clear();
    this.settledModules.clear();
    this.digests.clear();
    try {
      for (const key of await caches.keys()) {
        if (key.startsWith(CACHE_PREFIX) || LEGACY_CACHE_PREFIXES.some(p => key.startsWith(p))) await caches.delete(key);
      }
    } catch {
      this.storage(false);
    }
    this.cache = this.openCache();
  }

  /** Drops in-memory copies and reopens Cache Storage after another owner deleted the buckets. */
  async resetMemoryAndCache(): Promise<void> {
    this.generation++;
    this.payloads.clear();
    this.settledPayloads.clear();
    this.modules.clear();
    this.settledModules.clear();
    this.digests.clear();
    this.cache = this.openCache();
    await this.cache;
  }
}
