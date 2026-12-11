// Persistent IndexedDB build cache for compiled `.o` unit objects and linked
// `Build` images, scoped to the active playground asset `version`.
//
// All operations fail open: when IndexedDB is unavailable (Node, restricted
// private windows) or quota is tight, the compiler Worker keeps working with
// its in-memory caches alone.
import type { Build, Section } from '../types.ts';
import { isValidBuildProviders, isValidGeneratedBindings } from './paths.ts';

const DB_NAME = 'titan-playground-builds-v1';
const DB_VERSION = 1;
const OBJECTS_STORE = 'objects';
const BUILDS_META_STORE = 'builds_meta';
const BUILDS_STORE = 'builds';
const USED_INDEX = 'by_used';

const MAX_OBJECTS = 96;
const MAX_BUILDS = 8;

export interface CachedBuild {
  units: string[];
  build: Build;
}

export interface BuildStore {
  getObject(key: string): Promise<Uint8Array | undefined>;
  putObject(key: string, bytes: Uint8Array): Promise<void>;
  getBuild(identity: string): Promise<CachedBuild | undefined>;
  putBuild(identity: string, entry: CachedBuild): Promise<void>;
  clear(): Promise<void>;
}

interface StoredObject {
  key: string;
  version: string;
  usedAt: number;
  bytes: Uint8Array;
}

interface StoredBuildMeta {
  identity: string;
  version: string;
  usedAt: number;
}

interface StoredBuild {
  identity: string;
  version: string;
  units: string[];
  build: Build;
}

const NOOP_STORE: BuildStore = {
  async getObject() { return undefined; },
  async putObject() {},
  async getBuild() { return undefined; },
  async putBuild() {},
  async clear() {},
};

function requestPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function isQuotaError(error: unknown): boolean {
  return error instanceof DOMException && (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED');
}

function isValidStoredBuild(value: unknown, version: string): value is StoredBuild {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.version !== version) return false;
  if (!Array.isArray(record.units) || !record.units.every(u => typeof u === 'string')) return false;
  const build = record.build as Record<string, unknown> | undefined;
  if (!build || typeof build !== 'object' || !Array.isArray(build.reused) || !Array.isArray(build.sections)) return false;
  if (!build.sections.every(s => Boolean(s) && typeof s === 'object' && typeof (s as Section).name === 'string' && typeof (s as Section).bytes === 'number')) {
    return false;
  }
  const image = build.image as Record<string, unknown> | undefined;
  if (!image || typeof image !== 'object') return false;
  if (typeof image.mjs !== 'string' || typeof image.map !== 'string') return false;
  if (!(image.wasm instanceof Uint8Array) || !(image.trace instanceof Uint8Array)) return false;
  const caps = image.capabilities as Record<string, unknown> | undefined;
  if (!caps || typeof caps !== 'object') return false;
  if (caps.storage !== null && caps.storage !== 'vfs' && caps.storage !== 'sql') return false;
  if (typeof caps.process !== 'boolean' || typeof caps.threads !== 'boolean') return false;
  if (!image.companions || typeof image.companions !== 'object') return false;
  for (const bytes of Object.values(image.companions as Record<string, unknown>)) {
    if (!(bytes instanceof Uint8Array)) return false;
  }
  if (build.generatedBindings !== undefined && build.generatedBindings !== null) {
    if (!isValidGeneratedBindings(build.generatedBindings, true)) return false;
  }
  if (!isValidBuildProviders(build.providers)) return false;
  if (build.cuiHud !== undefined && typeof build.cuiHud !== 'boolean') return false;
  if (build.gpuWebgl !== undefined && typeof build.gpuWebgl !== 'boolean') return false;
  return true;
}

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(OBJECTS_STORE)) {
        const objects = db.createObjectStore(OBJECTS_STORE, { keyPath: 'key' });
        objects.createIndex(USED_INDEX, 'usedAt');
      }
      if (!db.objectStoreNames.contains(BUILDS_META_STORE)) {
        const meta = db.createObjectStore(BUILDS_META_STORE, { keyPath: 'identity' });
        meta.createIndex(USED_INDEX, 'usedAt');
      }
      if (!db.objectStoreNames.contains(BUILDS_STORE)) {
        db.createObjectStore(BUILDS_STORE, { keyPath: 'identity' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

async function pruneOldVersions(db: IDBDatabase, version: string): Promise<void> {
  try {
    const tx = db.transaction([OBJECTS_STORE, BUILDS_META_STORE, BUILDS_STORE], 'readwrite');
    for (const storeName of [OBJECTS_STORE, BUILDS_META_STORE, BUILDS_STORE]) {
      const store = tx.objectStore(storeName);
      await new Promise<void>((resolve, reject) => {
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) { resolve(); return; }
          const rec = cursor.value as { version?: string } | undefined;
          if (rec?.version !== version) cursor.delete();
          cursor.continue();
        };
        cursorReq.onerror = () => reject(cursorReq.error ?? new Error('cursor failed'));
      });
    }
    await transactionDone(tx);
  } catch {
    // Best-effort cleanup of prior playground versions.
  }
}

async function trimLruObjects(db: IDBDatabase, maxEntries: number): Promise<void> {
  const tx = db.transaction(OBJECTS_STORE, 'readwrite');
  const store = tx.objectStore(OBJECTS_STORE);
  const count = await requestPromise(store.count());
  let excess = count - maxEntries;
  if (excess > 0) {
    const index = store.index(USED_INDEX);
    await new Promise<void>((resolve, reject) => {
      const req = index.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor || excess <= 0) { resolve(); return; }
        cursor.delete();
        excess--;
        cursor.continue();
      };
      req.onerror = () => reject(req.error ?? new Error('trim objects failed'));
    });
  }
  await transactionDone(tx);
}

async function trimLruBuilds(db: IDBDatabase, maxEntries: number, keepIdentity?: string): Promise<void> {
  const tx = db.transaction([BUILDS_META_STORE, BUILDS_STORE], 'readwrite');
  const metaStore = tx.objectStore(BUILDS_META_STORE);
  const buildStore = tx.objectStore(BUILDS_STORE);
  const count = await requestPromise(metaStore.count());
  let excess = count - maxEntries;
  if (excess > 0) {
    const index = metaStore.index(USED_INDEX);
    await new Promise<void>((resolve, reject) => {
      const req = index.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor || excess <= 0) { resolve(); return; }
        const identity = String(cursor.primaryKey);
        if (identity !== keepIdentity) {
          cursor.delete();
          buildStore.delete(identity);
          excess--;
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error ?? new Error('trim builds failed'));
    });
  }
  await transactionDone(tx);
}

/** Opens the persistent version-scoped IndexedDB build store (or a no-op fallback). */
export function openBuildStore(version: string): BuildStore {
  if (typeof indexedDB === 'undefined') return NOOP_STORE;
  const dbPromise = openDatabase().then(async db => {
    if (db) void pruneOldVersions(db, version);
    return db;
  });

  return {
    async getObject(key) {
      const db = await dbPromise;
      if (!db) return undefined;
      try {
        const tx = db.transaction(OBJECTS_STORE, 'readonly');
        const record = await requestPromise(tx.objectStore(OBJECTS_STORE).get(key)) as StoredObject | undefined;
        if (!record) return undefined;
        if (record.version !== version || !(record.bytes instanceof Uint8Array)) {
          const del = db.transaction(OBJECTS_STORE, 'readwrite');
          del.objectStore(OBJECTS_STORE).delete(key);
          await transactionDone(del).catch(() => {});
          return undefined;
        }
        return record.bytes;
      } catch {
        return undefined;
      }
    },

    async putObject(key, bytes) {
      const db = await dbPromise;
      if (!db) return;
      const write = async () => {
        const tx = db.transaction(OBJECTS_STORE, 'readwrite');
        const record: StoredObject = { key, version, usedAt: Date.now(), bytes };
        tx.objectStore(OBJECTS_STORE).put(record);
        await transactionDone(tx);
      };
      try {
        await write();
        await trimLruObjects(db, MAX_OBJECTS);
      } catch (error) {
        if (isQuotaError(error)) {
          try {
            await trimLruBuilds(db, Math.max(1, Math.floor(MAX_BUILDS / 2)));
            await trimLruObjects(db, Math.floor(MAX_OBJECTS / 2));
            await write();
          } catch {
            // Leave in memory only when storage quota is exhausted.
          }
        }
      }
    },

    async getBuild(identity) {
      const db = await dbPromise;
      if (!db) return undefined;
      try {
        const tx = db.transaction(BUILDS_STORE, 'readonly');
        const record = await requestPromise(tx.objectStore(BUILDS_STORE).get(identity));
        if (!record) return undefined;
        if (!isValidStoredBuild(record, version)) {
          const del = db.transaction([BUILDS_META_STORE, BUILDS_STORE], 'readwrite');
          del.objectStore(BUILDS_META_STORE).delete(identity);
          del.objectStore(BUILDS_STORE).delete(identity);
          await transactionDone(del).catch(() => {});
          return undefined;
        }
        // Touch only the tiny metadata row so LRU stays fresh without rewriting the ~25 MiB image.
        try {
          const metaTx = db.transaction(BUILDS_META_STORE, 'readwrite');
          const meta: StoredBuildMeta = { identity, version, usedAt: Date.now() };
          metaTx.objectStore(BUILDS_META_STORE).put(meta);
          await transactionDone(metaTx);
        } catch {
          // LRU refresh is optional.
        }
        return { units: record.units, build: record.build };
      } catch {
        return undefined;
      }
    },

    async putBuild(identity, entry) {
      const db = await dbPromise;
      if (!db) return;
      const write = async () => {
        const tx = db.transaction([BUILDS_META_STORE, BUILDS_STORE], 'readwrite');
        const meta: StoredBuildMeta = { identity, version, usedAt: Date.now() };
        const stored: StoredBuild = { identity, version, units: [...entry.units], build: entry.build };
        tx.objectStore(BUILDS_META_STORE).put(meta);
        tx.objectStore(BUILDS_STORE).put(stored);
        await transactionDone(tx);
      };
      try {
        await write();
        await trimLruBuilds(db, MAX_BUILDS, identity);
      } catch (error) {
        if (isQuotaError(error)) {
          try {
            await trimLruBuilds(db, 1, identity);
            await write();
          } catch {
            // Keep in memory only when storage quota is exhausted.
          }
        }
      }
    },

    async clear() {
      const db = await dbPromise;
      if (!db) return;
      try {
        const tx = db.transaction([OBJECTS_STORE, BUILDS_META_STORE, BUILDS_STORE], 'readwrite');
        tx.objectStore(OBJECTS_STORE).clear();
        tx.objectStore(BUILDS_META_STORE).clear();
        tx.objectStore(BUILDS_STORE).clear();
        await transactionDone(tx);
      } catch {
        // Ignore clear errors when storage is blocked.
      }
    },
  };
}

/** Wipes all persisted objects and linked builds across versions. */
export async function clearBuildStore(): Promise<void> {
  const db = await openDatabase();
  if (!db) return;
  try {
    const tx = db.transaction([OBJECTS_STORE, BUILDS_META_STORE, BUILDS_STORE], 'readwrite');
    tx.objectStore(OBJECTS_STORE).clear();
    tx.objectStore(BUILDS_META_STORE).clear();
    tx.objectStore(BUILDS_STORE).clear();
    await transactionDone(tx);
  } catch {
    // Best-effort clear.
  } finally {
    db.close();
  }
}
