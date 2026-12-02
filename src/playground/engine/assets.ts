// The engine's asset manager: every manifest file is fetched once from the
// versioned base, checked against its wire size and SHA-256, boundedly
// decompressed when `encoding === 'gzip'`, checked against its decoded size
// and SHA-256 before anything trusts, persists, compiles or imports it, and
// kept decoded in the `titan-playground-v2-<hash>` Cache Storage bucket for
// later visits. When Cache Storage is unavailable, or fails later, assets last
// for the session and a `storage` progress event says so; network, size, and
// integrity failures still fail the request.

import type { PlaygroundAsset, PlaygroundManifest, Progress } from '../types.ts';
import type { AssetSource } from './toolchain.ts';

const CACHE_PREFIX = 'titan-playground-v2-';
const LEGACY_CACHE_PREFIX = 'titan-playground-v1-';
/** Cloudflare Workers Static Assets and R2 per-object wire limit (strictly < 25 MiB). */
export const MAX_WIRE_BYTES = 25 * 1024 * 1024;
/** Hard upper bound on any single decompressed asset (128 MiB). */
export const MAX_DECODED_BYTES = 128 * 1024 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;
const ASSET_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Physical relative path under `<hash>/`: `<path>.gz` for gzip rows, `<path>` for identity rows. */
export function physicalAssetPath(row: Pick<PlaygroundAsset, 'path' | 'encoding'>): string {
  return row.encoding === 'gzip' ? `${row.path}.gz` : row.path;
}

/** Recomputes the manifest version hash exactly as the packer defines it. */
export async function manifestHash(manifest: PlaygroundManifest): Promise<string> {
  const assets = manifest.assets.map(({ path, tier, bytes, sha256, mime, encoding, wireBytes, wireSha256 }) =>
    ({ path, tier, bytes, sha256, mime, encoding, wireBytes, wireSha256 }));
  const canonical = JSON.stringify({ schema: 2, titanRevision: manifest.titanRevision, profile: 'validation', assets });
  return sha256Hex(new TextEncoder().encode(canonical));
}

/** Validates one manifest row's structural invariants and size caps without allocating. */
export function validateAssetRow(row: PlaygroundAsset): void {
  if (!row || typeof row !== 'object') throw new Error('playground asset row must be an object');
  const { path, tier, bytes, sha256, mime, encoding, wireBytes, wireSha256 } = row;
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
  if (typeof sha256 !== 'string' || !HEX64.test(sha256)) throw new Error(`${path}: invalid sha256`);
  if (typeof wireSha256 !== 'string' || !HEX64.test(wireSha256)) throw new Error(`${path}: invalid wireSha256`);
  if (typeof mime !== 'string' || !mime) throw new Error(`${path}: missing mime`);
  if (encoding === 'identity' && (wireBytes !== bytes || wireSha256 !== sha256)) {
    throw new Error(`${path}: identity row wire metadata must equal decoded metadata`);
  }
}

/** Validates manifest structure (schema 2, caps, collision-free paths) synchronously. */
export function validateManifestStructure(manifest: unknown): asserts manifest is PlaygroundManifest {
  if (!manifest || typeof manifest !== 'object') throw new Error('the playground asset manifest is invalid');
  const candidate = manifest as Record<string, unknown>;
  if (candidate.schema !== 2) throw new Error(`unsupported playground manifest schema ${String(candidate.schema)}`);
  if (candidate.profile !== 'validation') throw new Error('unsupported playground manifest profile');
  if (typeof candidate.titanRevision !== 'string' || !candidate.titanRevision) throw new Error('missing titanRevision');
  if (typeof candidate.hash !== 'string' || !HEX64.test(candidate.hash)) throw new Error('invalid playground manifest hash');
  if (!Array.isArray(candidate.assets) || candidate.assets.length === 0) throw new Error('playground manifest has no assets');
  const physicalKeys = new Set<string>(['playground-assets.json']);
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
  }
}

/** Full manifest verification: schema 2 structure, caps, and canonical version hash. */
export async function verifyManifest(manifest: unknown): Promise<boolean> {
  try {
    validateManifestStructure(manifest);
    return await manifestHash(manifest) === manifest.hash;
  } catch {
    return false;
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

/** Decompresses a verified gzip wire payload while enforcing `expectedBytes` before copying. */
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
  readonly manifestHash: string;
  private persistent: boolean | null = null;
  private readonly rows = new Map<string, PlaygroundAsset>();
  private readonly payloads = new Map<string, Promise<Uint8Array>>();
  private readonly modules = new Map<string, Promise<WebAssembly.Module>>();
  private cache: Promise<Cache | null>;
  private readonly base: string;
  private readonly onProgress: (event: Progress) => void;

  constructor(manifest: PlaygroundManifest, base: string, onProgress: (event: Progress) => void) {
    validateManifestStructure(manifest);
    this.manifestHash = manifest.hash;
    this.base = base;
    this.onProgress = onProgress;
    for (const row of manifest.assets) this.rows.set(row.path, row);
    this.cache = this.openCache();
  }

  private storage(persistent: boolean): void {
    if (this.persistent === persistent || this.persistent === false) return;
    this.persistent = persistent;
    this.onProgress({ event: 'storage', persistent });
  }

  private async openCache(): Promise<Cache | null> {
    try {
      const name = CACHE_PREFIX + this.manifestHash;
      // Older versions' buckets (including v1) are ours to drop; the current one is kept.
      for (const key of await caches.keys()) {
        if ((key.startsWith(CACHE_PREFIX) && key !== name) || key.startsWith(LEGACY_CACHE_PREFIX)) {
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

  /** Physical wire URL for a manifest asset (`<hash>/<path>.gz` for gzip rows). */
  url(path: string): string {
    return new URL(`${this.manifestHash}/${physicalAssetPath(this.row(path))}`, this.base).href;
  }

  /** Logical Cache Storage key for decoded bytes. */
  private cacheUrl(path: string): string {
    return new URL(`${this.manifestHash}/${path}`, this.base).href;
  }

  private row(path: string): PlaygroundAsset {
    const row = this.rows.get(path);
    if (!row) throw new Error(`playground asset ${path} is not in the manifest`);
    return row;
  }

  private async verifyDecoded(row: PlaygroundAsset, bytes: Uint8Array): Promise<boolean> {
    return bytes.length === row.bytes && await sha256Hex(bytes) === row.sha256;
  }

  private async load(row: PlaygroundAsset): Promise<Uint8Array> {
    validateAssetRow(row);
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
      if (stored && await this.verifyDecoded(row, stored)) {
        this.onProgress({ event: 'asset', tier: row.tier, path: row.path, loaded: row.wireBytes, total: row.wireBytes, cached: true });
        return stored;
      }
      await this.cached(cache => cache.delete(cacheKey));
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
      this.onProgress({ event: 'asset', tier: row.tier, path: row.path, loaded, total: row.wireBytes, cached: false });
    });
    if (row.wireBytes === 0) {
      this.onProgress({ event: 'asset', tier: row.tier, path: row.path, loaded: 0, total: 0, cached: false });
    }
    if (await sha256Hex(wire) !== row.wireSha256) throw new Error(`${row.path}: wire digest mismatch`);
    let decoded: Uint8Array;
    if (row.encoding === 'gzip') {
      decoded = await gunzipBounded(wire, row.bytes, row.path);
      if (!await this.verifyDecoded(row, decoded)) throw new Error(`${row.path}: digest mismatch`);
    } else {
      decoded = wire;
    }
    await this.cached(cache => cache.put(cacheKey, new Response(decoded as Uint8Array<ArrayBuffer>, { headers: { 'Content-Type': row.mime } })));
    return decoded;
  }

  bytes(path: string): Promise<Uint8Array> {
    let payload = this.payloads.get(path);
    if (!payload) {
      payload = this.load(this.row(path));
      // A failure is not remembered: the next request retries.
      payload.catch(() => this.payloads.delete(path));
      this.payloads.set(path, payload);
    }
    return payload;
  }

  /** Compiles a verified `.wasm`; only the module, not its bytes, stays in memory. */
  wasmModule(path: string): Promise<WebAssembly.Module> {
    let module = this.modules.get(path);
    if (!module) {
      const row = this.row(path);
      module = this.load(row).then(bytes => WebAssembly.compile(bytes as Uint8Array<ArrayBuffer>));
      module.catch(() => this.modules.delete(path));
      this.modules.set(path, module);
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

  /** Drops the playground's own Cache Storage buckets and the in-memory copies. */
  async clear(): Promise<void> {
    this.payloads.clear();
    this.modules.clear();
    try {
      for (const key of await caches.keys()) {
        if (key.startsWith(CACHE_PREFIX) || key.startsWith(LEGACY_CACHE_PREFIX)) await caches.delete(key);
      }
    } catch {
      this.storage(false);
    }
    this.cache = this.openCache();
  }
}
