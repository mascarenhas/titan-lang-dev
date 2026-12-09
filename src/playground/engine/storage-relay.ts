// Host-owned parent-origin SQLite storage relay for opaque sandboxed previews
// (Design R2 §2.5, Addendum A3, R1 P4C-1 + P4C-2).
//
// Security & resource-bound invariants:
// 1. The parent NEVER executes cached `Build.image.companions['app.worker.mjs']`
//    or trusts guest-supplied SQLite URLs/digests. It fetches the host-adapted
//    `titan-storage-relay-worker.mjs` and `titan-sqlite3-service.wasm` strictly
//    from `pageAssets()` and verifies both SHA-256 digests against the manifest.
// 2. Durable OPFS mounts are forbidden (`mounts: []` forced); authoritative
//    pre-allocation file/total/node/dirent quotas live inside the host-owned
//    `titan-storage-relay-worker.mjs` `StorageBackend` (never a divergent shadow
//    accounting table on the parent).
// 3. Every guest op tuple and byte view (`OP_WRITE`, `sql.frame`) is validated
//    and canonicalized to an exact `.slice()` buffer before forwarding, and
//    in-flight `ops` batches & bytes are strictly bounded via cumulative `ack.seq`.

import type { AssetSource } from './toolchain.ts';

export const STORAGE_WORKER_ASSET = 'titan-storage-relay-worker.mjs';
export const STORAGE_SQLITE_ASSET = 'titan-sqlite3-service.wasm';

export const MAX_EPHEMERAL_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_EPHEMERAL_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_EPHEMERAL_NODES = 4096;
export const MAX_EPHEMERAL_DIR_ENTRIES = 8192;
export const MAX_OPS_PER_BATCH = 4096;
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
export const MAX_INFLIGHT_OPS_BATCHES = 64;
export const MAX_INFLIGHT_OPS_BYTES = 16 * 1024 * 1024;
export const MAX_SQL_FRAME_BYTES = 16 * 1024 * 1024;
export const MAX_INFLIGHT_RPCS = 64;
const MAX_CWD_CHARS = 4096;
const MAX_NAME_CHARS = 255;
const MAX_SYMLINK_CHARS = 4096;
const OP_OVERHEAD_BYTES = 64;

// Released `titan-storage-worker.mjs:4676` op codes.
const OP_CREATE = 1;
const OP_LINK = 2;
const OP_UNLINK = 3;
const OP_RENAME = 4;
const OP_WRITE = 5;
const OP_RESIZE = 6;
const OP_TIMES = 7;
const OP_SYNC = 8;
const OP_HOLD = 9;
const OP_RELEASE = 10;

const VALID_NODE_TYPES: Record<string, true> = { dir: true, file: true, symlink: true, character: true };

export interface AuthenticatedStorageAssets {
  workerBytes: Uint8Array;
  workerSha256: string;
  sqliteBytes: Uint8Array;
  sqliteSha256: string;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Loads and authenticates the host-adapted `titan-storage-relay-worker.mjs`
 * and `titan-sqlite3-service.wasm` directly from the parent `AssetSource`,
 * evicting ONLY an offending path on digest mismatch (P4D-3, A3, P4C-1).
 */
export async function loadAuthenticatedStorageAssets(assets: AssetSource): Promise<AuthenticatedStorageAssets> {
  if (!assets.manifest) throw new Error('storage relay requires a validated playground manifest');
  const { sdkStorageWorkerSha256, sdkSqliteSha256 } = assets.manifest;
  if (!sdkStorageWorkerSha256 || !sdkSqliteSha256) {
    throw new Error('playground manifest is missing top-level SDK storage digests');
  }
  const [workerBytes, sqliteBytes] = await Promise.all([
    assets.bytes(STORAGE_WORKER_ASSET),
    assets.bytes(STORAGE_SQLITE_ASSET),
  ]);
  const [workerSha256, sqliteSha256] = await Promise.all([
    sha256Hex(workerBytes),
    sha256Hex(sqliteBytes),
  ]);
  if (workerSha256 !== sdkStorageWorkerSha256) {
    await assets.evict?.(STORAGE_WORKER_ASSET, workerBytes);
    throw new Error(`${STORAGE_WORKER_ASSET} digest mismatch (${workerSha256} != ${sdkStorageWorkerSha256})`);
  }
  if (sqliteSha256 !== sdkSqliteSha256) {
    await assets.evict?.(STORAGE_SQLITE_ASSET, sqliteBytes);
    throw new Error(`${STORAGE_SQLITE_ASSET} digest mismatch (${sqliteSha256} != ${sdkSqliteSha256})`);
  }
  return { workerBytes, workerSha256, sqliteBytes, sqliteSha256 };
}

export type RelayPhase = 'IDLE' | 'STARTING' | 'READY' | 'DISPOSING' | 'CLOSED';

function isValidNodeId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isValidFilename(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_NAME_CHARS &&
    !value.includes('/') && !value.includes('\0') && value !== '.' && value !== '..';
}

const MAX_UINT64 = 0xffffffffffffffffn;

function stringWireBytes(value: string): number {
  // Conservative bound covering both UTF-8 (<= 3 B/UTF-16 unit) and UTF-16 (2 B/unit) serialization.
  return value.length * 3;
}

function normalizeTimestamp(value: unknown): { ok: true; value: bigint | null } | { ok: false } {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value === 'bigint') {
    if (value < 0n || value > MAX_UINT64) return { ok: false };
    return { ok: true, value };
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return { ok: true, value: BigInt(value) };
  }
  return { ok: false };
}

type CanonicalOpResult =
  | { ok: true; op: unknown[]; bytes: number; writeBuffer?: ArrayBuffer }
  | { ok: false; error: string; budgetExceeded?: boolean };

/**
 * Validates one guest op tuple against the released `titan-storage-worker.mjs`
 * schema, checks `remainingBytes` BEFORE copying any byte view, normalizes
 * timestamps to uint64 bigints, and canonicalizes byte views via exact `.slice()`
 * so oversized backing `ArrayBuffer`s never cross to the worker (`P4C-2`).
 */
function validateAndCanonicalizeOp(entry: unknown, maxFileBytes: number, remainingBytes: number): CanonicalOpResult {
  if (!Array.isArray(entry) || entry.length < 2) return { ok: false, error: 'storage op must be a tuple' };
  const kind = entry[0];
  if (typeof kind !== 'number' || !Number.isInteger(kind)) {
    return { ok: false, error: 'storage op kind must be an integer' };
  }

  switch (kind) {
    case OP_CREATE: {
      if (entry.length !== 7) return { ok: false, error: 'create op must have 7 elements' };
      const [, parentId, name, nodeId, nodeType, target, mtim] = entry;
      if (!isValidNodeId(parentId) || !isValidFilename(name) || !isValidNodeId(nodeId)) {
        return { ok: false, error: 'create op has invalid node id or filename' };
      }
      if (typeof nodeType !== 'string' || !Object.hasOwn(VALID_NODE_TYPES, nodeType)) {
        return { ok: false, error: `create op has invalid node type ${String(nodeType)}` };
      }
      let canonicalTarget: string | null = null;
      if (nodeType === 'symlink') {
        if (typeof target !== 'string' || target.length > MAX_SYMLINK_CHARS || target.includes('\0')) {
          return { ok: false, error: 'create op symlink target is invalid' };
        }
        canonicalTarget = target;
      } else if (target !== null && target !== undefined) {
        return { ok: false, error: 'create op non-symlink target must be null' };
      }
      const normMtim = normalizeTimestamp(mtim);
      if (!normMtim.ok) return { ok: false, error: 'create op timestamp must be a uint64 or null' };
      const bytes = OP_OVERHEAD_BYTES + stringWireBytes(name) + (canonicalTarget ? stringWireBytes(canonicalTarget) : 0);
      if (bytes > remainingBytes) return { ok: false, error: 'op exceeds remaining byte budget', budgetExceeded: true };
      return {
        ok: true,
        op: [OP_CREATE, parentId, name, nodeId, nodeType, canonicalTarget, normMtim.value],
        bytes,
      };
    }

    case OP_LINK: {
      if (entry.length !== 4) return { ok: false, error: 'link op must have 4 elements' };
      const [, parentId, name, nodeId] = entry;
      if (!isValidNodeId(parentId) || !isValidFilename(name) || !isValidNodeId(nodeId)) {
        return { ok: false, error: 'link op has invalid node id or filename' };
      }
      const bytes = OP_OVERHEAD_BYTES + stringWireBytes(name);
      if (bytes > remainingBytes) return { ok: false, error: 'op exceeds remaining byte budget', budgetExceeded: true };
      return { ok: true, op: [OP_LINK, parentId, name, nodeId], bytes };
    }

    case OP_UNLINK: {
      if (entry.length !== 4) return { ok: false, error: 'unlink op must have 4 elements' };
      const [, parentId, name, nodeId] = entry;
      if (!isValidNodeId(parentId) || !isValidFilename(name) || !isValidNodeId(nodeId)) {
        return { ok: false, error: 'unlink op has invalid node id or filename' };
      }
      const bytes = OP_OVERHEAD_BYTES + stringWireBytes(name);
      if (bytes > remainingBytes) return { ok: false, error: 'op exceeds remaining byte budget', budgetExceeded: true };
      return { ok: true, op: [OP_UNLINK, parentId, name, nodeId], bytes };
    }

    case OP_RENAME: {
      if (entry.length !== 6) return { ok: false, error: 'rename op must have 6 elements' };
      const [, fromId, fromName, toId, toName, nodeId] = entry;
      if (!isValidNodeId(fromId) || !isValidFilename(fromName) ||
          !isValidNodeId(toId) || !isValidFilename(toName) || !isValidNodeId(nodeId)) {
        return { ok: false, error: 'rename op has invalid node id or filename' };
      }
      const bytes = OP_OVERHEAD_BYTES + stringWireBytes(fromName) + stringWireBytes(toName);
      if (bytes > remainingBytes) return { ok: false, error: 'op exceeds remaining byte budget', budgetExceeded: true };
      return { ok: true, op: [OP_RENAME, fromId, fromName, toId, toName, nodeId], bytes };
    }

    case OP_WRITE: {
      if (entry.length !== 4) return { ok: false, error: 'write op must have 4 elements' };
      const [, nodeId, offset, data] = entry;
      if (!isValidNodeId(nodeId)) return { ok: false, error: 'write op has invalid node id' };
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > maxFileBytes) {
        return { ok: false, error: 'write op offset is out of range' };
      }
      if (!(data instanceof Uint8Array)) return { ok: false, error: 'write op data must be a Uint8Array' };
      if (data.byteLength > maxFileBytes || offset > maxFileBytes - data.byteLength) {
        return { ok: false, error: `write op extent exceeds per-file limit (${maxFileBytes} bytes)` };
      }
      const bytes = OP_OVERHEAD_BYTES + data.byteLength;
      // Check remaining message/in-flight capacity BEFORE allocating `.slice()` (`P4C-2`).
      if (bytes > remainingBytes) return { ok: false, error: 'op exceeds remaining byte budget', budgetExceeded: true };
      const exact = data.slice();
      return {
        ok: true,
        op: [OP_WRITE, nodeId, offset, exact],
        bytes,
        writeBuffer: exact.buffer,
      };
    }

    case OP_RESIZE: {
      if (entry.length !== 3) return { ok: false, error: 'resize op must have 3 elements' };
      const [, nodeId, newSize] = entry;
      if (!isValidNodeId(nodeId)) return { ok: false, error: 'resize op has invalid node id' };
      if (typeof newSize !== 'number' || !Number.isSafeInteger(newSize) || newSize < 0 || newSize > maxFileBytes) {
        return { ok: false, error: `resize op size exceeds per-file limit (${maxFileBytes} bytes)` };
      }
      if (OP_OVERHEAD_BYTES > remainingBytes) return { ok: false, error: 'op exceeds remaining byte budget', budgetExceeded: true };
      return { ok: true, op: [OP_RESIZE, nodeId, newSize], bytes: OP_OVERHEAD_BYTES };
    }

    case OP_TIMES: {
      if (entry.length !== 4) return { ok: false, error: 'times op must have 4 elements' };
      const [, nodeId, atim, mtim] = entry;
      if (!isValidNodeId(nodeId)) return { ok: false, error: 'times op has invalid node id' };
      const normAtim = normalizeTimestamp(atim);
      const normMtim = normalizeTimestamp(mtim);
      if (!normAtim.ok || !normMtim.ok) {
        return { ok: false, error: 'times op timestamps must be uint64 or null' };
      }
      if (OP_OVERHEAD_BYTES > remainingBytes) return { ok: false, error: 'op exceeds remaining byte budget', budgetExceeded: true };
      return { ok: true, op: [OP_TIMES, nodeId, normAtim.value, normMtim.value], bytes: OP_OVERHEAD_BYTES };
    }

    case OP_SYNC: {
      if (entry.length !== 2 || !isValidNodeId(entry[1])) return { ok: false, error: 'sync op must be [8, nodeId]' };
      if (OP_OVERHEAD_BYTES > remainingBytes) return { ok: false, error: 'op exceeds remaining byte budget', budgetExceeded: true };
      return { ok: true, op: [OP_SYNC, entry[1]], bytes: OP_OVERHEAD_BYTES };
    }

    case OP_HOLD: {
      if (entry.length !== 2 || !isValidNodeId(entry[1])) return { ok: false, error: 'hold op must be [9, nodeId]' };
      if (OP_OVERHEAD_BYTES > remainingBytes) return { ok: false, error: 'op exceeds remaining byte budget', budgetExceeded: true };
      return { ok: true, op: [OP_HOLD, entry[1]], bytes: OP_OVERHEAD_BYTES };
    }

    case OP_RELEASE: {
      if (entry.length !== 2 || !isValidNodeId(entry[1])) return { ok: false, error: 'release op must be [10, nodeId]' };
      if (OP_OVERHEAD_BYTES > remainingBytes) return { ok: false, error: 'op exceeds remaining byte budget', budgetExceeded: true };
      return { ok: true, op: [OP_RELEASE, entry[1]], bytes: OP_OVERHEAD_BYTES };
    }

    default:
      return { ok: false, error: `unsupported storage op kind ${kind}` };
  }
}

export interface RelayWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent) => void) | null;
}

export interface RelayGuestPortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  close(): void;
  onmessage: ((event: MessageEvent) => void) | null;
  onmessageerror?: ((event: MessageEvent) => void) | null;
}

export interface StorageRelayLimits {
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxNodes?: number;
  maxDirEntries?: number;
  maxOpsPerBatch?: number;
  maxMessageBytes?: number;
  maxInFlightOpsBatches?: number;
  maxInFlightOpsBytes?: number;
  maxSqlFrameBytes?: number;
  maxInflightRpcs?: number;
}

export interface StorageRelayOptions {
  /** Host-authenticated SQLite service blob URL and verified SHA-256. */
  sqlite: { url: string; sha256: string };
  /** Creates the parent-origin `titan-storage-relay-worker.mjs` Worker lazily on valid `init`. */
  createWorker: () => RelayWorkerLike;
  /** Parent end of the dedicated MessageChannel connected to the opaque iframe. */
  guestPort: RelayGuestPortLike;
  /** Invoked exactly once when the relay closes to revoke blob URLs. */
  onCleanup?: () => void;
  /** Optional diagnostic callback for protocol/quota violations. */
  onViolation?: (reason: string) => void;
  limits?: StorageRelayLimits;
}

interface PendingOpBatch {
  endSeq: number;
  bytes: number;
}

function makeErrorPayload(name: string, message: string): { name: string; message: string } {
  return { name, message };
}

function isValidRpcId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isValidCwd(value: unknown): value is string | undefined {
  if (value === undefined) return true;
  return typeof value === 'string' && value.length <= MAX_CWD_CHARS &&
    value.startsWith('/') && !value.includes('\0');
}

function collectDedupTransfers(buffers: Iterable<ArrayBuffer>): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  const out: Transferable[] = [];
  for (const buf of buffers) {
    if (buf instanceof ArrayBuffer && !seen.has(buf)) {
      seen.add(buf);
      out.push(buf);
    }
  }
  return out;
}

/**
 * Parent-origin state-machine proxy for a single SQLite preview run.
 * Lifecycle: `IDLE → STARTING → READY → DISPOSING → CLOSED`.
 */
export class StorageRelay {
  private _phase: RelayPhase = 'IDLE';
  private worker: RelayWorkerLike | null = null;
  private readonly guestPort: RelayGuestPortLike;
  private readonly sqlite: { url: string; sha256: string };
  private readonly createWorker: () => RelayWorkerLike;
  private readonly onCleanup?: () => void;
  private readonly onViolation?: (reason: string) => void;
  private readonly limits: Required<StorageRelayLimits>;
  private readonly pending = new Map<number, 'init' | 'sync' | 'sql' | 'dispose'>();
  private readonly pendingOps: PendingOpBatch[] = [];
  private pendingOpsBytes = 0;
  private nextOpSeq = 0;
  private disposeId: number | null = null;
  private disposedAck = false;
  private cleanedUp = false;

  constructor(options: StorageRelayOptions) {
    this.sqlite = options.sqlite;
    this.createWorker = options.createWorker;
    this.guestPort = options.guestPort;
    this.onCleanup = options.onCleanup;
    this.onViolation = options.onViolation;
    this.limits = {
      maxFileBytes: options.limits?.maxFileBytes ?? MAX_EPHEMERAL_FILE_BYTES,
      maxTotalBytes: options.limits?.maxTotalBytes ?? MAX_EPHEMERAL_TOTAL_BYTES,
      maxNodes: options.limits?.maxNodes ?? MAX_EPHEMERAL_NODES,
      maxDirEntries: options.limits?.maxDirEntries ?? MAX_EPHEMERAL_DIR_ENTRIES,
      maxOpsPerBatch: options.limits?.maxOpsPerBatch ?? MAX_OPS_PER_BATCH,
      maxMessageBytes: options.limits?.maxMessageBytes ?? MAX_MESSAGE_BYTES,
      maxInFlightOpsBatches: options.limits?.maxInFlightOpsBatches ?? MAX_INFLIGHT_OPS_BATCHES,
      maxInFlightOpsBytes: options.limits?.maxInFlightOpsBytes ?? MAX_INFLIGHT_OPS_BYTES,
      maxSqlFrameBytes: options.limits?.maxSqlFrameBytes ?? MAX_SQL_FRAME_BYTES,
      maxInflightRpcs: options.limits?.maxInflightRpcs ?? MAX_INFLIGHT_RPCS,
    };
    this.guestPort.onmessage = event => this.onGuestMessage(event.data);
    this.guestPort.onmessageerror = () => this.failFatal('malformed storage message from preview');
  }

  get phase(): RelayPhase {
    return this._phase;
  }

  get disposeAcknowledged(): boolean {
    return this.disposedAck;
  }

  get inFlightOpsBatches(): number {
    return this.pendingOps.length;
  }

  get inFlightOpsBytes(): number {
    return this.pendingOpsBytes;
  }

  private rejectRpc(id: number, name: string, message: string): void {
    this.onViolation?.(message);
    try {
      this.guestPort.postMessage({ type: 'reply', id, error: makeErrorPayload(name, message), unflushed: false });
    } catch {
      // Guest port already closed.
    }
  }

  private failFatal(message: string): void {
    if (this._phase === 'CLOSED') return;
    this.onViolation?.(message);
    try {
      this.guestPort.postMessage({ type: 'fatal', error: makeErrorPayload('Error', message) });
    } catch {
      // Guest port already closed.
    }
    this.close();
  }

  private bindWorker(worker: RelayWorkerLike): void {
    worker.onmessage = event => this.onWorkerMessage(event.data);
    worker.onerror = event => this.failFatal(event?.message || 'browser storage worker failed');
    worker.onmessageerror = () => this.failFatal('browser storage worker message error');
  }

  private onWorkerMessage(data: unknown): void {
    if (this._phase === 'CLOSED') return;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      this.failFatal('invalid message from storage worker');
      return;
    }
    const msg = data as Record<string, unknown>;
    if (msg.type === 'fatal') {
      try { this.guestPort.postMessage(msg); } catch { /* ignore */ }
      this.close();
      return;
    }
    if (msg.type === 'ack') {
      const seq = msg.seq;
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
        this.failFatal('invalid ack seq from storage worker');
        return;
      }
      while (this.pendingOps.length > 0 && this.pendingOps[0].endSeq <= seq) {
        const acked = this.pendingOps.shift()!;
        this.pendingOpsBytes = Math.max(0, this.pendingOpsBytes - acked.bytes);
      }
      try {
        this.guestPort.postMessage({ type: 'ack', seq, unflushed: Boolean(msg.unflushed) });
      } catch {
        this.close();
      }
      return;
    }
    if (msg.type === 'reply') {
      const id = msg.id;
      if (!isValidRpcId(id)) {
        this.failFatal('storage worker replied with invalid RPC id');
        return;
      }
      const kind = this.pending.get(id);
      if (!kind) return;
      this.pending.delete(id);

      if (kind === 'init') {
        // Addendum A3.3: a late init reply after DISPOSING/CLOSED NEVER returns to READY.
        if (this._phase === 'STARTING') {
          if (msg.error) {
            try { this.guestPort.postMessage(msg); } catch { /* ignore */ }
            this.close();
            return;
          }
          this._phase = 'READY';
        } else if (this._phase === 'DISPOSING') {
          try { this.guestPort.postMessage(msg); } catch { /* ignore */ }
          return;
        }
      } else if (kind === 'dispose' && id === this.disposeId) {
        this.disposedAck = true;
        try { this.guestPort.postMessage(msg); } catch { /* ignore */ }
        this.close();
        return;
      }

      const buffers: ArrayBuffer[] = [];
      if (kind === 'sql' && !msg.error && msg.value && typeof msg.value === 'object') {
        const val = msg.value as Record<string, unknown>;
        if (val.frame instanceof Uint8Array && val.frame.buffer instanceof ArrayBuffer) {
          buffers.push(val.frame.buffer);
        }
        if (Array.isArray(val.deltas)) {
          for (const entry of val.deltas) {
            if (Array.isArray(entry) && entry[0] === OP_WRITE && entry[3] instanceof Uint8Array &&
                entry[3].buffer instanceof ArrayBuffer) {
              buffers.push(entry[3].buffer);
            }
          }
        }
      }
      try {
        this.guestPort.postMessage(msg, collectDedupTransfers(buffers));
      } catch {
        this.close();
      }
    }
  }

  /** Validates and handles one guest-originated storage message. */
  onGuestMessage(data: unknown): void {
    if (this._phase === 'CLOSED') return;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      this.failFatal('storage message must be a plain object');
      return;
    }
    const msg = data as Record<string, unknown>;
    const type = msg.type;
    if (type === 'terminate') {
      // Explicit guest-side Worker.prototype.terminate() signal.
      this.close();
      return;
    }

    switch (type) {
      case 'init': {
        if (!isValidRpcId(msg.id)) {
          this.failFatal('init requires a positive integer RPC id');
          return;
        }
        if (this.pending.has(msg.id)) {
          this.failFatal(`duplicate in-flight RPC id ${msg.id}`);
          return;
        }
        if (this._phase !== 'IDLE') {
          this.rejectRpc(msg.id, 'InvalidStateError', `storage init rejected in phase ${this._phase}`);
          return;
        }
        if (!isValidNodeId(msg.root)) {
          this.rejectRpc(msg.id, 'TypeError', 'init root must be a positive integer');
          return;
        }
        if (!Array.isArray(msg.base) || msg.base.length > this.limits.maxOpsPerBatch) {
          this.rejectRpc(msg.id, 'RangeError', `init base must be an array of at most ${this.limits.maxOpsPerBatch} ops`);
          return;
        }
        if (!Array.isArray(msg.mounts)) {
          this.rejectRpc(msg.id, 'TypeError', 'init mounts must be an array');
          return;
        }
        if (msg.mounts.length > 0) {
          this.rejectRpc(msg.id, 'SecurityError', 'durable OPFS mounts are disabled in playground preview');
          return;
        }
        if (typeof msg.limit !== 'number' || !Number.isFinite(msg.limit) || msg.limit < 0) {
          this.rejectRpc(msg.id, 'TypeError', 'init limit must be a non-negative finite number');
          return;
        }

        const canonicalBase: unknown[][] = [];
        const transferBuffers: ArrayBuffer[] = [];
        let baseBytes = 0;
        for (const entry of msg.base) {
          const remaining = this.limits.maxMessageBytes - baseBytes;
          const res = validateAndCanonicalizeOp(entry, this.limits.maxFileBytes, remaining);
          if (!res.ok) {
            this.rejectRpc(
              msg.id,
              res.budgetExceeded ? 'RangeError' : 'TypeError',
              res.budgetExceeded ? `init base exceeds ${this.limits.maxMessageBytes} bytes` : `invalid init base op: ${res.error}`,
            );
            return;
          }
          baseBytes += res.bytes;
          canonicalBase.push(res.op);
          if (res.writeBuffer) transferBuffers.push(res.writeBuffer);
        }

        try {
          this.worker = this.createWorker();
          this.bindWorker(this.worker);
        } catch (error) {
          this.failFatal(`failed to start storage worker: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        this._phase = 'STARTING';
        this.pending.set(msg.id, 'init');
        // Always substitute host-owned relayLimits, clamped limit, empty mounts, and verified SQLite service.
        const hostInit = {
          type: 'init',
          id: msg.id,
          root: msg.root,
          base: canonicalBase,
          mounts: [],
          limit: Math.min(msg.limit, this.limits.maxTotalBytes),
          relayLimits: {
            maxFileBytes: this.limits.maxFileBytes,
            maxTotalBytes: this.limits.maxTotalBytes,
            maxNodes: this.limits.maxNodes,
            maxDirEntries: this.limits.maxDirEntries,
          },
          sqlite: { url: this.sqlite.url, sha256: this.sqlite.sha256 },
        };
        try {
          this.worker.postMessage(hostInit, collectDedupTransfers(transferBuffers));
        } catch (error) {
          this.failFatal(`storage init postMessage failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }

      case 'ops': {
        if (this._phase !== 'READY' || !this.worker) {
          this.failFatal(`storage ops rejected in phase ${this._phase}`);
          return;
        }
        if (this.pendingOps.length >= this.limits.maxInFlightOpsBatches) {
          this.failFatal(`in-flight storage ops batch limit (${this.limits.maxInFlightOpsBatches}) exceeded`);
          return;
        }
        if (!Array.isArray(msg.ops) || msg.ops.length > this.limits.maxOpsPerBatch) {
          this.failFatal(`ops batch must contain at most ${this.limits.maxOpsPerBatch} entries`);
          return;
        }
        const canonicalOps: unknown[][] = [];
        const transferBuffers: ArrayBuffer[] = [];
        let batchBytes = 0;
        for (const entry of msg.ops) {
          const msgRemaining = this.limits.maxMessageBytes - batchBytes;
          const inFlightRemaining = this.limits.maxInFlightOpsBytes - this.pendingOpsBytes - batchBytes;
          const remaining = Math.min(msgRemaining, inFlightRemaining);
          const res = validateAndCanonicalizeOp(entry, this.limits.maxFileBytes, remaining);
          if (!res.ok) {
            this.failFatal(
              res.budgetExceeded
                ? (inFlightRemaining < msgRemaining
                  ? `in-flight storage ops byte limit (${this.limits.maxInFlightOpsBytes} bytes) exceeded`
                  : `ops batch exceeds ${this.limits.maxMessageBytes} bytes`)
                : `storage ops rejected: ${res.error}`,
            );
            return;
          }
          batchBytes += res.bytes;
          canonicalOps.push(res.op);
          if (res.writeBuffer) transferBuffers.push(res.writeBuffer);
        }
        this.nextOpSeq += canonicalOps.length;
        this.pendingOps.push({ endSeq: this.nextOpSeq, bytes: batchBytes });
        this.pendingOpsBytes += batchBytes;
        try {
          this.worker.postMessage({ type: 'ops', ops: canonicalOps }, collectDedupTransfers(transferBuffers));
        } catch (error) {
          this.failFatal(`storage ops postMessage failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }

      case 'sync': {
        if (!isValidRpcId(msg.id)) {
          this.failFatal('sync requires a positive integer RPC id');
          return;
        }
        if (this.pending.has(msg.id)) {
          this.failFatal(`duplicate in-flight RPC id ${msg.id}`);
          return;
        }
        if (this._phase !== 'READY' || !this.worker) {
          this.rejectRpc(msg.id, 'InvalidStateError', `storage sync rejected in phase ${this._phase}`);
          return;
        }
        if (this.pending.size >= this.limits.maxInflightRpcs) {
          this.rejectRpc(msg.id, 'RangeError', `too many in-flight storage RPCs (max ${this.limits.maxInflightRpcs})`);
          return;
        }
        if (msg.node !== undefined && !isValidNodeId(msg.node)) {
          this.rejectRpc(msg.id, 'TypeError', 'sync node must be a positive integer or undefined');
          return;
        }
        this.pending.set(msg.id, 'sync');
        try {
          this.worker.postMessage({ type: 'sync', id: msg.id, node: msg.node });
        } catch (error) {
          this.failFatal(`storage sync postMessage failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }

      case 'sql': {
        if (!isValidRpcId(msg.id)) {
          this.failFatal('sql requires a positive integer RPC id');
          return;
        }
        if (this.pending.has(msg.id)) {
          this.failFatal(`duplicate in-flight RPC id ${msg.id}`);
          return;
        }
        if (this._phase !== 'READY' || !this.worker) {
          this.rejectRpc(msg.id, 'InvalidStateError', `storage sql rejected in phase ${this._phase}`);
          return;
        }
        if (this.pending.size >= this.limits.maxInflightRpcs) {
          this.rejectRpc(msg.id, 'RangeError', `too many in-flight storage RPCs (max ${this.limits.maxInflightRpcs})`);
          return;
        }
        if (!(msg.frame instanceof Uint8Array)) {
          this.rejectRpc(msg.id, 'TypeError', 'sql frame must be a Uint8Array');
          return;
        }
        if (msg.frame.byteLength === 0 || msg.frame.byteLength > this.limits.maxSqlFrameBytes) {
          this.rejectRpc(msg.id, 'RangeError', `sql frame must be 1..${this.limits.maxSqlFrameBytes} bytes`);
          return;
        }
        if (!isValidCwd(msg.cwd)) {
          this.rejectRpc(msg.id, 'TypeError', 'sql cwd must be an absolute path without NUL bytes');
          return;
        }
        const rawCap = msg.cap;
        const clampedCap = typeof rawCap === 'number' && Number.isFinite(rawCap) && rawCap >= 0
          ? Math.min(rawCap, this.limits.maxTotalBytes)
          : this.limits.maxTotalBytes;
        const exactFrame = msg.frame.slice();
        this.pending.set(msg.id, 'sql');
        try {
          this.worker.postMessage(
            { type: 'sql', id: msg.id, frame: exactFrame, cwd: msg.cwd, cap: clampedCap },
            [exactFrame.buffer],
          );
        } catch (error) {
          this.failFatal(`storage sql postMessage failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }

      case 'dispose': {
        if (!isValidRpcId(msg.id)) {
          this.failFatal('dispose requires a positive integer RPC id');
          return;
        }
        if (this.pending.has(msg.id)) {
          this.failFatal(`duplicate in-flight RPC id ${msg.id}`);
          return;
        }
        // Addendum A3.3: admit `dispose` at most once (only in STARTING or READY).
        if (this.disposeId !== null || (this._phase !== 'STARTING' && this._phase !== 'READY') || !this.worker) {
          this.rejectRpc(msg.id, 'InvalidStateError', `storage dispose rejected in phase ${this._phase}`);
          return;
        }
        this._phase = 'DISPOSING';
        this.disposeId = msg.id;
        this.pending.set(msg.id, 'dispose');
        try {
          this.worker.postMessage({ type: 'dispose', id: msg.id });
        } catch (error) {
          this.failFatal(`storage dispose postMessage failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      }

      default:
        this.failFatal(`unsupported storage relay message type ${JSON.stringify(type)}`);
    }
  }

  /** Idempotent unconditional cleanup: terminates worker, closes port, revokes blob URLs. */
  close(): void {
    if (this._phase === 'CLOSED' && this.cleanedUp) return;
    this._phase = 'CLOSED';
    this.pending.clear();
    this.pendingOps.length = 0;
    this.pendingOpsBytes = 0;
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.onmessageerror = null;
      try { this.worker.terminate(); } catch { /* ignore */ }
      this.worker = null;
    }
    this.guestPort.onmessage = null;
    this.guestPort.onmessageerror = null;
    try { this.guestPort.close(); } catch { /* ignore */ }
    if (!this.cleanedUp) {
      this.cleanedUp = true;
      try { this.onCleanup?.(); } catch { /* ignore */ }
    }
  }
}

/** Creates parent-origin Blob URLs (with rollback on failure) and spawns a `StorageRelay`. */
export function createHostStorageRelay(
  assets: AuthenticatedStorageAssets,
  guestPort: MessagePort,
  onViolation?: (reason: string) => void,
  limits?: StorageRelayLimits,
): StorageRelay {
  let workerBlobUrl: string | null = null;
  let sqliteBlobUrl: string | null = null;
  const revoke = () => {
    if (workerBlobUrl) { URL.revokeObjectURL(workerBlobUrl); workerBlobUrl = null; }
    if (sqliteBlobUrl) { URL.revokeObjectURL(sqliteBlobUrl); sqliteBlobUrl = null; }
  };
  try {
    workerBlobUrl = URL.createObjectURL(
      new Blob([assets.workerBytes as Uint8Array<ArrayBuffer>], { type: 'text/javascript' }),
    );
    sqliteBlobUrl = URL.createObjectURL(
      new Blob([assets.sqliteBytes as Uint8Array<ArrayBuffer>], { type: 'application/wasm' }),
    );
    const wUrl = workerBlobUrl;
    const sUrl = sqliteBlobUrl;
    return new StorageRelay({
      sqlite: { url: sUrl, sha256: assets.sqliteSha256 },
      createWorker: () => new Worker(wUrl, { type: 'module', name: 'titan-preview-storage' }),
      guestPort,
      onCleanup: revoke,
      onViolation,
      limits,
    });
  } catch (error) {
    revoke();
    throw error;
  }
}
