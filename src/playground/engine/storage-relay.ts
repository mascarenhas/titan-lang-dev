// Host-owned parent-origin SQLite storage relay for opaque `srcdoc` previews
// (Design R2 §2.5 & Addendum A3: P4D-3 / P4D-4).
//
// Why this exists: inside `<iframe sandbox="allow-scripts" srcdoc>`, Chromium
// blocks module `Worker(blobUrl)` and omits `crypto.subtle`, so Titan's
// `BrowserStorage` SQLite worker cannot run directly in the frame. Instead,
// the trusted parent page spawns the host-authenticated SDK
// `titan-storage-worker.mjs` with host-authenticated `titan-sqlite3-service.wasm`
// (never executing cached `Build.image.companions` JS or trusting guest URLs/
// digests), forces `mounts: []` (ephemeral in-memory only — zero OPFS access),
// validates every nested op tuple & effective ephemeral size budget before
// forwarding, correlates unique outstanding RPC IDs, and awaits graceful
// `dispose` acknowledgment before termination.

import type { AssetManager } from './assets.ts';

export const STORAGE_WORKER_ASSET = 'titan-storage-worker.mjs';
export const SQLITE_SERVICE_ASSET = 'titan-sqlite3-service.wasm';

/** Hard per-run ephemeral storage bounds enforced by the parent relay (Addendum A3). */
export const MAX_EPHEMERAL_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB per file
export const MAX_EPHEMERAL_TOTAL_BYTES = 32 * 1024 * 1024; // 32 MiB aggregate across files
export const MAX_EPHEMERAL_NODES = 4096;
export const MAX_OPS_PER_BATCH = 4096;
export const MAX_SINGLE_MESSAGE_BYTES = 8 * 1024 * 1024; // 8 MiB per message payload
export const MAX_SQL_FRAME_BYTES = 4 * 1024 * 1024; // 4 MiB per SQLite frame
export const MAX_INFLIGHT_RPCS = 64;
export const MAX_BASE_OPS = 256;
const MAX_FILENAME_CHARS = 255;
const MAX_SYMLINK_CHARS = 4096;
const MAX_CWD_CHARS = 4096;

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

const VALID_NODE_TYPES: Record<string, true> = {
  dir: true,
  file: true,
  symlink: true,
  character: true,
};

export type RelayPhase = 'IDLE' | 'STARTING' | 'READY' | 'DISPOSING' | 'CLOSED';

export interface AuthenticatedStorageAssets {
  workerBytes: Uint8Array;
  workerSha256: string;
  sqliteBytes: Uint8Array;
  sqliteSha256: string;
}

/**
 * Loads and authenticates the host SDK's `titan-storage-worker.mjs` and
 * `titan-sqlite3-service.wasm` against top-level manifest digests, evicting
 * ONLY the mismatched entry on digest failure (Addendum A1 & A3).
 */
export async function loadAuthenticatedStorageAssets(assets: AssetManager): Promise<AuthenticatedStorageAssets> {
  const { sdkStorageWorkerSha256, sdkSqliteSha256 } = assets.manifest;
  if (!sdkStorageWorkerSha256 || !sdkSqliteSha256) {
    throw new Error('playground manifest is missing SDK storage digests for SQLite preview');
  }
  const [workerBytes, workerSha256, sqliteBytes, sqliteSha256] = await Promise.all([
    assets.bytes(STORAGE_WORKER_ASSET),
    assets.sha256(STORAGE_WORKER_ASSET),
    assets.bytes(SQLITE_SERVICE_ASSET),
    assets.sha256(SQLITE_SERVICE_ASSET),
  ]);
  if (workerSha256 !== sdkStorageWorkerSha256) {
    await assets.evict(STORAGE_WORKER_ASSET);
    throw new Error(`${STORAGE_WORKER_ASSET} digest mismatch (${workerSha256} != ${sdkStorageWorkerSha256})`);
  }
  if (sqliteSha256 !== sdkSqliteSha256) {
    await assets.evict(SQLITE_SERVICE_ASSET);
    throw new Error(`${SQLITE_SERVICE_ASSET} digest mismatch (${sqliteSha256} != ${sdkSqliteSha256})`);
  }
  return { workerBytes, workerSha256, sqliteBytes, sqliteSha256 };
}

function isValidNodeId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isValidFilename(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_FILENAME_CHARS &&
    value !== '.' && value !== '..' && !value.includes('/') && !value.includes('\0');
}

function isValidTimestamp(value: unknown): boolean {
  if (value === null || value === undefined || typeof value === 'bigint') return true;
  return typeof value === 'number' && Number.isFinite(value);
}

interface TrackerSnapshot {
  fileSizes: Map<number, number>;
  linkCounts: Map<number, number>;
  held: Set<number>;
  nodeTypes: Map<number, string>;
  dirEntries: Map<number, Map<string, number>>;
  dead: Set<number>;
  totalBytes: number;
}

/**
 * Tracks effective ephemeral file sizes, directory entries, live names, and
 * open holds across guest ops and worker SQLite deltas, mirroring
 * `titan-storage-worker.mjs:applyOp` so `mounts: []` in-memory trees cannot
 * grow unboundedly or launder quota via bogus unlinks (Addendum A3).
 */
class EphemeralBudgetTracker {
  private readonly fileSizes = new Map<number, number>();
  private readonly linkCounts = new Map<number, number>();
  private readonly held = new Set<number>();
  private readonly nodeTypes = new Map<number, string>();
  private readonly dirEntries = new Map<number, Map<string, number>>();
  private readonly dead = new Set<number>();
  private totalBytes = 0;

  reset(rootId: number): void {
    this.fileSizes.clear();
    this.linkCounts.clear();
    this.held.clear();
    this.nodeTypes.clear();
    this.dirEntries.clear();
    this.dead.clear();
    this.nodeTypes.set(rootId, 'dir');
    this.dirEntries.set(rootId, new Map());
    this.totalBytes = 0;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get nodes(): number {
    return this.nodeTypes.size;
  }

  private maybeReclaim(nodeId: number): void {
    if ((this.linkCounts.get(nodeId) ?? 0) > 0 || this.held.has(nodeId)) return;
    const size = this.fileSizes.get(nodeId) ?? 0;
    if (size > 0) this.totalBytes = Math.max(0, this.totalBytes - size);
    this.fileSizes.delete(nodeId);
    this.linkCounts.delete(nodeId);
    this.nodeTypes.delete(nodeId);
    this.dirEntries.delete(nodeId);
    this.dead.delete(nodeId);
  }

  private dropNodeRef(nodeId: number): void {
    const type = this.nodeTypes.get(nodeId);
    if (type === undefined) return;
    if (type === 'dir') {
      this.dirEntries.delete(nodeId);
      this.nodeTypes.delete(nodeId);
      this.dead.delete(nodeId);
      return;
    }
    const next = Math.max(0, (this.linkCounts.get(nodeId) ?? 1) - 1);
    this.linkCounts.set(nodeId, next);
    if (next === 0) {
      this.dead.add(nodeId);
      this.maybeReclaim(nodeId);
    }
  }

  private unlinkEntry(parentId: number, name: string, nodeId: number): void {
    const parentMap = this.dirEntries.get(parentId);
    if (!parentMap || parentMap.get(name) !== nodeId) return;
    parentMap.delete(name);
    this.dropNodeRef(nodeId);
  }

  /**
   * Validates one op tuple against the released `titan-storage-worker.mjs`
   * schema and checks file/aggregate size budgets before committing any
   * tracker state. Returns an error string or `null` when valid.
   */
  validateAndApply(entry: unknown, limits: { maxFileBytes: number; maxTotalBytes: number; maxNodes: number }): string | null {
    if (!Array.isArray(entry) || entry.length < 2) return 'storage op must be a tuple';
    const kind = entry[0];
    if (typeof kind !== 'number' || !Number.isInteger(kind)) return 'storage op kind must be an integer';

    switch (kind) {
      case OP_CREATE: {
        if (entry.length !== 7) return 'create op must have 7 elements';
        const [, parentId, name, nodeId, nodeType, target, mtim] = entry;
        if (!isValidNodeId(parentId) || !isValidFilename(name) || !isValidNodeId(nodeId)) {
          return 'create op has invalid node id or filename';
        }
        if (typeof nodeType !== 'string' || !Object.hasOwn(VALID_NODE_TYPES, nodeType)) {
          return `create op has invalid node type ${String(nodeType)}`;
        }
        if (nodeType === 'symlink') {
          if (typeof target !== 'string' || target.length > MAX_SYMLINK_CHARS || target.includes('\0')) {
            return 'create op symlink target is invalid';
          }
        } else if (target !== null && target !== undefined) {
          return 'create op non-symlink target must be null';
        }
        if (!isValidTimestamp(mtim)) return 'create op timestamp is invalid';
        if (this.nodeTypes.get(parentId) !== 'dir') return null;
        const parentMap = this.dirEntries.get(parentId);
        if (!parentMap) return null;
        const knownType = this.nodeTypes.get(nodeId);
        const fresh = knownType === undefined || (this.dead.has(nodeId) && (this.linkCounts.get(nodeId) ?? 0) === 0);
        if (!fresh || parentMap.get(name) === nodeId) return null;
        if (knownType === undefined && this.nodeTypes.size >= limits.maxNodes) {
          return `ephemeral node limit (${limits.maxNodes}) exceeded`;
        }
        const existing = parentMap.get(name);
        if (existing !== undefined) this.unlinkEntry(parentId, name, existing);
        this.dead.delete(nodeId);
        if (knownType === undefined) {
          this.nodeTypes.set(nodeId, nodeType);
          if (nodeType === 'dir') {
            this.dirEntries.set(nodeId, new Map());
          } else {
            this.linkCounts.set(nodeId, 1);
            if (nodeType === 'file') this.fileSizes.set(nodeId, 0);
          }
        } else if (knownType !== 'dir') {
          this.linkCounts.set(nodeId, 1);
        }
        parentMap.set(name, nodeId);
        return null;
      }

      case OP_LINK: {
        if (entry.length !== 4) return 'link op must have 4 elements';
        const [, parentId, name, nodeId] = entry;
        if (!isValidNodeId(parentId) || !isValidFilename(name) || !isValidNodeId(nodeId)) {
          return 'link op has invalid node id or filename';
        }
        if (this.nodeTypes.get(parentId) !== 'dir') return null;
        const parentMap = this.dirEntries.get(parentId);
        const knownType = this.nodeTypes.get(nodeId);
        if (!parentMap || knownType === undefined || parentMap.get(name) === nodeId) return null;
        const existing = parentMap.get(name);
        if (existing !== undefined) this.unlinkEntry(parentId, name, existing);
        this.dead.delete(nodeId);
        parentMap.set(name, nodeId);
        if (knownType !== 'dir') {
          this.linkCounts.set(nodeId, (this.linkCounts.get(nodeId) ?? 0) + 1);
        }
        return null;
      }

      case OP_UNLINK: {
        if (entry.length !== 4) return 'unlink op must have 4 elements';
        const [, parentId, name, nodeId] = entry;
        if (!isValidNodeId(parentId) || !isValidFilename(name) || !isValidNodeId(nodeId)) {
          return 'unlink op has invalid node id or filename';
        }
        this.unlinkEntry(parentId, name, nodeId);
        return null;
      }

      case OP_RENAME: {
        if (entry.length !== 6) return 'rename op must have 6 elements';
        const [, fromId, fromName, toId, toName, nodeId] = entry;
        if (!isValidNodeId(fromId) || !isValidFilename(fromName) ||
            !isValidNodeId(toId) || !isValidFilename(toName) || !isValidNodeId(nodeId)) {
          return 'rename op has invalid node id or filename';
        }
        if (this.nodeTypes.get(toId) !== 'dir' || !this.nodeTypes.has(nodeId)) return null;
        const fromMap = this.dirEntries.get(fromId);
        const toMap = this.dirEntries.get(toId);
        if (!fromMap || !toMap || fromMap.get(fromName) !== nodeId) return null;
        const replaced = toMap.get(toName);
        fromMap.delete(fromName);
        toMap.set(toName, nodeId);
        if (replaced !== undefined && replaced !== nodeId) this.dropNodeRef(replaced);
        return null;
      }

      case OP_WRITE: {
        if (entry.length !== 4) return 'write op must have 4 elements';
        const [, nodeId, offset, data] = entry;
        if (!isValidNodeId(nodeId)) return 'write op has invalid node id';
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > limits.maxFileBytes) {
          return 'write op offset is out of range';
        }
        if (!(data instanceof Uint8Array)) return 'write op data must be a Uint8Array';
        if (data.byteLength > limits.maxFileBytes || offset > limits.maxFileBytes - data.byteLength) {
          return `write op extent exceeds per-file limit (${limits.maxFileBytes} bytes)`;
        }
        if (this.nodeTypes.get(nodeId) !== 'file') return null;
        const end = offset + data.byteLength;
        const prev = this.fileSizes.get(nodeId) ?? 0;
        if (end > prev) {
          const growth = end - prev;
          if (this.totalBytes + growth > limits.maxTotalBytes) {
            return `ephemeral storage limit (${limits.maxTotalBytes} bytes) exceeded`;
          }
          this.fileSizes.set(nodeId, end);
          this.totalBytes += growth;
        }
        return null;
      }

      case OP_RESIZE: {
        if (entry.length !== 3) return 'resize op must have 3 elements';
        const [, nodeId, newSize] = entry;
        if (!isValidNodeId(nodeId)) return 'resize op has invalid node id';
        if (typeof newSize !== 'number' || !Number.isSafeInteger(newSize) || newSize < 0 || newSize > limits.maxFileBytes) {
          return `resize op size exceeds per-file limit (${limits.maxFileBytes} bytes)`;
        }
        if (this.nodeTypes.get(nodeId) !== 'file') return null;
        const prev = this.fileSizes.get(nodeId) ?? 0;
        const delta = newSize - prev;
        if (delta > 0 && this.totalBytes + delta > limits.maxTotalBytes) {
          return `ephemeral storage limit (${limits.maxTotalBytes} bytes) exceeded`;
        }
        this.fileSizes.set(nodeId, newSize);
        this.totalBytes = Math.max(0, this.totalBytes + delta);
        return null;
      }

      case OP_TIMES: {
        if (entry.length !== 4) return 'times op must have 4 elements';
        const [, nodeId, atim, mtim] = entry;
        if (!isValidNodeId(nodeId) || !isValidTimestamp(atim) || !isValidTimestamp(mtim)) {
          return 'times op has invalid node id or timestamp';
        }
        return null;
      }

      case OP_SYNC: {
        if (entry.length !== 2 || !isValidNodeId(entry[1])) return 'sync op must be [8, nodeId]';
        return null;
      }

      case OP_HOLD: {
        if (entry.length !== 2 || !isValidNodeId(entry[1])) return 'hold op must be [9, nodeId]';
        if (this.nodeTypes.get(entry[1]) === 'file') this.held.add(entry[1]);
        return null;
      }

      case OP_RELEASE: {
        if (entry.length !== 2 || !isValidNodeId(entry[1])) return 'release op must be [10, nodeId]';
        if (this.held.delete(entry[1])) this.maybeReclaim(entry[1]);
        return null;
      }

      default:
        return `unsupported storage op kind ${kind}`;
    }
  }

  /** Mirrors worker-originated SQLite deltas into the tracker so aggregate accounting stays accurate. */
  recordWorkerDeltas(deltas: unknown): void {
    if (!Array.isArray(deltas)) return;
    const unlimited = {
      maxFileBytes: Number.MAX_SAFE_INTEGER,
      maxTotalBytes: Number.MAX_SAFE_INTEGER,
      maxNodes: Number.MAX_SAFE_INTEGER,
    };
    for (const entry of deltas) {
      this.validateAndApply(entry, unlimited);
    }
  }

  snapshot(): TrackerSnapshot {
    const dirEntries = new Map<number, Map<string, number>>();
    for (const [dirId, map] of this.dirEntries) dirEntries.set(dirId, new Map(map));
    return {
      fileSizes: new Map(this.fileSizes),
      linkCounts: new Map(this.linkCounts),
      held: new Set(this.held),
      nodeTypes: new Map(this.nodeTypes),
      dirEntries,
      dead: new Set(this.dead),
      totalBytes: this.totalBytes,
    };
  }

  restore(snap: TrackerSnapshot): void {
    this.fileSizes.clear();
    for (const [k, v] of snap.fileSizes) this.fileSizes.set(k, v);
    this.linkCounts.clear();
    for (const [k, v] of snap.linkCounts) this.linkCounts.set(k, v);
    this.held.clear();
    for (const k of snap.held) this.held.add(k);
    this.nodeTypes.clear();
    for (const [k, v] of snap.nodeTypes) this.nodeTypes.set(k, v);
    this.dirEntries.clear();
    for (const [dirId, map] of snap.dirEntries) this.dirEntries.set(dirId, new Map(map));
    this.dead.clear();
    for (const k of snap.dead) this.dead.add(k);
    this.totalBytes = snap.totalBytes;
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
  maxOpsPerBatch?: number;
  maxMessageBytes?: number;
  maxSqlFrameBytes?: number;
  maxInflightRpcs?: number;
}

export interface StorageRelayOptions {
  /** Host-authenticated sqlite3 service URL + digest injected on `init` (guest values are ignored). */
  sqlite: { url: string; sha256: string };
  /** Creates the parent-origin `Worker` from host-authenticated SDK bytes. */
  createWorker: () => RelayWorkerLike;
  /** Private guest-facing port (parent end of `MessageChannel`). */
  guestPort: RelayGuestPortLike;
  /** Optional cleanup hook invoked once on terminal close (e.g. revoking host blob URLs). */
  onCleanup?: () => void;
  /** Optional observer for protocol violations / terminal errors. */
  onViolation?: (reason: string) => void;
  limits?: StorageRelayLimits;
}

function makeErrorPayload(name: string, message: string): { name: string; message: string } {
  return { name, message };
}

function payloadBytesOfOps(ops: readonly unknown[]): number {
  let bytes = 0;
  for (const entry of ops) {
    if (!Array.isArray(entry)) continue;
    if (entry[0] === OP_WRITE && entry[3] instanceof Uint8Array) bytes += entry[3].byteLength;
    else if (entry[0] === OP_CREATE && typeof entry[2] === 'string') {
      bytes += entry[2].length + (typeof entry[5] === 'string' ? entry[5].length : 0);
    } else if (entry[0] === OP_RENAME && typeof entry[2] === 'string' && typeof entry[4] === 'string') {
      bytes += entry[2].length + entry[4].length;
    } else {
      bytes += 64;
    }
  }
  return bytes;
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
  private readonly budget = new EphemeralBudgetTracker();
  private disposeId: number | null = null;
  private disposedAck = false;
  private cleanedUp = false;
  private readonly disposeWaiters: Array<() => void> = [];

  constructor(options: StorageRelayOptions) {
    this.sqlite = { url: options.sqlite.url, sha256: options.sqlite.sha256 };
    this.createWorker = options.createWorker;
    this.guestPort = options.guestPort;
    this.onCleanup = options.onCleanup;
    this.onViolation = options.onViolation;
    this.limits = {
      maxFileBytes: options.limits?.maxFileBytes ?? MAX_EPHEMERAL_FILE_BYTES,
      maxTotalBytes: options.limits?.maxTotalBytes ?? MAX_EPHEMERAL_TOTAL_BYTES,
      maxNodes: options.limits?.maxNodes ?? MAX_EPHEMERAL_NODES,
      maxOpsPerBatch: options.limits?.maxOpsPerBatch ?? MAX_OPS_PER_BATCH,
      maxMessageBytes: options.limits?.maxMessageBytes ?? MAX_SINGLE_MESSAGE_BYTES,
      maxSqlFrameBytes: options.limits?.maxSqlFrameBytes ?? MAX_SQL_FRAME_BYTES,
      maxInflightRpcs: options.limits?.maxInflightRpcs ?? MAX_INFLIGHT_RPCS,
    };
    this.guestPort.onmessage = event => this.onGuestMessage(event.data);
    this.guestPort.onmessageerror = () => this.failFatal('unreadable guest storage message');
  }

  get phase(): RelayPhase {
    return this._phase;
  }

  get inflightCount(): number {
    return this.pending.size;
  }

  get ephemeralBytes(): number {
    return this.budget.bytes;
  }

  get disposeAcknowledged(): boolean {
    return this.disposedAck;
  }

  /** Resolves when a graceful `dispose` ack has been forwarded or the relay closes. */
  waitForDispose(): Promise<void> {
    if (this.disposedAck || this._phase === 'CLOSED') return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.disposeWaiters.push(resolve);
    return promise;
  }
  private notifyDisposeWaiters(): void {
    while (this.disposeWaiters.length > 0) this.disposeWaiters.pop()?.();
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

  private ensureWorker(): RelayWorkerLike {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    worker.onmessage = event => this.onWorkerMessage(event.data);
    worker.onerror = event => this.failFatal(event.message || 'parent storage worker failed');
    worker.onmessageerror = () => this.failFatal('parent storage worker sent an unreadable message');
    this.worker = worker;
    return worker;
  }

  private onWorkerMessage(data: unknown): void {
    if (this._phase === 'CLOSED') return;
    if (!data || typeof data !== 'object') {
      this.failFatal('parent storage worker sent a malformed reply');
      return;
    }
    const msg = data as Record<string, unknown>;
    if (msg.type === 'fatal') {
      try { this.guestPort.postMessage(msg); } catch { /* ignore */ }
      this.close();
      return;
    }
    if (msg.type === 'ack') {
      try { this.guestPort.postMessage(msg); } catch { /* ignore */ }
      return;
    }
    if (msg.type === 'reply') {
      const id = msg.id;
      if (typeof id !== 'number' || !this.pending.has(id)) {
        // Drop unknown / stale replies rather than routing unauthenticated RPC IDs.
        return;
      }
      const kind = this.pending.get(id)!;
      this.pending.delete(id);

      if (kind === 'init') {
        // Addendum A3 / P4D-4: NEVER transition back to READY if already DISPOSING or CLOSED.
        if (this._phase === 'STARTING') {
          if (msg.error) {
            try { this.guestPort.postMessage(msg); } catch { /* ignore */ }
            this.close();
            return;
          }
          this._phase = 'READY';
        } else if (this._phase === 'DISPOSING') {
          // Late init reply after dispose started: forward reply but stay DISPOSING.
          try { this.guestPort.postMessage(msg); } catch { /* ignore */ }
          return;
        }
      } else if (kind === 'sql' && !msg.error && msg.value && typeof msg.value === 'object') {
        const val = msg.value as Record<string, unknown>;
        this.budget.recordWorkerDeltas(val.deltas);
        if (this.budget.bytes > this.limits.maxTotalBytes) {
          this.failFatal(`SQLite ephemeral storage limit (${this.limits.maxTotalBytes} bytes) exceeded`);
          return;
        }
      } else if (kind === 'dispose' && id === this.disposeId) {
        this.disposedAck = true;
        try { this.guestPort.postMessage(msg); } catch { /* ignore */ }
        this.notifyDisposeWaiters();
        this.close();
        return;
      }

      const transfer: Transferable[] = [];
      if (kind === 'sql' && !msg.error && msg.value && typeof msg.value === 'object') {
        const val = msg.value as Record<string, unknown>;
        const seenBuffers = new Set<ArrayBuffer>();
        const addTransfer = (view: unknown) => {
          if (view instanceof Uint8Array && view.buffer instanceof ArrayBuffer && !seenBuffers.has(view.buffer)) {
            seenBuffers.add(view.buffer);
            transfer.push(view.buffer);
          }
        };
        addTransfer(val.frame);
        if (Array.isArray(val.deltas)) {
          for (const entry of val.deltas) {
            if (Array.isArray(entry) && entry[0] === OP_WRITE) addTransfer(entry[3]);
          }
        }
      }
      try {
        this.guestPort.postMessage(msg, transfer);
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
    if (type === 'ops') {
      this.handleOps(msg);
      return;
    }
    if (type !== 'init' && type !== 'sync' && type !== 'sql' && type !== 'dispose') {
      this.failFatal(`unsupported storage command ${String(type)}`);
      return;
    }

    const id = msg.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
      this.failFatal(`storage ${type} command requires a positive safe integer id`);
      return;
    }
    if (this.pending.has(id)) {
      // Do NOT overwrite or disturb the live outstanding request; fail cleanly.
      this.failFatal(`duplicate in-flight storage RPC id ${id}`);
      return;
    }
    if (this.pending.size >= this.limits.maxInflightRpcs) {
      this.rejectRpc(id, 'RangeError', `in-flight storage RPC limit (${this.limits.maxInflightRpcs}) exceeded`);
      return;
    }

    if (type === 'init') {
      this.handleInit(id, msg);
    } else if (type === 'dispose') {
      this.handleDispose(id);
    } else if (type === 'sync') {
      this.handleSync(id, msg);
    } else {
      this.handleSql(id, msg);
    }
  }

  private handleInit(id: number, msg: Record<string, unknown>): void {
    if (this._phase !== 'IDLE') {
      this.rejectRpc(id, 'Error', `storage init rejected in phase ${this._phase}`);
      return;
    }
    const root = msg.root;
    if (!isValidNodeId(root)) {
      this.rejectRpc(id, 'TypeError', 'storage init root must be a positive safe integer');
      return;
    }
    const base = msg.base;
    if (!Array.isArray(base) || base.length > MAX_BASE_OPS) {
      this.rejectRpc(id, 'RangeError', `storage init base must have at most ${MAX_BASE_OPS} entries`);
      return;
    }
    const mounts = msg.mounts;
    if (!Array.isArray(mounts) || mounts.length > 0) {
      this.rejectRpc(id, 'SecurityError', 'durable or custom VFS mounts are forbidden in playground preview');
      return;
    }
    const rawLimit = msg.limit;
    if (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 0) {
      this.rejectRpc(id, 'TypeError', 'storage init limit must be a non-negative safe integer');
      return;
    }
    if (payloadBytesOfOps(base) > this.limits.maxMessageBytes) {
      this.rejectRpc(id, 'RangeError', 'storage init payload exceeds message size limit');
      return;
    }
    this.budget.reset(root);
    for (const entry of base) {
      const err = this.budget.validateAndApply(entry, this.limits);
      if (err) {
        this.rejectRpc(id, 'RangeError', `storage init base rejected: ${err}`);
        return;
      }
    }
    this._phase = 'STARTING';
    this.pending.set(id, 'init');
    const sanitized = {
      type: 'init',
      id,
      root,
      base,
      mounts: [],
      limit: Math.min(rawLimit, this.limits.maxTotalBytes),
      sqlite: { url: this.sqlite.url, sha256: this.sqlite.sha256 },
    };
    try {
      this.ensureWorker().postMessage(sanitized);
    } catch (error) {
      this.pending.delete(id);
      this.failFatal(`failed to start parent storage worker: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private handleOps(msg: Record<string, unknown>): void {
    if (this._phase !== 'STARTING' && this._phase !== 'READY') {
      this.failFatal(`storage ops rejected in phase ${this._phase}`);
      return;
    }
    const ops = msg.ops;
    if (!Array.isArray(ops) || ops.length > this.limits.maxOpsPerBatch) {
      this.failFatal(`storage ops batch must have at most ${this.limits.maxOpsPerBatch} entries`);
      return;
    }
    if (payloadBytesOfOps(ops) > this.limits.maxMessageBytes) {
      this.failFatal(`storage ops payload exceeds ${this.limits.maxMessageBytes} bytes`);
      return;
    }
    const snap = this.budget.snapshot();
    for (const entry of ops) {
      const err = this.budget.validateAndApply(entry, this.limits);
      if (err) {
        this.budget.restore(snap);
        this.failFatal(`storage ops rejected: ${err}`);
        return;
      }
    }
    try {
      this.ensureWorker().postMessage({ type: 'ops', ops });
    } catch (error) {
      this.budget.restore(snap);
      this.failFatal(`failed to forward storage ops: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private handleSync(id: number, msg: Record<string, unknown>): void {
    if (this._phase !== 'READY') {
      this.rejectRpc(id, 'Error', `storage sync rejected in phase ${this._phase}`);
      return;
    }
    const node = msg.node;
    if (node !== undefined && !isValidNodeId(node)) {
      this.rejectRpc(id, 'TypeError', 'storage sync node must be undefined or a positive safe integer');
      return;
    }
    this.pending.set(id, 'sync');
    try {
      this.ensureWorker().postMessage({ type: 'sync', id, node });
    } catch (error) {
      this.pending.delete(id);
      this.failFatal(`failed to forward storage sync: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private handleSql(id: number, msg: Record<string, unknown>): void {
    if (this._phase !== 'READY') {
      this.rejectRpc(id, 'Error', `storage sql rejected in phase ${this._phase}`);
      return;
    }
    const frame = msg.frame;
    if (!(frame instanceof Uint8Array) || frame.byteLength === 0 || frame.byteLength > this.limits.maxSqlFrameBytes) {
      this.rejectRpc(id, 'RangeError', `storage sql frame must be 1..${this.limits.maxSqlFrameBytes} bytes`);
      return;
    }
    const cwd = msg.cwd;
    if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length > MAX_CWD_CHARS || !cwd.startsWith('/') || cwd.includes('\0'))) {
      this.rejectRpc(id, 'TypeError', 'storage sql cwd must be a valid absolute path');
      return;
    }
    const cap = msg.cap;
    if (typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap < 0) {
      this.rejectRpc(id, 'TypeError', 'storage sql cap must be a non-negative safe integer');
      return;
    }
    const owned = frame.byteOffset === 0 && frame.byteLength === frame.buffer.byteLength ? frame : frame.slice();
    this.pending.set(id, 'sql');
    try {
      this.ensureWorker().postMessage(
        { type: 'sql', id, frame: owned, cwd, cap: Math.min(cap, this.limits.maxTotalBytes) },
        [owned.buffer],
      );
    } catch (error) {
      this.pending.delete(id);
      this.failFatal(`failed to forward storage sql: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private handleDispose(id: number): void {
    if (this._phase === 'DISPOSING' || this.disposeId !== null) {
      this.rejectRpc(id, 'Error', 'storage dispose already in progress');
      return;
    }
    if (this._phase === 'IDLE') {
      // Dispose before init: acknowledge cleanly and close without spawning a worker.
      this._phase = 'CLOSED';
      this.disposedAck = true;
      try {
        this.guestPort.postMessage({ type: 'reply', id, value: undefined, unflushed: false });
      } catch { /* ignore */ }
      this.close();
      return;
    }
    this._phase = 'DISPOSING';
    this.disposeId = id;
    this.pending.set(id, 'dispose');
    try {
      this.ensureWorker().postMessage({ type: 'dispose', id });
    } catch (error) {
      this.pending.delete(id);
      this.failFatal(`failed to forward storage dispose: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Idempotent terminal teardown: terminates parent Worker, closes port, runs cleanup once. */
  close(): void {
    if (this._phase === 'CLOSED' && this.cleanedUp) return;
    this._phase = 'CLOSED';
    this.pending.clear();
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      try { worker.terminate(); } catch { /* ignore */ }
    }
    this.guestPort.onmessage = null;
    if (this.guestPort.onmessageerror) this.guestPort.onmessageerror = null;
    try { this.guestPort.close(); } catch { /* ignore */ }
    this.notifyDisposeWaiters();
    if (!this.cleanedUp) {
      this.cleanedUp = true;
      try { this.onCleanup?.(); } catch { /* ignore */ }
    }
  }
}

/** Creates a parent-origin `StorageRelay` backed by host-authenticated SDK bytes. */
export function createHostStorageRelay(
  auth: AuthenticatedStorageAssets,
  guestPort: RelayGuestPortLike,
  onViolation?: (reason: string) => void,
): StorageRelay {
  const workerUrl = URL.createObjectURL(new Blob([auth.workerBytes as Uint8Array<ArrayBuffer>], { type: 'text/javascript' }));
  const sqliteUrl = URL.createObjectURL(new Blob([auth.sqliteBytes as Uint8Array<ArrayBuffer>], { type: 'application/wasm' }));
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    URL.revokeObjectURL(workerUrl);
    URL.revokeObjectURL(sqliteUrl);
  };
  try {
    return new StorageRelay({
      sqlite: { url: sqliteUrl, sha256: auth.sqliteSha256 },
      createWorker: () => new Worker(workerUrl, { type: 'module', name: 'titan-storage-relay' }),
      guestPort,
      onCleanup: cleanup,
      onViolation,
    });
  } catch (error) {
    cleanup();
    throw error;
  }
}
