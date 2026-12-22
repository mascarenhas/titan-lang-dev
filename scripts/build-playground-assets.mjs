#!/usr/bin/env node
// Packs one versioned playground asset set:
//
//   node scripts/build-playground-assets.mjs --titan-bundle <PLAYGROUND_OUT>
//     --titan-revision <sha> --wasm-opt <dir>
//     --out <staged-dir> [--version <id>] [--preview]
//     [--site-manifest public/play/playground-assets.json] [--measure]
//
// writes `<out>/<version>/<path>` for every manifest row, the immutable
// `<out>/<version>/playground-assets.json`, and the byte-identical pointer
// `<out>/playground-assets.json` (and `--site-manifest`, when given). When
// `--version` is omitted, reads `playground.version` from `sources.json`
// (appending `-preview-<hex>` when `--preview` is set).
//   node scripts/build-playground-assets.mjs serve --dir <staged-dir> [--port 4174]
//
// serves a staged set at `http://127.0.0.1:<port>/playground/` with the CORS
// and media types of the CDN, for `PUBLIC_PLAYGROUND_CDN_BASE` in local work.

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';
import {
  Builder, loadProviderCatalog, openCompiler, RUNTIME_INPUTS, Toolchain, ToolchainError, verifyEmittedProviders,
} from '../src/playground/engine/toolchain.ts';
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function canonicalGzip(bytes) {
  const gz = new Uint8Array(zlib.gzipSync(bytes, { level: 9 }));
  gz[4] = 0; gz[5] = 0; gz[6] = 0; gz[7] = 0; gz[9] = 0xff;
  return gz;
}
// Fail-closed anchors for adapting the released `titan-storage-worker.mjs` into
// the host-owned playground relay worker `titan-storage-relay-worker.mjs`
// (`P4C-1`, `P4C-2`): keeps `titan-storage-worker.mjs` untouched for standalone
// ZIPs while enforcing authoritative pre-allocation file/total/node/dirent
// limits inside the relay worker's `StorageBackend` for both `ops` and `sql`.
const RELAY_WORKER_STORAGE_HEAD = `class StorageBackend {
  constructor(fileSystem, limit) {
    this.memory = fileSystem.backend;
    this.nodes = new Map();
    this.mounts = new WeakMap();
    this.pinned = new WeakSet();
    this.open = new Map();
    this.remote = new Map();
    this.dead = new Map();
    this.unnamed = [];
    this.journal = null;
    this.recorded = undefined;
    this.unflushed = null;
    this.limit = limit;
    this.allowance = undefined;
    this.resident = 0;
    this.batch = false;
    this.undoable = false;
    this.undos = new WeakMap();
    this.current = undefined;
    this.index(fileSystem.lookup('/'));
  }

  // Adds \`node\` and its subtree, as part of \`mount\` ({root, backend, durable}).
  index(node, mount) {
    this.nodes.set(idOf(node), node);
    if (mount) this.mounts.set(node, mount);
    this.resident += this.bytes(node);
    if (node.type === 'dir') for (const name in node.entries) this.index(node.entries[name], mount);
  }`;
const PLAYGROUND_RELAY_STORAGE_HEAD = `class StorageBackend {
  constructor(fileSystem, limit, relayLimits) {
    this.memory = fileSystem.backend;
    this.nodes = new Map();
    this.mounts = new WeakMap();
    this.pinned = new WeakSet();
    this.open = new Map();
    this.remote = new Map();
    this.dead = new Map();
    this.unnamed = [];
    this.journal = null;
    this.recorded = undefined;
    this.unflushed = null;
    this.limit = limit;
    this.maxFileBytes = relayLimits.maxFileBytes;
    this.maxNodes = relayLimits.maxNodes;
    this.maxDirEntries = relayLimits.maxDirEntries;
    this.dirEntries = 0;
    this.allowance = undefined;
    this.resident = 0;
    this.batch = false;
    this.undoable = false;
    this.undos = new WeakMap();
    this.current = undefined;
    this.rootNode = fileSystem.lookup('/');
    this.index(this.rootNode);
  }

  // Adds \`node\` and its subtree, as part of \`mount\` ({root, backend, durable}).
  index(node, mount) {
    this.nodes.set(idOf(node), node);
    if (mount) this.mounts.set(node, mount);
    this.resident += this.bytes(node);
    if (node.type === 'dir') {
      for (const name in node.entries) {
        this.dirEntries++;
        this.index(node.entries[name], mount);
      }
    }
  }`;
const RELAY_WORKER_BYTES = `  bytes(node) { return node.type === 'file' && this.durable(node) ? this.fileSize(node) : 0; }`;
const PLAYGROUND_RELAY_BYTES = `  bytes(node) { return node.type === 'file' ? this.fileSize(node) : 0; }`;
const RELAY_WORKER_ADMIT_TO_RENAME = `  // Dead files still count until pruned, so a full store prunes first.
  admit(node, growth) {
    if (!this.journal || growth <= 0 || !this.durable(node)) return;
    const fits = () => growth <= Math.min(this.limit - this.resident, this.allowance ?? Infinity);
    if (!fits()) this.prune();
    if (!fits()) throw new FSError(fsErrno.nospc);
  }

  grow(node, growth) {
    if (!growth || !this.durable(node)) return;
    this.resident += growth;
    if (this.journal && this.allowance !== undefined && growth > 0) this.allowance -= growth;
  }

  // A mount root, and each directory above one, stays where it is; no name
  // crosses a mount.
  check(node, from, to = from) {
    if (node && (this.mounts.get(node)?.root === node || this.pinned.has(node))) throw new FSError(fsErrno.busy);
    if (this.mounts.get(from) !== this.mounts.get(to)) throw new FSError(fsErrno.xdev);
  }

  // Drops each dead node (or just \`only\`) no name or handle on either side
  // holds; a dropped directory takes what it still holds with it. Nothing is
  // dropped while a batch of the other side's ops applies, or while a
  // statement in flight may still undo this side's recent changes.
  prune(only) {
    if (this.batch || this.undoable || only && !this.dead.has(only)) return;
    for (const [node, size] of only ? [[only, this.dead.get(only)]] : this.dead) {
      if (node.type !== 'dir' && node.nlink > 0) {
        this.dead.delete(node);
      } else if (!this.open.has(node) && !this.remote.has(node)) {
        this.dead.delete(node);
        this.nodes.delete(idOf(node));
        this.resident -= size;
        this.unflushed?.delete(node);
        for (const name in node.type === 'dir' ? node.entries : {}) {
          const child = node.entries[name];
          if (child.type !== 'dir') child.nlink--;
          this.dead.set(child, this.bytes(child));
        }
      }
    }
  }

  fileSize(node) { return this.backend(node).fileSize(node); }

  syncDirectory(dir) { this.backend(dir).syncDirectory(dir); }

  setTimes(node, atim, mtim) {
    if (this.journal) this.record([op.times, idOf(node), atim, mtim]);
  }

  createChild(parent, name, node) {
    this.reap();
    const restore = this.saved([[parent, name]], [node]);
    this.backend(parent).createChild(parent, name, node);
    // A node named again after losing its name already counts.
    if (!this.dead.delete(node)) this.index(node, this.mounts.get(parent));
    this.note([op.create, idOf(parent), name, idOf(node), node.type, node.target ?? null, node.mtim], restore);
  }

  // A durable mount keeps one name per file, as the OPFS store does.
  linkChild(parent, name, node) {
    this.reap();
    this.check(undefined, parent, node);
    if (this.durable(parent)) throw new FSError(fsErrno.notsup);
    const restore = this.saved([[parent, name]], [node]);
    this.backend(parent).linkChild(parent, name, node);
    this.note([op.link, idOf(parent), name, idOf(node)], restore);
  }

  removeChild(parent, name) {
    this.reap();
    const node = parent.entries[name], size = this.bytes(node);
    this.check(node, parent);
    const restore = this.saved([[parent, name]], [node]);
    this.backend(parent).removeChild(parent, name);
    this.dead.set(node, size);
    this.unnamed.push(node);
    this.note([op.unlink, idOf(parent), name, idOf(node)], restore);
  }

  renameChild(from, fromName, to, toName) {
    this.reap();
    const node = from.entries[fromName], replaced = to.entries[toName];
    const size = replaced && replaced !== node ? this.bytes(replaced) : 0;
    this.check(node, from, to);
    if (replaced !== node) this.check(replaced, to);
    const restore = this.saved([[from, fromName], [to, toName]], [node, replaced]);
    this.backend(from).renameChild(from, fromName, to, toName);
    if (replaced && replaced !== node) {
      this.dead.set(replaced, size);
      this.unnamed.push(replaced);
    }
    this.note([op.rename, idOf(from), fromName, idOf(to), toName, idOf(node)], restore);
  }`;
const PLAYGROUND_RELAY_ADMIT_TO_RENAME = `  // Titan playground relay: enforce per-file and aggregate quotas before
  // allocating for ALL files (both guest ops and SQLite WASI writes).
  admit(node, growth) {
    if (growth <= 0) return;
    const fits = () =>
      this.fileSize(node) + growth <= this.maxFileBytes &&
      growth <= Math.min(this.limit - this.resident, this.allowance ?? Infinity);
    if (!fits()) this.prune(undefined, true);
    if (!fits()) throw new FSError(fsErrno.nospc);
  }

  admitNamespace(newNodes, newDirEntries) {
    const fits = () =>
      (newNodes <= 0 || this.nodes.size + newNodes <= this.maxNodes) &&
      (newDirEntries <= 0 || this.dirEntries + newDirEntries <= this.maxDirEntries);
    if (!fits()) this.prune(undefined, true);
    if (!fits()) throw new FSError(fsErrno.nospc);
  }

  grow(node, growth) {
    if (!growth) return;
    this.resident += growth;
    if (this.journal && this.allowance !== undefined && growth > 0) this.allowance -= growth;
  }

  // A mount root, and each directory above one, stays where it is; no name
  // crosses a mount.
  check(node, from, to = from) {
    if (node && (this.mounts.get(node)?.root === node || this.pinned.has(node))) throw new FSError(fsErrno.busy);
    if (this.mounts.get(from) !== this.mounts.get(to)) throw new FSError(fsErrno.xdev);
  }

  // Drops each dead node (or just \`only\`) no name or handle on either side
  // holds; a dropped directory takes what it still holds with it.
  prune(only, force = false) {
    if ((!force && this.batch) || this.undoable || only && !this.dead.has(only)) return;
    for (const [node, size] of only ? [[only, this.dead.get(only)]] : this.dead) {
      if (node.type !== 'dir' && node.nlink > 0) {
        this.dead.delete(node);
      } else if (!this.open.has(node) && !this.remote.has(node)) {
        this.dead.delete(node);
        this.nodes.delete(idOf(node));
        this.resident -= size;
        this.unflushed?.delete(node);
        for (const name in node.type === 'dir' ? node.entries : {}) {
          this.dirEntries = Math.max(0, this.dirEntries - 1);
          const child = node.entries[name];
          if (child.type !== 'dir') child.nlink--;
          this.dead.set(child, this.bytes(child));
        }
      }
    }
  }

  fileSize(node) { return this.backend(node).fileSize(node); }

  syncDirectory(dir) { this.backend(dir).syncDirectory(dir); }

  setTimes(node, atim, mtim) {
    if (this.journal) this.record([op.times, idOf(node), atim, mtim]);
  }

  createChild(parent, name, node) {
    this.reap();
    const isNewNode = !this.dead.has(node) && !this.nodes.has(idOf(node));
    const addsDirEntry = !Object.hasOwn(parent.entries, name);
    this.admitNamespace(isNewNode ? 1 : 0, addsDirEntry ? 1 : 0);
    const initialBytes = isNewNode ? this.bytes(node) : 0;
    if (initialBytes > 0) {
      const fits = () => initialBytes <= this.maxFileBytes &&
        initialBytes <= Math.min(this.limit - this.resident, this.allowance ?? Infinity);
      if (!fits()) this.prune(undefined, true);
      if (!fits()) throw new FSError(fsErrno.nospc);
    }
    const restore = this.saved([[parent, name]], [node]);
    this.backend(parent).createChild(parent, name, node);
    if (addsDirEntry) this.dirEntries++;
    // A node named again after losing its name already counts.
    if (!this.dead.delete(node)) this.index(node, this.mounts.get(parent));
    this.note([op.create, idOf(parent), name, idOf(node), node.type, node.target ?? null, node.mtim], restore);
  }

  dirContains(root, target) {
    if (!root || root.type !== 'dir') return false;
    const pending = [root];
    const seen = new Set();
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === target) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const name in current.entries) {
        const child = current.entries[name];
        if (child?.type === 'dir') pending.push(child);
      }
    }
    return false;
  }

  // A durable mount keeps one name per file, as the OPFS store does.
  linkChild(parent, name, node) {
    this.reap();
    this.check(undefined, parent, node);
    if (this.durable(parent)) throw new FSError(fsErrno.notsup);
    if (node?.type === 'dir') throw new FSError(fsErrno.perm);
    if (parent.entries[name]?.type === 'dir') throw new FSError(fsErrno.exist);
    const addsDirEntry = !Object.hasOwn(parent.entries, name);
    this.admitNamespace(0, addsDirEntry ? 1 : 0);
    const restore = this.saved([[parent, name]], [node]);
    this.backend(parent).linkChild(parent, name, node);
    if (addsDirEntry) this.dirEntries++;
    this.note([op.link, idOf(parent), name, idOf(node)], restore);
  }

  removeChild(parent, name) {
    this.reap();
    const node = parent.entries[name], size = this.bytes(node);
    this.check(node, parent);
    const hadEntry = Object.hasOwn(parent.entries, name);
    const restore = this.saved([[parent, name]], [node]);
    this.backend(parent).removeChild(parent, name);
    if (hadEntry) this.dirEntries = Math.max(0, this.dirEntries - 1);
    this.dead.set(node, size);
    this.unnamed.push(node);
    this.note([op.unlink, idOf(parent), name, idOf(node)], restore);
  }

  renameChild(from, fromName, to, toName) {
    this.reap();
    const node = from.entries[fromName], replaced = to.entries[toName];
    if (replaced === node) return;
    if (node?.type === 'dir' && this.dirContains(node, to)) throw new FSError(fsErrno.inval);
    if (replaced) {
      if (node?.type === 'dir') {
        if (replaced.type !== 'dir') throw new FSError(fsErrno.notdir);
        if (Object.keys(replaced.entries).length > 0) throw new FSError(fsErrno.notempty);
      } else if (replaced.type === 'dir') {
        throw new FSError(fsErrno.isdir);
      }
    }
    const size = replaced && replaced !== node ? this.bytes(replaced) : 0;
    this.check(node, from, to);
    if (replaced !== node) this.check(replaced, to);
    const restore = this.saved([[from, fromName], [to, toName]], [node, replaced]);
    this.backend(from).renameChild(from, fromName, to, toName);
    if (replaced && !(from === to && fromName === toName)) {
      this.dirEntries = Math.max(0, this.dirEntries - 1);
    }
    if (replaced && replaced !== node) {
      this.dead.set(replaced, size);
      this.unnamed.push(replaced);
    }
    this.note([op.rename, idOf(from), fromName, idOf(to), toName, idOf(node)], restore);
  }`;
const RELAY_WORKER_INIT_CMD = `  async init({root, base, mounts, limit: bound, sqlite}) {
    try {
      fileSystem = new uwasi.MemoryFileSystem(undefined, {allocateIno, devices: false});
      fileSystem.lookup('/').ino = BigInt(root);
      storage = new StorageBackend(fileSystem, limit = bound);
      storage.unflushed = new Set();
      for (const entry of base) applyOp(storage, entry);
      const durable = mounts.some(mount => mount.backend === 'opfs');
      const opfs = durable ? await globalThis.navigator?.storage?.getDirectory?.() : undefined;
      if (durable && !opfs) throw new Error('browser durable mounts need the Origin Private File System');
      const hydrated = [];
      for (const {path, backend, directory} of mounts) {
        if (backend === 'memory') {
          storage.mount(fileSystem, path, {root: fileSystem.lookup(path), backend: storage.memory, durable: false});
          continue;
        }
        const store = await uwasi.ExclusiveOPFSBackend.create(await opfs.getDirectoryHandle(directory, {create: true}),
          {namespace: {allocateIno, devices: false}});
        stores.push(store);
        const node = store.fileSystem.lookup('/'), slash = path.lastIndexOf('/');
        fileSystem.lookup(path.slice(0, slash) || '/').entries[path.slice(slash + 1)] = node;
        storage.mount(fileSystem, path, {root: node, backend: store, durable: true});
        if (storage.resident > limit) {
          throw new RangeError(\`browser vfs mount \${path} holds more than maxHydratedBytes (\${limit})\`);
        }
        hydrated.push({path, root: idOf(node), nodes: hydration(node, store)});
      }
      if (sqlite) service = await loadService(sqlite);
      return {mounts: hydrated};
    } catch (cause) {
      for (const store of stores.splice(0)) await store.close().catch(() => {});
      throw cause;
    }
  },`;
const PLAYGROUND_RELAY_INIT_CMD = `  async init({root, base, mounts, limit: bound, relayLimits, sqlite}) {
    if (!Array.isArray(mounts) || mounts.length > 0) {
      throw new Error('playground storage relay forbids mounts');
    }
    if (!relayLimits || typeof relayLimits !== 'object' ||
        !Number.isSafeInteger(relayLimits.maxFileBytes) || relayLimits.maxFileBytes < 0 ||
        !Number.isSafeInteger(relayLimits.maxTotalBytes) || relayLimits.maxTotalBytes < 0 ||
        !Number.isSafeInteger(relayLimits.maxNodes) || relayLimits.maxNodes < 1 ||
        !Number.isSafeInteger(relayLimits.maxDirEntries) || relayLimits.maxDirEntries < 0) {
      throw new TypeError('playground storage relay requires valid host relayLimits');
    }
    try {
      fileSystem = new uwasi.MemoryFileSystem(undefined, {allocateIno, devices: false});
      fileSystem.lookup('/').ino = BigInt(root);
      const effectiveLimit = Math.min(
        typeof bound === 'number' && Number.isFinite(bound) && bound >= 0 ? bound : relayLimits.maxTotalBytes,
        relayLimits.maxTotalBytes,
      );
      if (!Array.isArray(base)) throw new TypeError('playground storage relay init.base must be an array');
      storage = new StorageBackend(fileSystem, limit = effectiveLimit, relayLimits);
      storage.unflushed = new Set();
      for (const entry of base) applyOp(storage, entry);
      if (sqlite) service = await loadService(sqlite);
      return {mounts: []};
    } catch (cause) {
      for (const store of stores.splice(0)) await store.close().catch(() => {});
      throw cause;
    }
  },`;
const RELAY_WORKER_SQL_LIMIT = `    const deltas = storage.journal = [];
    storage.limit = cap;`;
const PLAYGROUND_RELAY_SQL_LIMIT = `    const deltas = storage.journal = [];
    storage.limit = Math.min(limit, typeof cap === 'number' && Number.isFinite(cap) && cap >= 0 ? cap : limit);`;
const RELAY_WORKER_APPLY_OP = `function applyOp(storage, entry) {
  const {nodes} = storage, [kind, a, b, c] = entry;
  if (kind === op.create || kind === op.link) {
    // A create names a new node, or one that lost every name (a guest op
    // redone after a statement replaced it); a node still named elsewhere
    // was created already. A link names a known node once more.
    const parent = nodes.get(a), known = nodes.get(c);
    const fresh = !known || storage.dead.has(known) && !(known.nlink > 0);
    const node = kind === op.create ? fresh && (known ?? materialize(entry)) : known;
    if (parent?.type !== 'dir' || !node || parent.entries[b] === node) return;
    if (parent.entries[b]) unlink(storage, parent, b, parent.entries[b]);
    if (kind === op.create) storage.createChild(parent, b, node);
    else storage.linkChild(parent, b, node);
    parent.entries[b] = node;
    if (node.type !== 'dir') node.nlink = kind === op.create ? 1 : node.nlink + 1;
  } else if (kind === op.unlink) {
    const parent = nodes.get(a), node = nodes.get(c);
    if (node && parent?.entries[b] === node) unlink(storage, parent, b, node);
  } else if (kind === op.rename) {
    const [, , , , toName, id] = entry, from = nodes.get(a), to = nodes.get(c), node = nodes.get(id);
    if (!node || to?.type !== 'dir' || from?.entries[b] !== node) return;
    const replaced = to.entries[toName];
    storage.renameChild(from, b, to, toName);
    delete from.entries[b];
    to.entries[toName] = node;
    if (replaced && replaced !== node && replaced.type !== 'dir') replaced.nlink--;
  } else if (kind === op.hold || kind === op.release) {
    // This side's own handle keeps the file's stored bytes while the other
    // side holds it.
    const node = nodes.get(a), held = node && storage.remote.get(node);
    if (kind === op.hold && node?.type === 'file' && !held) {
      storage.remote.set(node, storage.backend(node).openFile(node, {read: true, write: false}));
    } else if (kind === op.release && held) {
      storage.remote.delete(node);
      held.close();
      storage.prune(node);
    }
  } else if (kind === op.times) {
    const node = nodes.get(a);
    if (!node) return;
    if (b != null) node.atim = b;
    if (c != null) node.mtim = c;
  } else if (kind !== op.sync && nodes.get(a)?.type === 'file') {
    const handle = storage.openFile(nodes.get(a), {read: false, write: true});
    try {
      if (kind === op.resize && b !== storage.fileSize(nodes.get(a))) handle.resize(b);
      // A short write (a full store) fails the op rather than truncating it.
      for (let at = 0; kind === op.write && at < c.byteLength;) {
        const written = handle.writeAt(c.subarray(at), b + at);
        if (written <= 0) throw new FSError(fsErrno.nospc);
        at += written;
      }
    } finally { handle.close(); }
  }
}`;
const PLAYGROUND_RELAY_APPLY_OP = `const RELAY_MAX_UINT64 = 0xffffffffffffffffn;
function relayValidName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 &&
    !name.includes('/') && !name.includes('\\0') && name !== '.' && name !== '..';
}
function relayCheckTimestamp(val, label) {
  if (val === null || val === undefined) return;
  if (typeof val !== 'bigint' || val < 0n || val > RELAY_MAX_UINT64) {
    throw new TypeError(\`playground storage relay \${label} must be a uint64 bigint or null\`);
  }
}
function applyOp(storage, entry) {
  if (!Array.isArray(entry) || entry.length < 2) {
    throw new TypeError('playground storage relay op must be an array');
  }
  const {nodes, rootNode} = storage, [kind, a, b, c] = entry;
  if (kind === op.create) {
    if (entry[4] !== 'dir' && entry[4] !== 'file' && entry[4] !== 'symlink' && entry[4] !== 'character') {
      throw new TypeError(\`playground storage relay invalid node type \${String(entry[4])}\`);
    }
    if (!relayValidName(b)) throw new TypeError('playground storage relay create requires a valid filename');
    relayCheckTimestamp(entry[6], 'create mtim');
    const parent = nodes.get(a), known = nodes.get(c);
    if (!parent || parent.type !== 'dir' || storage.dead.has(parent)) {
      throw new TypeError('playground storage relay create requires a live directory parent');
    }
    if (known === rootNode) {
      throw new TypeError('playground storage relay forbids re-creating root directory');
    }
    if (known && known.type !== entry[4]) {
      throw new TypeError('playground storage relay forbids changing an existing node type');
    }
    if (known && known.type === 'dir') {
      if (!storage.dead.has(known)) {
        if (parent.entries[b] === known) return;
        throw new TypeError('playground storage relay forbids aliasing a live directory');
      }
      if (storage.dirContains(known, parent)) {
        throw new TypeError('playground storage relay forbids creating a directory cycle');
      }
    }
    const fresh = !known || storage.dead.has(known) && !(known.nlink > 0);
    const node = fresh && (known ?? materialize(entry));
    if (!node || parent.entries[b] === node) return;
    if (parent.entries[b]?.type === 'dir') {
      throw new TypeError('playground storage relay forbids create replacing a directory');
    }
    if (parent.entries[b]) unlink(storage, parent, b, parent.entries[b]);
    storage.createChild(parent, b, node);
    parent.entries[b] = node;
    if (node.type !== 'dir') node.nlink = 1;
  } else if (kind === op.link) {
    if (!relayValidName(b)) throw new TypeError('playground storage relay link requires a valid filename');
    const parent = nodes.get(a), node = nodes.get(c);
    if (!parent || parent.type !== 'dir' || storage.dead.has(parent)) {
      throw new TypeError('playground storage relay link requires a live directory parent');
    }
    if (!node) return;
    if (node === rootNode || node.type === 'dir') {
      throw new TypeError('playground storage relay forbids hard-linking directories');
    }
    if (parent.entries[b] === node) return;
    if (parent.entries[b]?.type === 'dir') {
      throw new TypeError('playground storage relay forbids link replacing a directory');
    }
    if (parent.entries[b]) unlink(storage, parent, b, parent.entries[b]);
    storage.linkChild(parent, b, node);
    parent.entries[b] = node;
    node.nlink++;
  } else if (kind === op.unlink) {
    if (!relayValidName(b)) throw new TypeError('playground storage relay unlink requires a valid filename');
    const parent = nodes.get(a), node = nodes.get(c);
    if (node === rootNode) {
      throw new TypeError('playground storage relay forbids unlinking root directory');
    }
    if (node && parent?.entries[b] === node) unlink(storage, parent, b, node);
  } else if (kind === op.rename) {
    const [, , , , toName, id] = entry, from = nodes.get(a), to = nodes.get(c), node = nodes.get(id);
    if (!relayValidName(b) || !relayValidName(toName)) {
      throw new TypeError('playground storage relay rename requires valid filenames');
    }
    if (node === rootNode) {
      throw new TypeError('playground storage relay forbids renaming root directory');
    }
    if ((from && from.type !== 'dir') || (to && to.type !== 'dir')) {
      throw new TypeError('playground storage relay rename requires directory parents');
    }
    if (!node || !from || !to || from.entries[b] !== node) return;
    if (storage.dead.has(from) || storage.dead.has(to)) {
      throw new TypeError('playground storage relay forbids renaming with a dead directory parent');
    }
    const replaced = to.entries[toName];
    if (replaced === node) return;
    if (node.type === 'dir' && storage.dirContains(node, to)) {
      throw new TypeError('playground storage relay forbids moving a directory into its own subtree');
    }
    if (replaced) {
      if (node.type === 'dir') {
        if (replaced.type !== 'dir') {
          throw new TypeError('playground storage relay forbids replacing a non-directory with a directory');
        }
        if (Object.keys(replaced.entries).length > 0) {
          throw new TypeError('playground storage relay forbids replacing a non-empty directory');
        }
      } else if (replaced.type === 'dir') {
        throw new TypeError('playground storage relay forbids replacing a directory with a non-directory');
      }
    }
    storage.renameChild(from, b, to, toName);
    delete from.entries[b];
    to.entries[toName] = node;
    if (replaced && replaced !== node && replaced.type !== 'dir') replaced.nlink--;
  } else if (kind === op.hold || kind === op.release) {
    const node = nodes.get(a), held = node && storage.remote.get(node);
    if (kind === op.hold && node?.type === 'file' && !held) {
      storage.remote.set(node, storage.backend(node).openFile(node, {read: true, write: false}));
    } else if (kind === op.release && held) {
      storage.remote.delete(node);
      held.close();
      storage.prune(node);
    }
  } else if (kind === op.times) {
    relayCheckTimestamp(b, 'times atim');
    relayCheckTimestamp(c, 'times mtim');
    const node = nodes.get(a);
    if (!node) return;
    if (b != null) node.atim = b;
    if (c != null) node.mtim = c;
  } else if (kind !== op.sync && nodes.get(a)?.type === 'file') {
    const handle = storage.openFile(nodes.get(a), {read: false, write: true});
    try {
      if (kind === op.resize && b !== storage.fileSize(nodes.get(a))) handle.resize(b);
      for (let at = 0; kind === op.write && at < c.byteLength;) {
        const written = handle.writeAt(c.subarray(at), b + at);
        if (written <= 0) throw new FSError(fsErrno.nospc);
        at += written;
      }
    } finally { handle.close(); }
  }
}`;
const OWNER_MARKER = '.titan-playground-assets-owner';
const THREE_VERSION = '0.187.0';
const MAX_WIRE_BYTES = 25 * 1024 * 1024;
const MAX_DECODED_BYTES = 128 * 1024 * 1024;
const TITAN_TIER1 = ['titanc.mjs', 'titanc.runner.mjs', 'target.tpk', 'stdlib_catalog.bin', 'absent-modules',
  'dts-bundle.lua', 'link-plan.json', 'stdlib-sources.json'];
const TITAN_TIER2 = ['llvm_worker.mjs', 'titanc.runner.worker.mjs', ...RUNTIME_INPUTS,
  'titan-browser.mjs', 'titan-wasm-factory.mjs', 'titan-browser-vfs.mjs', 'titan-browser-sql.mjs',
  'titan-storage-worker.mjs', 'titan-sqlite3-service.wasm', 'titan-browser-process.mjs', 'titan-browser-thread.mjs'];
// Upstream notice texts, verbatim: wasi-libc (WebAssembly/wasi-libc
// 2e6fb9d8ee0c, the revision in wasi-sdk 34's VERSION) and LLVM 23 LICENSE.TXT.
const NOTICES_DIR = path.join(ROOT, 'src', 'playground', 'engine', 'notices');
// The toolchain notices that cover code linked into every image.
const IMAGE_TOOLCHAIN_NOTICES = ['llvm-LICENSE.txt', 'wasi-libc-LICENSE.txt', 'wasi-libc-LICENSE-APACHE-LLVM.txt',
  'wasi-libc-LICENSE-APACHE.txt', 'wasi-libc-LICENSE-MIT.txt', 'wasi-libc-libc-top-half-musl-COPYRIGHT.txt',
  'wasi-libc-libc-bottom-half-cloudlibc-LICENSE.txt', 'wasi-libc-fts-musl-fts-COPYING.txt'];

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const text = new TextEncoder();

function fail(message) {
  console.error(`build-playground-assets: ${message}`);
  process.exit(1);
}

const VERSION_RE = /^[A-Za-z0-9._-]+$/;
function isValidVersionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    value !== '.' && value !== '..' && VERSION_RE.test(value);
}

export function mimeOf(name) {
  if (name.endsWith('.gz')) return 'application/gzip';
  if (name.endsWith('.wasm')) return 'application/wasm';
  if (name.endsWith('.mjs') || name.endsWith('.js')) return 'text/javascript';
  if (name.endsWith('.json')) return 'application/json';
  if (name.endsWith('.txt') || name.endsWith('.md')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

function encodingOf(name) {
  if (name.endsWith('.wasm') || name.endsWith('.a') || name.endsWith('_catalog.bin')) {
    return 'gzip';
  }
  return 'identity';
}

const HEX64 = /^[0-9a-f]{64}$/;

function read(file) {
  try {
    return new Uint8Array(fs.readFileSync(file));
  } catch (error) {
    fail(`cannot read ${file}: ${error.message}`);
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`cannot read JSON ${file}: ${error.message}`);
  }
}

function gunzipChecked(file, expectedBytes, expectedSha, label) {
  const gz = read(file);
  if (gz.length >= MAX_WIRE_BYTES) fail(`${label}: wire size ${gz.length} reaches/exceeds ${MAX_WIRE_BYTES} byte limit`);
  let raw;
  try {
    raw = new Uint8Array(zlib.gunzipSync(gz, { maxOutputLength: MAX_DECODED_BYTES }));
  } catch (error) {
    fail(`cannot gunzip ${label}: ${error.message}`);
  }
  const actualSha = sha256(raw);
  if (raw.length !== expectedBytes || actualSha !== expectedSha) {
    fail(`${label} decoded payload (${raw.length} B, ${actualSha}) does not match expected (${expectedBytes} B, ${expectedSha})`);
  }
  return raw;
}

/**
 * Fail-closed adapter turning the released SDK `titan-storage-worker.mjs` into
 * the host-owned playground relay worker `titan-storage-relay-worker.mjs`
 * (`P4C-1`, `P4C-2`). Every upstream anchor must match verbatim exactly once.
 */
export function adaptStorageRelayWorker(rawWorkerBytes) {
  const source = new TextDecoder().decode(rawWorkerBytes);
  const replaceExact = (haystack, needle, replacement, what) => {
    const parts = haystack.split(needle);
    if (parts.length !== 2) fail(`titan-storage-worker.mjs no longer has its expected ${what} (${parts.length - 1} matches)`);
    return parts[0] + replacement + parts[1];
  };
  let patched = replaceExact(source, RELAY_WORKER_STORAGE_HEAD, PLAYGROUND_RELAY_STORAGE_HEAD, 'StorageBackend constructor/index');
  patched = replaceExact(patched, RELAY_WORKER_BYTES, PLAYGROUND_RELAY_BYTES, 'StorageBackend.bytes');
  patched = replaceExact(patched, RELAY_WORKER_ADMIT_TO_RENAME, PLAYGROUND_RELAY_ADMIT_TO_RENAME, 'StorageBackend quota/namespace methods');
  patched = replaceExact(patched, RELAY_WORKER_APPLY_OP, PLAYGROUND_RELAY_APPLY_OP, 'applyOp');
  patched = replaceExact(patched, RELAY_WORKER_INIT_CMD, PLAYGROUND_RELAY_INIT_CMD, 'commands.init');
  patched = replaceExact(patched, RELAY_WORKER_SQL_LIMIT, PLAYGROUND_RELAY_SQL_LIMIT, 'commands.sql limit clamp');
  return text.encode(patched);
}

function writeAtomicFile(targetPath, content, ops = fs) {
  ops.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpFile = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    ops.writeFileSync(tmpFile, content);
    ops.renameSync(tmpFile, targetPath);
  } catch (error) {
    try { ops.rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Atomically publishes a pre-staged version directory and its outer/site manifests (`P4C-3`).
 * All read-only preconditions (unmanaged-dir guard, existing outer manifest read) run BEFORE
 * any destructive rename, and the very first rename through the last write executes inside
 * one rollback scope that preserves and surfaces any unrecoverable backup directory.
 */
export function publishStagedVersion({ out, versionId, publishStage, manifest, siteManifestPath = null, fsOps = fs }) {
  const versionDir = path.join(out, versionId);
  const outerManifestPath = path.join(out, 'playground-assets.json');
  const hadVersionDir = fsOps.existsSync(versionDir);
  if (hadVersionDir && !fsOps.existsSync(path.join(versionDir, OWNER_MARKER))) {
    throw new Error(`refusing to replace unmanaged directory ${versionDir} (missing ${OWNER_MARKER})`);
  }
  const prevOuterManifest = fsOps.existsSync(outerManifestPath) ? fsOps.readFileSync(outerManifestPath) : null;
  let backupDir = null;
  let movedToBackup = false;
  let swappedVersion = false;
  let wroteOuterManifest = false;
  try {
    if (hadVersionDir) {
      backupDir = path.join(out, `.backup-${versionId}-${randomBytes(4).toString('hex')}`);
      fsOps.renameSync(versionDir, backupDir);
      movedToBackup = true;
    }
    fsOps.renameSync(publishStage, versionDir);
    swappedVersion = true;
    writeAtomicFile(outerManifestPath, manifest, fsOps);
    wroteOuterManifest = true;
    if (siteManifestPath) {
      writeAtomicFile(path.resolve(siteManifestPath), manifest, fsOps);
    }
  } catch (error) {
    const rollbackErrors = [];
    if (wroteOuterManifest) {
      try {
        if (prevOuterManifest !== null) writeAtomicFile(outerManifestPath, prevOuterManifest, fsOps);
        else if (fsOps.existsSync(outerManifestPath)) fsOps.rmSync(outerManifestPath, { force: true });
      } catch (rbErr) {
        rollbackErrors.push(`outer manifest rollback failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
      }
    }
    if (swappedVersion && fsOps.existsSync(versionDir)) {
      try {
        fsOps.renameSync(versionDir, publishStage);
        swappedVersion = false;
      } catch (rbErr) {
        rollbackErrors.push(`staged version rollback failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
      }
    }
    if (movedToBackup && backupDir && fsOps.existsSync(backupDir)) {
      if (!fsOps.existsSync(versionDir)) {
        try {
          fsOps.renameSync(backupDir, versionDir);
          backupDir = null;
          movedToBackup = false;
        } catch (rbErr) {
          rollbackErrors.push(
            `restoring previous version from ${backupDir} failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)} ` +
            `(recovery backup preserved at ${backupDir})`,
          );
        }
      } else {
        rollbackErrors.push(`previous version could not be restored because ${versionDir} still exists (recovery backup preserved at ${backupDir})`);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; ${rollbackErrors.join('; ')}`, { cause: error });
    }
    throw error;
  }
  if (backupDir) {
    fsOps.rmSync(backupDir, { recursive: true, force: true });
  }
}

function pathsOverlap(a, b) {
  const na = path.resolve(a).replace(/\/+$/, '') || '/';
  const nb = path.resolve(b).replace(/\/+$/, '') || '/';
  return na === nb || na === '/' || nb === '/' || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

const CUI_BINDING_FILES = [
  ['cui.bindings.mjs', 'providers/cui/cui.bindings.mjs'],
  ['cui-panel.bindings.mjs', 'providers/cui/cui-panel.bindings.mjs'],
  ['cui-webgl.bindings.mjs', 'providers/cui/cui-webgl.bindings.mjs'],
  ['cui-hud.bindings.mjs', 'providers/cui/cui-hud.bindings.mjs'],
];
const CUI_NOTICE_FILES = [
  ['LICENSE', 'titan-cui-LICENSE.txt'],
  ['THIRD_PARTY_NOTICES.md', 'titan-cui-THIRD_PARTY_NOTICES.md'],
  ['vendor/cui/LICENSE', 'cui-LICENSE.txt'],
  ['vendor/cui/assets/fonts/LICENSE-Geist.txt', 'cui-LICENSE-Geist.txt'],
  ['vendor/cui/assets/fonts/LICENSE-Inter.txt', 'cui-LICENSE-Inter.txt'],
  ['vendor/cui/assets/fonts/LICENSE-Lucide.txt', 'cui-LICENSE-Lucide.txt'],
  ['vendor/cui/third_party/LICENSE-Unicode.txt', 'cui-LICENSE-Unicode.txt'],
];
const GPU_BINDING_FILES = [
  ['gpu-webgl.bindings.mjs', 'providers/gpu/gpu-webgl.bindings.mjs'],
];
const GPU_NOTICE_FILES = [
  ['LICENSE', 'titan-gpu-LICENSE.txt'],
];
const ALLOWED_CUI_REPO = 'mascarenhas/titan-cui';
const ALLOWED_GPU_REPO = 'mascarenhas/titan-gpu';
const HEX40 = /^[0-9a-f]{40}$/;

function verifyCleanCuiCheckout(cuiDir, expectedSha) {
  let head;
  try {
    head = execFileSync('git', ['-C', cuiDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch (error) {
    fail(`--cui-dir ${cuiDir} is not a readable git checkout: ${error.message}`);
  }
  if (head !== expectedSha) {
    fail(`--cui-dir ${cuiDir} HEAD is ${head}, expected --cui-revision ${expectedSha}`);
  }
  const tracked = ['src/cui', 'vendor/cui', 'gen/browser', 'scripts/cui_sources.lua', ':(glob)LICENSE*', 'THIRD_PARTY_NOTICES.md'];
  const dirty = execFileSync('git', ['-C', cuiDir, 'status', '--porcelain', '--', ...tracked], { encoding: 'utf8' }).trim();
  if (dirty) {
    fail(`--cui-dir ${cuiDir} has uncommitted tracked provider changes:\n${dirty}`);
  }
}

function verifyCleanGpuCheckout(gpuDir, expectedSha) {
  let head;
  try {
    head = execFileSync('git', ['-C', gpuDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch (error) {
    fail(`--gpu-dir ${gpuDir} is not a readable git checkout: ${error.message}`);
  }
  if (head !== expectedSha) {
    fail(`--gpu-dir ${gpuDir} HEAD is ${head}, expected --gpu-revision ${expectedSha}`);
  }
  const tracked = ['src/gpu', 'web/gpu-webgl.d.ts', 'web/gpu-webgl.bindings.mjs', ':(glob)LICENSE*'];
  const dirty = execFileSync('git', ['-C', gpuDir, 'status', '--porcelain', '--', ...tracked], { encoding: 'utf8' }).trim();
  if (dirty) {
    fail(`--gpu-dir ${gpuDir} has uncommitted tracked provider changes:\n${dirty}`);
  }
}

async function probeToolchain(staging, assets, probeManifest) {
  let lldCalls = 0;
  const assetSource = {
    version: 'pack-probe',
    manifest: probeManifest,
    bytes: async name => assets.get(name).bytes,
    wasmModule: async name => WebAssembly.compile(assets.get(name).bytes),
    importModule: async name => {
      const mod = await import(pathToFileURL(path.join(staging, name)).href);
      if (name !== 'llvm_worker.mjs') return mod;
      return {
        ...mod,
        openLlvmWorker: async opts => {
          const worker = await mod.openLlvmWorker(opts);
          return {
            ...worker,
            link: linkOpts => {
              lldCalls++;
              return worker.link(linkOpts);
            },
          };
        },
      };
    },
  };
  const toolchain = await Toolchain.open(assetSource);
  try {
    const baseCompiler = await openCompiler(assetSource);
    try {
      const builder = new Builder(baseCompiler, 'pack-probe-base', null, probeManifest);
      lldCalls = 0;
      const built = await builder.build({
        'main.titan': 'function main(_args: {string}): integer\n  return 0\nend\n',
      }, toolchain);
      if (built.image.wasm.length === 0 || built.image.trace.length === 0) {
        fail('pack-time base probe produced an empty wasm or trace image');
      }
      if (lldCalls !== 1) fail(`expected positive base probe to invoke wasm-ld once, observed ${lldCalls}`);
    } finally {
      await baseCompiler.dispose();
    }
    if (probeManifest.providers?.cui) {
      const cuiDesc = probeManifest.providers.cui;
      const badHex = '0'.repeat(64);
      const badCases = [
        ['wrong cui.a digest', [{ name: 'cui.a', archiveSha256: badHex }, { name: 'titan.a', archiveSha256: toolchain.sdkArchiveSha256 }]],
        ['wrong titan.a digest', [{ name: 'cui.a', archiveSha256: cuiDesc.archiveSha256 }, { name: 'titan.a', archiveSha256: badHex }]],
        ['missing titan.a anchor', [{ name: 'cui.a', archiveSha256: cuiDesc.archiveSha256 }]],
        ['duplicate titan.a anchor', [
          { name: 'titan.a', archiveSha256: toolchain.sdkArchiveSha256 },
          { name: 'titan.a', archiveSha256: toolchain.sdkArchiveSha256 },
        ]],
      ];
      for (const [label, emitted] of badCases) {
        let threw = false;
        try {
          verifyEmittedProviders(emitted, toolchain.sdkArchiveSha256, probeManifest);
        } catch (error) {
          threw = error instanceof ToolchainError;
        }
        if (!threw) fail(`negative link-digest probe (${label}) did not fail closed with ToolchainError`);
      }
      const cuiCat = await loadProviderCatalog(assetSource, 'cui');
      const compiler = await openCompiler(assetSource, { providers: [cuiCat] });
      try {
        const builder = new Builder(compiler, 'pack-probe-cui', null, probeManifest);
        const probeFiles = {
          'main.titan': 'local cui = import "cui"\nfunction main(_args: {string}): integer\n  const c = cui.rgb(0x112233)\n  if c ~= 0 and #cui.VERSION > 0 then return 0 end\n  return 1\nend\n',
        };
        lldCalls = 0;
        const built = await builder.build(probeFiles, toolchain);
        if (!built.providers?.includes('cui') || built.image.wasm.length === 0) {
          fail('pack-time CUI positive probe did not link cui.a cleanly');
        }
        if (lldCalls !== 1) fail(`expected positive CUI probe to invoke wasm-ld once, observed ${lldCalls}`);
        const authHandle = await toolchain.loadProviderArchive('cui');
        if ('bytes' in authHandle) fail('loadProviderArchive leaked writable archive bytes on its public handle');
        const emitted = await compiler.emit(probeFiles, '0'.repeat(64));
        lldCalls = 0;
        let linkThrew = false;
        try {
          toolchain.link(new Uint8Array(0), [], emitted.providers, [
            { id: 'cui', name: 'cui.a', sha256: cuiDesc.archiveSha256 },
          ]);
        } catch (error) {
          linkThrew = error instanceof ToolchainError && /not authenticated by this Toolchain/.test(error.message);
        }
        if (!linkThrew || lldCalls !== 0) fail('negative forged-handle/unchanged-label link probe did not fail closed before lld');
      } finally {
        await compiler.dispose();
      }
    }
    if (probeManifest.providers?.gpu) {
      const gpuDesc = probeManifest.providers.gpu;
      const badHex = '0'.repeat(64);
      let gpuDigestThrew = false;
      try {
        verifyEmittedProviders(
          [{ name: 'gpu.a', archiveSha256: badHex }, { name: 'titan.a', archiveSha256: toolchain.sdkArchiveSha256 }],
          toolchain.sdkArchiveSha256,
          probeManifest,
        );
      } catch (error) {
        gpuDigestThrew = error instanceof ToolchainError;
      }
      if (!gpuDigestThrew) fail('negative link-digest probe (wrong gpu.a digest) did not fail closed with ToolchainError');
      const gpuCat = await loadProviderCatalog(assetSource, 'gpu');
      const gpuOnlyCompiler = await openCompiler(assetSource, { providers: [gpuCat] });
      try {
        const builder = new Builder(gpuOnlyCompiler, 'pack-probe-gpu-only', null, probeManifest);
        const mathProbeFiles = {
          'main.titan': 'local gmath = import "gpu.math"\nfunction main(_args: {string}): integer\n  const v = gmath.vec3(1.0, 2.0, 3.0)\n  if v.x > 0.5 then return 0 end\n  return 1\nend\n',
        };
        lldCalls = 0;
        const builtMath = await builder.build(mathProbeFiles, toolchain);
        if (!builtMath.providers?.includes('gpu') || builtMath.providers.includes('cui') || builtMath.gpuWebgl === true) {
          fail(`pack-time gpu.math probe produced unexpected providers=${JSON.stringify(builtMath.providers)} gpuWebgl=${String(builtMath.gpuWebgl)}`);
        }
        if (lldCalls !== 1) fail(`expected positive gpu.math probe to invoke wasm-ld once, observed ${lldCalls}`);
        const authGpuHandle = await toolchain.loadProviderArchive('gpu');
        if ('bytes' in authGpuHandle) fail('loadProviderArchive("gpu") leaked writable archive bytes');
        const emittedMath = await gpuOnlyCompiler.emit(mathProbeFiles, '0'.repeat(64));
        lldCalls = 0;
        let forgedThrew = false;
        try {
          toolchain.link(new Uint8Array(0), [], emittedMath.providers, [
            { id: 'gpu', name: 'gpu.a', sha256: gpuDesc.archiveSha256 },
          ]);
        } catch (error) {
          forgedThrew = error instanceof ToolchainError && /not authenticated by this Toolchain/.test(error.message);
        }
        if (!forgedThrew || lldCalls !== 0) fail('negative forged gpu archive handle probe did not fail closed before lld');
      } finally {
        await gpuOnlyCompiler.dispose();
      }
      if (probeManifest.providers?.cui) {
        const cuiCat = await loadProviderCatalog(assetSource, 'cui');
        const comboCompiler = await openCompiler(assetSource, { providers: [cuiCat, gpuCat] });
        try {
          const builder = new Builder(comboCompiler, 'pack-probe-cui-gpu', null, probeManifest);
          const comboFiles = {
            'main.titan': 'local cui = import "cui"\nlocal gcui = import "gpu.cui"\nfunction main(_args: {string}): integer\n  const _c = cui.rgb(0x112233)\n  local h: gcui.Host? = nil\n  if h == nil then return 0 end\n  return 1\nend\n',
          };
          lldCalls = 0;
          const builtCombo = await builder.build(comboFiles, toolchain);
          if (!builtCombo.providers || builtCombo.providers.join(',') !== 'gpu,cui' || builtCombo.gpuWebgl !== true) {
            fail(`pack-time cui+gpu probe produced unexpected providers=${JSON.stringify(builtCombo.providers)} gpuWebgl=${String(builtCombo.gpuWebgl)}`);
          }
          if (lldCalls !== 1) fail(`expected positive cui+gpu probe to invoke wasm-ld once, observed ${lldCalls}`);
        } finally {
          await comboCompiler.dispose();
        }
      }
    }
  } finally {
    toolchain.dispose();
  }
}

function validateFormat2Lock(id, lockWrapper, providerSha, targetAbiKey) {
  if (!lockWrapper || typeof lockWrapper !== 'object' || Array.isArray(lockWrapper) ||
      !lockWrapper.lock || typeof lockWrapper.lock !== 'object' || Array.isArray(lockWrapper.lock) ||
      !lockWrapper.catalog || typeof lockWrapper.catalog !== 'object' || Array.isArray(lockWrapper.catalog) ||
      !lockWrapper.archive || typeof lockWrapper.archive !== 'object' || Array.isArray(lockWrapper.archive)) {
    fail(`${id}.lock.json must contain non-optional lock, archive, and catalog objects`);
  }
  const { lock } = lockWrapper;
  if (lock.format !== '2' || lock.name !== `${id}.a` ||
      typeof lock.abi_key !== 'string' || !HEX64.test(lock.abi_key) ||
      typeof lock.members_sha256 !== 'string' || !HEX64.test(lock.members_sha256) ||
      typeof lock.sdk_sha256 !== 'string' || !HEX64.test(lock.sdk_sha256) ||
      typeof lock.archive_sha256 !== 'string' || !HEX64.test(lock.archive_sha256) ||
      typeof lock.catalog_sha256 !== 'string' || !HEX64.test(lock.catalog_sha256)) {
    fail(`unexpected ${id}.lock.json identity (${lock.name}/format=${lock.format})`);
  }
  if (lock.sdk_sha256 !== providerSha) {
    fail(`${id}.lock.json sdk_sha256 (${lock.sdk_sha256}) does not match titan.a (${providerSha})`);
  }
  if (lock.abi_key !== targetAbiKey) {
    fail(`${id}.lock.json abi_key (${lock.abi_key}) does not match target.tpk (${targetAbiKey})`);
  }
}

async function pack(options) {
  for (const key of ['titan-bundle', 'titan-revision', 'wasm-opt', 'out']) {
    if (!options[key]) fail(`missing --${key}`);
  }
  if (!/^[0-9a-f]{7,40}$/.test(options['titan-revision'])) fail('--titan-revision must be a git commit id');
  const bundle = path.resolve(options['titan-bundle']);
  const out = path.resolve(options.out);
  const assets = new Map();
  const add = (name, tier, bytes) => {
    if (name.endsWith('.gz')) fail(`${name}: logical asset path must not end in .gz`);
    if (bytes.length > MAX_DECODED_BYTES) fail(`${name}: decoded size ${bytes.length} exceeds ${MAX_DECODED_BYTES} bytes`);
    if (assets.has(name)) fail(`duplicate asset ${name}`);
    assets.set(name, { tier, bytes });
  };

  const wasmOptDir = path.resolve(options['wasm-opt']);
  const wasmOptRecord = readJson(path.join(wasmOptDir, 'wasm-opt.json'));
  if (wasmOptRecord.binaryen !== 'version_133') fail('wasm-opt must be Binaryen version_133');
  for (const [file, asset] of [['wasm-opt.js', 'wasm-opt.mjs'], ['wasm-opt.wasm', 'wasm-opt.wasm']]) {
    const bytes = read(path.join(wasmOptDir, file));
    if (sha256(bytes) !== wasmOptRecord[file]) fail(`${file} does not match wasm-opt.json`);
    add(asset, 2, bytes);
  }
  // Binaryen's license, and Emscripten's for the JS runtime and system
  // libraries (musl, libc++, compiler-rt) compiled into wasm-opt.wasm.
  add('licenses/binaryen-LICENSE.txt', 2, read(path.join(wasmOptDir, 'LICENSE')));
  const emscriptenDir = path.join(wasmOptDir, 'emscripten');
  for (const name of fs.readdirSync(emscriptenDir).sort()) {
    add(`licenses/emscripten/${name}`, 2, read(path.join(emscriptenDir, name)));
  }
  // LLVM 23 and wasi-libc notices for code linked into every image.
  for (const name of fs.readdirSync(NOTICES_DIR).sort()) add(`licenses/toolchain/${name}`, 2, read(path.join(NOTICES_DIR, name)));

  for (const name of TITAN_TIER1) add(name, 1, read(path.join(bundle, name)));
  for (const name of TITAN_TIER2) add(name, 2, read(path.join(bundle, name)));
  const linkPlan = readJson(path.join(bundle, 'link-plan.json'));
  if (linkPlan.abi !== 3 || linkPlan.target?.profile !== 'validation' || !HEX64.test(linkPlan.target?.abi_key ?? '')) {
    fail(`link-plan.json must describe an ABI 3 validation bundle`);
  }
  const compilerPlan = linkPlan.compiler_wasm;
  if (!compilerPlan || compilerPlan.path !== 'titanc.wasm.gz' || compilerPlan.encoding !== 'gzip') {
    fail('link-plan.json must describe gzip compiler_wasm titanc.wasm.gz');
  }
  const workerPlan = linkPlan.llvm_worker;
  if (!workerPlan || workerPlan.path !== 'llvm-worker.wasm.gz' || workerPlan.encoding !== 'gzip') {
    fail('link-plan.json must describe gzip llvm_worker llvm-worker.wasm.gz');
  }
  const dtsPlan = linkPlan.dts_bundle;
  if (!dtsPlan || dtsPlan.path !== 'dts-bundle.lua' ||
      assets.get('dts-bundle.lua').bytes.length !== dtsPlan.bytes ||
      sha256(assets.get('dts-bundle.lua').bytes) !== dtsPlan.sha256) {
    fail('dts-bundle.lua does not match link-plan.json');
  }
  const providerPlan = linkPlan.provider_archive;
  if (!providerPlan || providerPlan.path !== 'titan.a.gz' || providerPlan.encoding !== 'gzip') {
    fail('link-plan.json must describe gzip provider_archive titan.a.gz');
  }
  add('titanc.wasm', 1, gunzipChecked(path.join(bundle, 'titanc.wasm.gz'), compilerPlan.bytes, compilerPlan.sha256, 'titanc.wasm.gz'));
  add('llvm-worker.wasm', 2, gunzipChecked(path.join(bundle, 'llvm-worker.wasm.gz'), workerPlan.bytes, workerPlan.sha256, 'llvm-worker.wasm.gz'));
  const providerRaw = gunzipChecked(path.join(bundle, 'titan.a.gz'), providerPlan.bytes, providerPlan.sha256, 'titan.a.gz');
  const providerSha = providerPlan.sha256;
  const sdkAbsentSha256 = sha256(assets.get('absent-modules').bytes);
  const sdkTargetAbiKey = linkPlan.target.abi_key;
  add('titan.a', 2, providerRaw);
  const titanNotices = [['LICENSE', 'licenses/titan-LICENSE.txt'], ['THIRD_PARTY_NOTICES.md', 'licenses/titan-THIRD_PARTY_NOTICES.md']];
  const licenseDir = path.join(bundle, 'LICENSES');
  for (const name of fs.readdirSync(licenseDir).sort()) titanNotices.push([`LICENSES/${name}`, `licenses/titan/${name}.txt`]);
  for (const [source, asset] of titanNotices) add(asset, 2, read(path.join(bundle, source)));
  // Every deployed image carries the Titan runtime and standard library (with
  // their bundled third parties), wasi-libc and compiler-rt builtins.
  const imageNotices = [...titanNotices.map(([, asset]) => asset),
    ...IMAGE_TOOLCHAIN_NOTICES.map(name => `licenses/toolchain/${name}`)];
  add('licenses/image-NOTICES.txt', 2, text.encode(imageNotices.map(asset =>
    `${'='.repeat(78)}\n${asset.replace(/^licenses\//, '')}\n${'='.repeat(78)}\n\n${new TextDecoder().decode(assets.get(asset).bytes).trimEnd()}\n`)
    .join('\n')));

  const three = path.join(ROOT, 'node_modules', 'three');
  const threeVersion = readJson(path.join(three, 'package.json')).version;
  if (threeVersion !== THREE_VERSION) fail(`three ${THREE_VERSION} required, found ${threeVersion}`);
  const threeModule = read(path.join(three, 'build', 'three.module.js'));
  const threeSource = new TextDecoder().decode(threeModule);
  // The preview frame points these specifiers at its own blob of three.core.js.
  const specifiers = [...threeSource.matchAll(/\bfrom\s*(['"])([^'"]+)\1/g)].map(match => match[2]);
  if (specifiers.length === 0 || specifiers.some(specifier => specifier !== './three.core.js') ||
      !threeSource.includes("'./three.core.js'")) {
    fail(`three.module.js must import only './three.core.js' (found ${[...new Set(specifiers)]})`);
  }
  add('vendor/three.module.js', 2, threeModule);
  add('vendor/three.core.js', 2, read(path.join(three, 'build', 'three.core.js')));
  add('vendor/three.LICENSE.txt', 2, read(path.join(three, 'LICENSE')));
  const relayWorkerBytes = adaptStorageRelayWorker(assets.get('titan-storage-worker.mjs').bytes);
  add('titan-storage-relay-worker.mjs', 2, relayWorkerBytes);
  const sdkSqliteSha256 = sha256(assets.get('titan-sqlite3-service.wasm').bytes);
  const sdkStorageWorkerSha256 = sha256(relayWorkerBytes);
  const sourcesJson = readJson(path.join(ROOT, 'sources.json'));

  let providers;
  const cuiProviderDir = options['cui-provider'] ? path.resolve(options['cui-provider']) : null;
  const cuiCheckoutDir = (options['cui-dir'] ?? process.env.TITAN_CUI_DIR)
    ? path.resolve(options['cui-dir'] ?? process.env.TITAN_CUI_DIR)
    : null;
  if (cuiProviderDir || options['cui-dir']) {
    if (!cuiProviderDir || !cuiCheckoutDir) {
      fail('--cui-provider and --cui-dir (or TITAN_CUI_DIR) must be provided together');
    }
    const cuiRepo = options['cui-repo'] ?? sourcesJson.titanCui?.repo ?? ALLOWED_CUI_REPO;
    if (cuiRepo !== ALLOWED_CUI_REPO) fail(`unsupported --cui-repo ${cuiRepo} (only ${ALLOWED_CUI_REPO} allowed)`);
    const cuiRevision = options['cui-revision'] ?? sourcesJson.titanCui?.sha;
    if (typeof cuiRevision !== 'string' || !HEX40.test(cuiRevision)) {
      fail(`--cui-revision must be a 40-hex lowercase commit SHA (got ${String(cuiRevision)})`);
    }
    const cuiVersion = sourcesJson.titanCui?.version ?? '0.5.0';
    verifyCleanCuiCheckout(cuiCheckoutDir, cuiRevision);
    const cuiLockRaw = read(path.join(cuiProviderDir, 'cui.lock.json'));
    const cuiLockWrapper = JSON.parse(new TextDecoder().decode(cuiLockRaw));
    if (!cuiLockWrapper || typeof cuiLockWrapper !== 'object' || Array.isArray(cuiLockWrapper) ||
        !cuiLockWrapper.lock || typeof cuiLockWrapper.lock !== 'object' || Array.isArray(cuiLockWrapper.lock) ||
        !cuiLockWrapper.catalog || typeof cuiLockWrapper.catalog !== 'object' || Array.isArray(cuiLockWrapper.catalog) ||
        !cuiLockWrapper.archive || typeof cuiLockWrapper.archive !== 'object' || Array.isArray(cuiLockWrapper.archive)) {
      fail('cui.lock.json must contain non-optional lock, archive, and catalog objects');
    }
    validateFormat2Lock('cui', cuiLockWrapper, providerSha, sdkTargetAbiKey);
    const lock = cuiLockWrapper.lock;
    const cuiCatalogRaw = read(path.join(cuiProviderDir, 'cui_catalog.bin'));
    const cuiCatalogSha = sha256(cuiCatalogRaw);
    if (cuiLockWrapper.catalog.path !== 'cui_catalog.bin' || cuiLockWrapper.catalog.bytes !== cuiCatalogRaw.length) {
      fail(`cui_catalog.bin (${cuiCatalogRaw.length} B) does not match cui.lock.json catalog metadata`);
    }
    if (cuiCatalogSha !== lock.catalog_sha256) {
      fail(`cui_catalog.bin (${cuiCatalogSha}) does not match cui.lock.json (${lock.catalog_sha256})`);
    }
    const cuiArchiveGz = read(path.join(cuiProviderDir, 'cui.a.gz'));
    let cuiArchiveRaw;
    try {
      cuiArchiveRaw = new Uint8Array(zlib.gunzipSync(cuiArchiveGz, { maxOutputLength: MAX_DECODED_BYTES }));
    } catch (error) {
      fail(`cannot gunzip cui.a.gz: ${error.message}`);
    }
    if (cuiLockWrapper.archive.path !== 'cui.a.gz' || cuiLockWrapper.archive.encoding !== 'gzip' ||
        cuiLockWrapper.archive.bytes !== cuiArchiveRaw.length) {
      fail(`cui.a.gz decoded (${cuiArchiveRaw.length} B) does not match cui.lock.json archive metadata`);
    }
    const cuiArchiveSha = sha256(cuiArchiveRaw);
    if (cuiArchiveSha !== lock.archive_sha256) {
      fail(`cui.a.gz decoded payload (${cuiArchiveSha}) does not match cui.lock.json (${lock.archive_sha256})`);
    }
    add('providers/cui/cui.lock.json', 1, cuiLockRaw);
    add('providers/cui/cui_catalog.bin', 1, cuiCatalogRaw);
    add('providers/cui/cui.a', 2, cuiArchiveRaw);
    for (const [srcName, assetPath] of CUI_BINDING_FILES) {
      add(assetPath, 2, read(path.join(cuiCheckoutDir, 'gen', 'browser', srcName)));
    }
    const cuiNoticesText = CUI_NOTICE_FILES.map(([rel, label]) => {
      const body = new TextDecoder().decode(read(path.join(cuiCheckoutDir, rel))).trimEnd();
      return `${'='.repeat(78)}\n${label}\n${'='.repeat(78)}\n\n${body}\n`;
    }).join('\n');
    add('licenses/cui-NOTICES.txt', 2, text.encode(cuiNoticesText));
    providers = {
      ...(providers ?? {}),
      cui: {
        id: 'cui',
        repo: cuiRepo,
        revision: cuiRevision,
        version: cuiVersion,
        archiveName: 'cui.a',
        lockPath: 'providers/cui/cui.lock.json',
        catalogPath: 'providers/cui/cui_catalog.bin',
        archivePath: 'providers/cui/cui.a',
        archiveSha256: cuiArchiveSha,
        catalogSha256: cuiCatalogSha,
        bindings: {
          base: 'providers/cui/cui.bindings.mjs',
          panel: 'providers/cui/cui-panel.bindings.mjs',
          webgl: 'providers/cui/cui-webgl.bindings.mjs',
          hud: 'providers/cui/cui-hud.bindings.mjs',
        },
        noticesPath: 'licenses/cui-NOTICES.txt',
      },
    };
  }

  const gpuProviderDir = options['gpu-provider'] ? path.resolve(options['gpu-provider']) : null;
  const gpuCheckoutDir = (options['gpu-dir'] ?? process.env.TITAN_GPU_DIR)
    ? path.resolve(options['gpu-dir'] ?? process.env.TITAN_GPU_DIR)
    : null;
  if (gpuProviderDir || options['gpu-dir']) {
    if (!gpuProviderDir || !gpuCheckoutDir) {
      fail('--gpu-provider and --gpu-dir (or TITAN_GPU_DIR) must be provided together');
    }
    const gpuRepo = options['gpu-repo'] ?? sourcesJson.titanGpu?.repo ?? ALLOWED_GPU_REPO;
    if (gpuRepo !== ALLOWED_GPU_REPO) fail(`unsupported --gpu-repo ${gpuRepo} (only ${ALLOWED_GPU_REPO} allowed)`);
    const gpuRevision = options['gpu-revision'] ?? sourcesJson.titanGpu?.sha;
    if (typeof gpuRevision !== 'string' || !HEX40.test(gpuRevision)) {
      fail(`--gpu-revision must be a 40-hex lowercase commit SHA (got ${String(gpuRevision)})`);
    }
    const gpuVersion = sourcesJson.titanGpu?.version ?? '0.3.0';
    verifyCleanGpuCheckout(gpuCheckoutDir, gpuRevision);
    const gpuLockRaw = read(path.join(gpuProviderDir, 'gpu.lock.json'));
    const gpuLockWrapper = JSON.parse(new TextDecoder().decode(gpuLockRaw));
    if (!gpuLockWrapper || typeof gpuLockWrapper !== 'object' || Array.isArray(gpuLockWrapper) ||
        !gpuLockWrapper.lock || typeof gpuLockWrapper.lock !== 'object' || Array.isArray(gpuLockWrapper.lock) ||
        !gpuLockWrapper.catalog || typeof gpuLockWrapper.catalog !== 'object' || Array.isArray(gpuLockWrapper.catalog) ||
        !gpuLockWrapper.archive || typeof gpuLockWrapper.archive !== 'object' || Array.isArray(gpuLockWrapper.archive)) {
      fail('gpu.lock.json must contain non-optional lock, archive, and catalog objects');
    }
    validateFormat2Lock('gpu', gpuLockWrapper, providerSha, sdkTargetAbiKey);
    const lock = gpuLockWrapper.lock;
    const gpuCatalogRaw = read(path.join(gpuProviderDir, 'gpu_catalog.bin'));
    const gpuCatalogSha = sha256(gpuCatalogRaw);
    if (gpuLockWrapper.catalog.path !== 'gpu_catalog.bin' || gpuLockWrapper.catalog.bytes !== gpuCatalogRaw.length) {
      fail(`gpu_catalog.bin (${gpuCatalogRaw.length} B) does not match gpu.lock.json catalog metadata`);
    }
    if (gpuCatalogSha !== lock.catalog_sha256) {
      fail(`gpu_catalog.bin (${gpuCatalogSha}) does not match gpu.lock.json (${lock.catalog_sha256})`);
    }
    const gpuArchiveGz = read(path.join(gpuProviderDir, 'gpu.a.gz'));
    let gpuArchiveRaw;
    try {
      gpuArchiveRaw = new Uint8Array(zlib.gunzipSync(gpuArchiveGz, { maxOutputLength: MAX_DECODED_BYTES }));
    } catch (error) {
      fail(`cannot gunzip gpu.a.gz: ${error.message}`);
    }
    if (gpuLockWrapper.archive.path !== 'gpu.a.gz' || gpuLockWrapper.archive.encoding !== 'gzip' ||
        gpuLockWrapper.archive.bytes !== gpuArchiveRaw.length) {
      fail(`gpu.a.gz decoded (${gpuArchiveRaw.length} B) does not match gpu.lock.json archive metadata`);
    }
    const gpuArchiveSha = sha256(gpuArchiveRaw);
    if (gpuArchiveSha !== lock.archive_sha256) {
      fail(`gpu.a.gz decoded payload (${gpuArchiveSha}) does not match gpu.lock.json (${lock.archive_sha256})`);
    }
    add('providers/gpu/gpu.lock.json', 1, gpuLockRaw);
    add('providers/gpu/gpu_catalog.bin', 1, gpuCatalogRaw);
    add('providers/gpu/gpu.a', 2, gpuArchiveRaw);
    for (const [srcName, assetPath] of GPU_BINDING_FILES) {
      add(assetPath, 2, read(path.join(gpuCheckoutDir, 'web', srcName)));
    }
    const gpuNoticesText = GPU_NOTICE_FILES.map(([rel, label]) => {
      const body = new TextDecoder().decode(read(path.join(gpuCheckoutDir, rel))).trimEnd();
      return `${'='.repeat(78)}\n${label}\n${'='.repeat(78)}\n\n${body}\n`;
    }).join('\n');
    add('licenses/gpu-NOTICES.txt', 2, text.encode(gpuNoticesText));
    providers = {
      ...(providers ?? {}),
      gpu: {
        id: 'gpu',
        repo: gpuRepo,
        revision: gpuRevision,
        version: gpuVersion,
        archiveName: 'gpu.a',
        lockPath: 'providers/gpu/gpu.lock.json',
        catalogPath: 'providers/gpu/gpu_catalog.bin',
        archivePath: 'providers/gpu/gpu.a',
        archiveSha256: gpuArchiveSha,
        catalogSha256: gpuCatalogSha,
        bindings: {
          webgl: 'providers/gpu/gpu-webgl.bindings.mjs',
        },
        noticesPath: 'licenses/gpu-NOTICES.txt',
      },
    };
  }

  const baseVersion = options.version ?? sourcesJson.playground?.version;
  const versionId = options.preview ? `${baseVersion}-preview-${randomBytes(4).toString('hex')}` : baseVersion;
  if (!isValidVersionId(versionId)) fail(`invalid playground version ${JSON.stringify(versionId)}`);
  for (const inputDir of [
    options['titan-bundle'], options['wasm-opt'],
    cuiProviderDir, cuiCheckoutDir, gpuProviderDir, gpuCheckoutDir,
  ]) {
    if (inputDir && pathsOverlap(out, inputDir)) {
      fail(`--out (${out}) overlaps input path (${path.resolve(inputDir)})`);
    }
  }
  const versionDir = path.join(out, versionId);
  if (fs.existsSync(versionDir) && !fs.existsSync(path.join(versionDir, OWNER_MARKER))) {
    fail(`refusing to overwrite existing unmanaged directory ${versionDir} (missing ${OWNER_MARKER})`);
  }

  fs.mkdirSync(out, { recursive: true });
  const staging = fs.mkdtempSync(path.join(out, '.staging-'));
  try {
    for (const name of ['titanc.mjs', 'titanc.runner.mjs', 'titanc.runner.worker.mjs', 'llvm_worker.mjs', 'wasm-opt.mjs']) {
      fs.writeFileSync(path.join(staging, name), assets.get(name).bytes);
    }
    const { parseBrowserTargetPack } = await import(pathToFileURL(path.join(staging, 'llvm_worker.mjs')).href);
    const parsedPack = parseBrowserTargetPack(assets.get('target.tpk').bytes);
    const parsedAbiKey = Buffer.from(parsedPack.abiKey).toString('hex');
    if (parsedPack.profile !== 'validation' || parsedAbiKey !== sdkTargetAbiKey) {
      fail(`target.tpk (${parsedPack.profile}/${parsedAbiKey}) does not match link-plan.json (validation/${sdkTargetAbiKey})`);
    }
    await probeToolchain(staging, assets, {
      schema: 3,
      version: versionId,
      titanRevision: options['titan-revision'],
      profile: 'validation',
      sdkArchiveSha256: providerSha,
      sdkAbsentSha256,
      sdkTargetAbiKey,
      sdkSqliteSha256,
      sdkStorageWorkerSha256,
      ...(providers ? { providers } : {}),
      assets: [],
    });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  const wires = new Map();
  const rows = [...assets.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(name => {
    const { tier, bytes } = assets.get(name);
    const encoding = encodingOf(name);
    const wire = encoding === 'gzip' ? canonicalGzip(bytes) : bytes;
    if (wire.length >= MAX_WIRE_BYTES) {
      fail(`${name}: wire size ${wire.length} bytes reaches/exceeds ${MAX_WIRE_BYTES} byte limit`);
    }
    wires.set(name, wire);
    return {
      path: name,
      tier,
      bytes: bytes.length,
      mime: mimeOf(name),
      encoding,
      wireBytes: wire.length,
    };
  });
  const manifestObj = {
    schema: 3,
    version: versionId,
    titanRevision: options['titan-revision'],
    profile: 'validation',
    sdkArchiveSha256: providerSha,
    sdkAbsentSha256,
    sdkTargetAbiKey,
    sdkSqliteSha256,
    sdkStorageWorkerSha256,
    ...(providers ? { providers } : {}),
    assets: rows,
  };
  const manifest = text.encode(JSON.stringify(manifestObj, null, 2) + '\n');
  if (manifest.length >= MAX_WIRE_BYTES) fail(`playground-assets.json reaches/exceeds ${MAX_WIRE_BYTES} byte limit`);
  // Stage the complete validated payload into an owned private sibling dir, then swap atomically (`P4C-3`).
  const publishStage = fs.mkdtempSync(path.join(out, `.publish-${versionId}-`));
  try {
    for (const row of rows) {
      const physical = row.encoding === 'gzip' ? `${row.path}.gz` : row.path;
      const file = path.join(publishStage, physical);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const wire = wires.get(row.path);
      fs.writeFileSync(file, wire);
      if (fs.statSync(file).size !== wire.length) fail(`staged ${physical} size mismatch after write`);
    }
    fs.writeFileSync(path.join(publishStage, 'playground-assets.json'), manifest);
    fs.writeFileSync(
      path.join(publishStage, OWNER_MARKER),
      JSON.stringify({ owner: 'titan-build-playground-assets', version: versionId }) + '\n',
    );
    publishStagedVersion({
      out,
      versionId,
      publishStage,
      manifest,
      siteManifestPath: options['site-manifest'] ?? null,
    });
  } finally {
    if (fs.existsSync(publishStage)) fs.rmSync(publishStage, { recursive: true, force: true });
  }
  console.log(`playground assets ${versionId} (${rows.length} files, schema 3) in ${versionDir}`);
  for (const row of rows) {
    let line = `  tier ${row.tier}  wire ${String(row.wireBytes).padStart(10)}  raw ${String(row.bytes).padStart(10)}  ${row.encoding.padEnd(8)}  ${row.path}`;
    if (options.measure) {
      const br = zlib.brotliCompressSync(assets.get(row.path).bytes, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: row.bytes },
      }).length;
      line += `  br11 ${br}`;
    }
    console.log(line);
  }
  const total = (tier, field) => rows.filter(row => row.tier === tier).reduce((sum, row) => sum + row[field], 0);
  console.log(`  tier 1 wire ${total(1, 'wireBytes')} / raw ${total(1, 'bytes')} bytes, tier 2 wire ${total(2, 'wireBytes')} / raw ${total(2, 'bytes')} bytes`);
}

/** Serves `directory` under `/playground/` like the CDN; resolves to the server. */
export function serveAssets(directory, port, host = '127.0.0.1') {
  const root = path.resolve(directory);
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const headers = { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'no-store' };
    const relative = decodeURIComponent(url.pathname).replace(/^\/playground\//, '');
    const file = path.join(root, relative);
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { ...headers, 'Access-Control-Allow-Methods': 'GET, HEAD' }).end();
      return;
    }
    if (!url.pathname.startsWith('/playground/') || !file.startsWith(root + path.sep) ||
        (request.method !== 'GET' && request.method !== 'HEAD') || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      response.writeHead(404, headers).end();
      return;
    }
    const bytes = fs.readFileSync(file);
    response.writeHead(200, { ...headers, 'Content-Type': mimeOf(file), 'Content-Length': bytes.length });
    response.end(request.method === 'HEAD' ? undefined : bytes);
  });
  const { promise, resolve, reject } = Promise.withResolvers();
  server.once('error', reject);
  server.listen(port, host, () => resolve(server));
  return promise;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'titan-bundle': { type: 'string' }, 'titan-revision': { type: 'string' }, 'wasm-opt': { type: 'string' },
      'cui-provider': { type: 'string' }, 'cui-dir': { type: 'string' },
      'cui-revision': { type: 'string' }, 'cui-repo': { type: 'string' },
      'gpu-provider': { type: 'string' }, 'gpu-dir': { type: 'string' },
      'gpu-revision': { type: 'string' }, 'gpu-repo': { type: 'string' },
      out: { type: 'string' }, version: { type: 'string' },
      preview: { type: 'boolean' }, 'site-manifest': { type: 'string' }, measure: { type: 'boolean' },
      dir: { type: 'string' }, port: { type: 'string' },
    },
  });
  if (positionals[0] === 'serve') {
    if (!values.dir) fail('serve needs --dir <staged-dir>');
    const port = Number(values.port ?? 4174);
    await serveAssets(values.dir, port);
    console.log(`serving ${path.resolve(values.dir)} at http://127.0.0.1:${port}/playground/`);
  } else if (positionals.length === 0) {
    await pack(values);
  } else {
    fail(`unknown command ${positionals[0]}`);
  }
}
