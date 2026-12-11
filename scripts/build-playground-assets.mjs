#!/usr/bin/env node
// Packs one versioned playground asset set:
//
//   node scripts/build-playground-assets.mjs --titan-bundle <PLAYGROUND_OUT>
//     --titan-revision <sha> --wasm-opt <dir> --wasi-sdk <WASI_SDK_PATH>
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
import { gzipSync } from 'fflate';
import { readTar, writeTar } from '../src/playground/engine/tar.ts';
import {
  Builder, loadProviderCatalog, openCompiler, Toolchain, ToolchainError, verifyEmittedProviders,
} from '../src/playground/engine/toolchain.ts';
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// The pinned YoWASP release and the exact passages its bundle carries
// (resource table, virtual-FS path walk, output stream growth, and output tree
// export); the packer replaces only those passages and refuses any other input.
const YOWASP_VERSION = '22.0.0-git20695-13';
const YOWASP_BUNDLE_SHA256 = 'd0af4569bff0c5b50fa51916ebec3d8ec1f7e8721adadbcbb43207434e4305eb';
const YOWASP_RESOURCE_TABLE = `var modules = async (fetch3) => ({
  "llvm.core.wasm": await fetch3(new URL("./llvm.core.wasm", import.meta.url)).then(compileWasmModule),
  "llvm.core2.wasm": await fetch3(new URL("./llvm.core2.wasm", import.meta.url)).then(compileWasmModule),
  "llvm.core3.wasm": await fetch3(new URL("./llvm.core3.wasm", import.meta.url)).then(compileWasmModule),
  "llvm.core4.wasm": await fetch3(new URL("./llvm.core4.wasm", import.meta.url)).then(compileWasmModule)
});
var filesystem = async (fetch3) => ({
  "usr": await fetch3(new URL("./llvm-resources.tar", import.meta.url)).then((resp) => resp.arrayBuffer()).then(unpackTarFilesystem)
});
var totalSize = 104146055;
`;
const YOWASP_EXPORTS = `export {
  Exit,
  commands,
  runClang,
  runLLVM,
  version
};
`;

// `Directory.traverse` ignores `..`, so `nested/../other/deep.ffi.h` resolves
// to `nested/other/deep.ffi.h`; Titan's generated headers include their
// dependencies by such relative paths.
const YOWASP_TRAVERSE = `    let entry = this;
    let separatorAt = -1;
    do {
      if (entry instanceof File)
        throw "not-directory";
      const files = entry.files;
      separatorAt = path.indexOf("/");
      const segment = separatorAt === -1 ? path : path.substring(0, separatorAt);
      if (separatorAt === -1 && remove)
        delete files[segment];
      else if (segment === "" || segment === ".")
        ;
      else if (segment === "..")
        ;
      else if (Object.hasOwn(files, segment))
        entry = files[segment];
      else if (create === "directory" || create !== null && separatorAt !== -1)
        entry = files[segment] = new _Directory({});
      else if (create === "file")
        entry = files[segment] = new File(new Uint8Array());
      else if (create instanceof File || create instanceof _Directory)
        entry = files[segment] = create;
      else
        throw "no-entry";
      path = path.substring(separatorAt + 1);
`;
const PLAYGROUND_TRAVERSE = `    let entry = this;
    // Titan playground: \`..\` returns to the directory this lookup descended
    // from, and never climbs above the directory the lookup started in.
    const parents = [];
    let separatorAt = -1;
    do {
      if (entry instanceof File)
        throw "not-directory";
      const files = entry.files;
      separatorAt = path.indexOf("/");
      const segment = separatorAt === -1 ? path : path.substring(0, separatorAt);
      if (separatorAt === -1 && remove)
        delete files[segment];
      else if (segment === "" || segment === ".")
        ;
      else if (segment === "..")
        entry = parents.pop() ?? entry;
      else {
        parents.push(entry);
        if (Object.hasOwn(files, segment))
          entry = files[segment];
        else if (create === "directory" || create !== null && separatorAt !== -1)
          entry = files[segment] = new _Directory({});
        else if (create === "file")
          entry = files[segment] = new File(new Uint8Array());
        else if (create instanceof File || create instanceof _Directory)
          entry = files[segment] = create;
        else
          throw "no-entry";
      }
      path = path.substring(separatorAt + 1);
`;
// `@yowasp/runtime`'s `WriteStream.write` reallocates and copies the entire
// file on every write (O(N^2)), copying ~194 GB during a multi-TU build and
// hitting Chrome's PartitionAlloc/GC ~2.5x harder than Node. Grow capacity
// geometrically (O(N)) with buffer-ownership tracking and hole zero-fill, then
// trim over-allocated output buffers once when exporting the tree.
const YOWASP_WRITE_STREAM = `  write(contents) {
    const offset = Number(this.offset);
    const newData = new Uint8Array(Math.max(this.file.data.length, offset + contents.length));
    newData.set(this.file.data);
    newData.subarray(offset).set(contents);
    this.file.data = newData;
    this.offset += BigInt(contents.length);
  }
`;
const PLAYGROUND_WRITE_STREAM = `  write(contents) {
    // Titan playground: grow file backing storage geometrically (O(N)) rather
    // than reallocating and copying the whole file on every write (O(N^2)).
    const offset = Number(this.offset);
    const cur = this.file.data;
    if (contents.length === 0 && offset <= cur.length)
      return;
    const needed = Math.max(cur.length, offset + contents.length);
    let buf = cur.buffer;
    if (this.file._owned !== buf || cur.byteOffset !== 0 || needed > buf.byteLength) {
      let cap = Math.max(4096, this.file._owned === buf ? buf.byteLength : cur.length);
      while (cap < needed)
        cap *= 2;
      const grown = new Uint8Array(cap);
      grown.set(cur);
      buf = grown.buffer;
      this.file._owned = buf;
    }
    const view = new Uint8Array(buf, 0, needed);
    if (offset > cur.length)
      view.fill(0, cur.length, offset);
    view.set(contents, offset);
    this.file.data = view;
    this.offset += BigInt(contents.length);
  }
`;
const YOWASP_DIR_INTO_TREE = `    if (entry instanceof File)
      tree[filename] = decodeASCII && isASCII(entry.data) ? new TextDecoder().decode(entry.data) : entry.data;
`;
const PLAYGROUND_DIR_INTO_TREE = `    if (entry instanceof File) {
      // Trim geometrically over-allocated output buffers so callers/caches keep exact bytes.
      const data = entry._owned === entry.data.buffer && entry.data.byteLength !== entry.data.buffer.byteLength
        ? entry.data.slice()
        : entry.data;
      tree[filename] = decodeASCII && isASCII(data) ? new TextDecoder().decode(data) : data;
    }
`;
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
const LLVM_CORE_MODULES = ['llvm.core.wasm', 'llvm.core2.wasm', 'llvm.core3.wasm', 'llvm.core4.wasm'];
const THREE_VERSION = '0.187.0';

// Clang's own freestanding C headers (resource directory) that wasm32 C99 can
// include; target intrinsics and C++/GPU/offload trees stay out. The packer
// proves the kept set is closed under the resource headers' own #includes.
const CLANG_C_HEADER =
  /^(__(stddef|stdarg|float)_[a-z0-9_]+|float|inttypes|iso646|limits|stdalign|stdarg|stdatomic|stdbool|stdckdint|stdcountof|stddef|stddefer|stdint|stdnoreturn|tgmath|unwind|varargs|wasm_simd128)\.h$/;
const COMPILER_RT = 'lib/wasm32-unknown-wasip1/libclang_rt.builtins.a';
// Exactly the CRT and C libraries the reactor link names (`-lc`, `-lsetjmp`,
// `-lwasi-emulated-process-clocks`, `-lc-printscan-long-double`).
const WASI_LIBRARIES = ['crt1-reactor.o', 'libc.a', 'libsetjmp.a', 'libwasi-emulated-process-clocks.a',
  'libc-printscan-long-double.a'];
const WASI_CXX_DIRECTORIES = new Set(['c++', 'eh', 'noeh']);

const FFLATE_VERSION = '0.8.3';
const MAX_WIRE_BYTES = 25 * 1024 * 1024;
const MAX_DECODED_BYTES = 128 * 1024 * 1024;
const TITAN_TIER1 = ['titanc.mjs', 'titanc.wasm', 'stdlib_catalog.bin', 'analysis-target', 'absent-modules',
  'stdlib-sources.json'];
const TITAN_TIER2 = ['liblua.a', 'libtitan.a', 'libtitan-lpeglabel.a', 'headers.tar', 'link-plan.json',
  'titan-browser.mjs', 'titan-wasm-factory.mjs', 'titan-browser-vfs.mjs', 'titan-browser-sql.mjs',
  'titan-storage-worker.mjs', 'titan-sqlite3-service.wasm', 'titan-browser-process.mjs', 'titan-browser-thread.mjs'];
const SDK_ARCHIVES = ['titan.a', 'libtitan-lpeglabel.a', 'libtitan.a', 'liblua.a'];
const PLAYGROUND_MAX_MEMORY = 268435456;
// Upstream notice texts, verbatim: wasi-libc (WebAssembly/wasi-libc
// 2e6fb9d8ee0c, the revision in wasi-sdk 34's VERSION), LLVM release/22.x
// LICENSE.TXT, YoWASP/clang and YoWASP/runtime-js LICENSE.txt, and the
// licenses of nanotar and jco, whose code is bundled in YoWASP's bundle.js.
const NOTICES_DIR = path.join(ROOT, 'src', 'playground', 'engine', 'notices');
// The toolchain notices that cover code linked into every image.
const IMAGE_TOOLCHAIN_NOTICES = ['llvm-LICENSE.txt', 'wasi-libc-LICENSE.txt', 'wasi-libc-LICENSE-APACHE-LLVM.txt',
  'wasi-libc-LICENSE-APACHE.txt', 'wasi-libc-LICENSE-MIT.txt', 'wasi-libc-libc-top-half-musl-COPYRIGHT.txt',
  'wasi-libc-libc-bottom-half-cloudlibc-LICENSE.txt', 'wasi-libc-fts-musl-fts-COPYING.txt'];

// Pack-time placeholders for the driver's `-###` expansion; the engine
// substitutes each exact argument (engine/toolchain.ts).
const UNIT_SOURCE = '/work/PLAYGROUND_UNIT.c';
const UNIT_DIRECTORY = '/work/PLAYGROUND_UNIT_DIR';
const UNIT_OBJECT = '/PLAYGROUND_OBJECT.o';
const LINK_OUTPUT = '/PLAYGROUND_IMAGE.wasm';
const LINK_ENTRY = '/PLAYGROUND_ENTRY.o';
const LINK_UNITS = '/PLAYGROUND_UNITS.o';
const HEADERS_MOUNT = '/titan/headers';
const ARCHIVES_MOUNT = '/titan/lib';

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
  if (name.endsWith('.wasm') || name.endsWith('.a') || name.endsWith('.tar') || name.endsWith('_catalog.bin')) {
    return 'gzip';
  }
  return 'identity';
}

const GRAPH_MAGIC = Buffer.from('TITAN-GRAPH\0\x01', 'latin1');
const ANALYSIS_LIMIT = 64 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;

/** Decodes and validates a Titan `graphcodec` browser `analysis-target` descriptor. */
export function decodeAnalysisTarget(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < GRAPH_MAGIC.length + 32 + 5) throw new Error('truncated analysis-target descriptor');
  if (buf.length > GRAPH_MAGIC.length + 32 + ANALYSIS_LIMIT) {
    throw new Error(`analysis-target exceeds ${ANALYSIS_LIMIT} byte graph limit`);
  }
  if (!buf.subarray(0, GRAPH_MAGIC.length).equals(GRAPH_MAGIC)) throw new Error('incompatible analysis-target graph magic');
  const digest = buf.subarray(GRAPH_MAGIC.length, GRAPH_MAGIC.length + 32);
  const body = buf.subarray(GRAPH_MAGIC.length + 32);
  if (!createHash('sha256').update(body).digest().equals(digest)) throw new Error('analysis-target graph checksum mismatch');
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let pos = 0;
  const take = n => {
    if (n < 0 || pos + n > body.length) throw new Error('truncated analysis-target graph payload');
    const start = pos;
    pos += n;
    return start;
  };
  const u32 = () => view.getUint32(take(4), false);
  const nodeCount = u32();
  if (nodeCount > 128 || nodeCount > Math.floor((body.length - pos) / 6)) {
    throw new Error(`invalid analysis-target node count ${nodeCount}`);
  }
  const nodes = Array.from({ length: nodeCount }, () => Object.create(null));
  const value = () => {
    const tag = body[take(1)];
    if (tag === 0x6e) return null; // 'n'
    if (tag === 0x74) return true; // 't'
    if (tag === 0x66) return false; // 'f'
    if (tag === 0x73) { // 's'
      const len = u32();
      const start = take(len);
      return body.subarray(start, start + len).toString('utf8');
    }
    if (tag === 0x69) return view.getBigInt64(take(8), false); // 'i'
    if (tag === 0x64) return view.getFloat64(take(8), false); // 'd'
    if (tag === 0x72) { // 'r'
      const id = u32();
      if (id < 1 || id > nodeCount) throw new Error(`invalid analysis-target graph ref ${id}`);
      return nodes[id - 1];
    }
    throw new Error(`invalid analysis-target graph tag 0x${tag.toString(16)}`);
  };
  const root = value();
  let entryCount = 0;
  for (let i = 0; i < nodeCount; i++) {
    const count = u32();
    entryCount += count;
    if (entryCount > 1024 || count > Math.floor((body.length - pos) / 2)) {
      throw new Error('invalid analysis-target graph entry count');
    }
    if (value() !== null || value() !== null) throw new Error('unexpected metatable or annotations in analysis-target');
    let prevKey = null;
    for (let j = 0; j < count; j++) {
      const key = value();
      const item = value();
      if (typeof key !== 'string' || item === null) throw new Error('invalid analysis-target table entry');
      if (prevKey !== null && Buffer.compare(Buffer.from(prevKey, 'utf8'), Buffer.from(key, 'utf8')) >= 0) {
        throw new Error(`unsorted or duplicate analysis-target key ${key}`);
      }
      nodes[i][key] = item;
      prevKey = key;
    }
  }
  if (pos !== body.length) throw new Error('trailing bytes in analysis-target descriptor');
  if (!root || typeof root !== 'object' || Object.getPrototypeOf(root) !== null) {
    throw new Error('analysis-target root must be a table');
  }
  if (root.target !== 'browser' || root.build_profile !== 'validation') {
    throw new Error(`unexpected analysis-target (${String(root.target)}/${String(root.build_profile)})`);
  }
  if (typeof root.provider_sha256 !== 'string' || !HEX64.test(root.provider_sha256) ||
      typeof root.absent_sha256 !== 'string' || !HEX64.test(root.absent_sha256) ||
      !root.lua || typeof root.lua !== 'object' || typeof root.lua.headers_sha256 !== 'string' || !HEX64.test(root.lua.headers_sha256)) {
    throw new Error('analysis-target missing semantic digests');
  }
  return root;
}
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

function adaptYowaspBundle(bundle, totalSize) {
  if (sha256(bundle) !== YOWASP_BUNDLE_SHA256) fail('unexpected @yowasp/clang gen/bundle.js contents');
  const source = new TextDecoder().decode(bundle);
  const split = (haystack, needle, what) => {
    const parts = haystack.split(needle);
    if (parts.length !== 2) fail(`@yowasp/clang bundle no longer has its expected ${what}`);
    return parts;
  };
  const replace = (haystack, needle, replacement, what) => {
    const [before, after] = split(haystack, needle, what);
    return before + replacement + after;
  };
  let patched = replace(source, YOWASP_TRAVERSE, PLAYGROUND_TRAVERSE, 'directory traversal');
  patched = replace(patched, YOWASP_WRITE_STREAM, PLAYGROUND_WRITE_STREAM, 'WriteStream.write');
  patched = replace(patched, YOWASP_DIR_INTO_TREE, PLAYGROUND_DIR_INTO_TREE, 'directoryIntoTree');
  const [head, tail] = split(patched, YOWASP_RESOURCE_TABLE, 'resource table');
  const [body, end] = split(tail, YOWASP_EXPORTS, 'export list');
  // The asset manager owns fetching, verification, caching and progress; the
  // bundle only receives the compiled core modules and the resource archive.
  const table = `// Titan playground: verified, cached resources come from provideResources().
var playgroundResources = null;
function provideResources(resources) {
  playgroundResources = resources;
}
var modules = async () => playgroundResources.modules();
var filesystem = async () => ({
  "usr": unpackTarFilesystem(await playgroundResources.archive())
});
var totalSize = ${totalSize};
`;
  return text.encode(head + table + body + YOWASP_EXPORTS.replace('  version\n', '  version,\n  provideResources\n') + end);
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
function buildC99Archive(stockTar, wasiSdk) {
  const stock = new Map(readTar(stockTar).filter(entry => entry.type === 'file').map(entry => [entry.name, entry.data]));
  const files = new Map();
  const resourceHeaders = [...stock.keys()].filter(name => /^include\/[^/]+$/.test(name));
  for (const name of resourceHeaders) {
    if (CLANG_C_HEADER.test(name.slice('include/'.length))) files.set(name, stock.get(name));
  }
  // Closure: a kept header may include only kept resource headers or libc.
  const decoder = new TextDecoder();
  for (const [name, data] of files) {
    for (const match of decoder.decode(data).matchAll(/^\s*#\s*include(?:_next)?\s*[<"]([^>"]+)[>"]/gm)) {
      const target = `include/${match[1]}`;
      if (stock.has(target) && !files.has(target)) fail(`${name} includes dropped resource header ${match[1]}`);
    }
  }
  const builtins = stock.get(COMPILER_RT);
  if (!builtins) fail(`@yowasp/clang resources lack ${COMPILER_RT}`);
  files.set(COMPILER_RT, builtins);

  const sysroot = path.join(wasiSdk, 'share', 'wasi-sysroot');
  const version = fs.readFileSync(path.join(wasiSdk, 'VERSION'), 'utf8').split('\n')[0].trim();
  if (!/^34(\.|$)/.test(version)) fail(`wasi-sdk major 34 required, found ${version}`);
  const includeRoot = path.join(sysroot, 'include', 'wasm32-wasip1');
  const walk = (directory, relative) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!relative && WASI_CXX_DIRECTORIES.has(entry.name)) continue;
        walk(path.join(directory, entry.name), name);
      } else if (entry.isFile()) {
        files.set(`include/wasm32-wasip1/${name}`, read(path.join(directory, entry.name)));
      } else {
        fail(`unexpected sysroot entry ${path.join(directory, entry.name)}`);
      }
    }
  };
  walk(includeRoot, '');
  for (const library of WASI_LIBRARIES) {
    files.set(`lib/wasm32-wasip1/${library}`, read(path.join(sysroot, 'lib', 'wasm32-wasip1', library)));
  }
  return writeTar(files);
}

// Quoted argv of the in-process command line `clang -###` prints.
function driverCommand(output, tool) {
  for (const line of output.split('\n')) {
    const argv = [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match => match[1].replace(/\\(.)/g, '$1'));
    if (argv[0] === '' && argv[1] === tool) return argv.slice(1);
    if (argv[0] === tool) return argv;
  }
  fail(`clang -### printed no ${tool} command:\n${output}`);
}

function exactlyOnce(argv, value, what) {
  const count = argv.filter(arg => arg === value).length;
  if (count !== 1) fail(`${what}: expected ${value} once in the expanded command, found ${count}`);
}

async function expandRecipe(llvm, plan) {
  for (const key of ['compile_flags', 'include_roots', 'link_flags', 'optimizer_flags']) {
    if (!Array.isArray(plan[key]) || plan[key].some(item => typeof item !== 'string')) {
      fail(`link-plan.json: ${key} must be an array of strings`);
    }
  }
  const run = async (args, files) => {
    const chunks = [];
    const sink = bytes => { if (bytes) chunks.push(Buffer.from(bytes)); };
    try {
      await llvm.runLLVM(['clang', '-###', ...args], files, { stdout: sink, stderr: sink, fetchProgress: () => {} });
    } catch (error) {
      fail(`clang -### failed (${error.message}):\n${Buffer.concat(chunks).toString()}`);
    }
    return Buffer.concat(chunks).toString();
  };
  const includes = plan.include_roots.flatMap(root => ['-I', `${HEADERS_MOUNT}/${root}`]);
  const cc1 = driverCommand(await run(['--target=wasm32-wasip1', ...plan.compile_flags, ...includes,
    '-I', UNIT_DIRECTORY, '-c', UNIT_SOURCE, '-o', UNIT_OBJECT], { work: { 'PLAYGROUND_UNIT.c': '' } }), 'clang');
  if (cc1[1] !== '-cc1') fail('clang -### did not expand to an in-process -cc1 command');
  for (const value of [UNIT_SOURCE, UNIT_DIRECTORY, UNIT_OBJECT, 'PLAYGROUND_UNIT.c']) exactlyOnce(cc1, value, 'cc1');
  if (!cc1.includes('-O1')) fail('cc1: expected -O1 optimization flag for playground user C compilation');
  const placeholders = { 'PLAYGROUND_ENTRY.o': '', 'PLAYGROUND_UNITS.o': '' };
  const archives = Object.fromEntries(SDK_ARCHIVES.map(name => [name, '']));
  const ld = driverCommand(await run(['--target=wasm32-wasip1', ...plan.link_flags, '-o', LINK_OUTPUT, LINK_ENTRY,
    LINK_UNITS, ...SDK_ARCHIVES.map(name => `${ARCHIVES_MOUNT}/${name}`)],
  { ...placeholders, titan: { lib: archives } }), 'wasm-ld');
  for (const value of [LINK_OUTPUT, LINK_ENTRY, LINK_UNITS, `${ARCHIVES_MOUNT}/titan.a`]) exactlyOnce(ld, value, 'wasm-ld');
  const memory = ld.findIndex(arg => arg.startsWith('--max-memory='));
  if (memory === -1 || ld.findLastIndex(arg => arg.startsWith('--max-memory=')) !== memory) {
    fail('wasm-ld: expected exactly one --max-memory');
  }
  ld[memory] = `--max-memory=${PLAYGROUND_MAX_MEMORY}`;
  if (ld.some(arg => arg === '--allow-undefined' || arg.includes('-group'))) {
    fail('wasm-ld: the link must not allow undefined symbols or use archive groups');
  }
  // Playground override (CONTRACTS.md §1, option B): no post-link Binaryen
  // optimization level. On a 9 MB validation image `-O1` costs ~10 s per Run;
  // `--debuginfo --stack-check` and every feature flag stay as planned.
  const levels = plan.optimizer_flags.filter(arg => /^-O/.test(arg));
  if (levels.length !== 1 || levels[0] !== '-O1') fail(`link-plan.json: expected one -O1 optimizer level, found ${levels}`);
  const wasmOpt = plan.optimizer_flags.filter(arg => arg !== '-O1');
  for (const flag of ['--debuginfo', '--stack-check']) {
    if (!wasmOpt.includes(flag)) fail(`link-plan.json: optimizer flags lack ${flag}`);
  }
  return {
    yowasp: YOWASP_VERSION,
    cc1,
    wasmLd: ld,
    wasmOpt,
    headers: { mount: HEADERS_MOUNT, roots: plan.include_roots },
    archives: { mount: ARCHIVES_MOUNT, names: SDK_ARCHIVES, sdkAnchor: `${ARCHIVES_MOUNT}/titan.a` },
    placeholders: {
      unitSource: UNIT_SOURCE, unitDirectory: UNIT_DIRECTORY, unitObject: UNIT_OBJECT,
      unitMainFile: 'PLAYGROUND_UNIT.c', linkOutput: LINK_OUTPUT, linkEntry: LINK_ENTRY, linkUnits: LINK_UNITS,
    },
  };
}

// Translation units compiled through the engine's own Toolchain (packed
// recipe, sysroot, SDK headers and the adapted YoWASP filesystem), so a broken
// archive, flag set or path walk fails the pack. The `..` probes carry a
// decoy header where an ignored `..` would land.
const PROBES = [
  ['probe.c', {
    'probe.c': '#include <stdio.h>\n#include <setjmp.h>\n#include "lua.h"\n#include "lauxlib.h"\n#include "titan.h"\n' +
      'int playground_probe(lua_State *L) { jmp_buf j; if (setjmp(j)) return 1; lua_pushinteger(L, 1);' +
      ' return snprintf(0, 0, "%d", 1); }\n',
  }],
  ['nested/util.c', {
    'nested/util.c': '#include "util.ffi.h"\nint util_probe(void) { return UTIL_VALUE; }\n',
    'nested/util.ffi.h': '#include "../other/deep.ffi.h"\n#define UTIL_VALUE (DEEP_VALUE + 1)\n',
    'nested/other/deep.ffi.h': '#error "`..` was ignored"\n',
    'other/deep.ffi.h': '#define DEEP_VALUE 41\n',
  }],
  ['.titan-links/main/synthetic/main__entrypoint.c', {
    '.titan-links/main/synthetic/main__entrypoint.c': '#include "../../../other/deep.ffi.h"\nint entry_probe(void) { return DEEP_VALUE; }\n',
    '.titan-links/main/synthetic/other/deep.ffi.h': '#error "`..` was ignored"\n',
    'other/deep.ffi.h': '#define DEEP_VALUE 41\n',
  }],
];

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
      if (name !== 'llvm.mjs') return mod;
      return {
        ...mod,
        runLLVM: (args, files, opts) => {
          if (Array.isArray(args) && args[0] === 'wasm-ld') lldCalls++;
          return mod.runLLVM(args, files, opts);
        },
      };
    },
  };
  const toolchain = await Toolchain.open(assetSource);
  for (const [key, files] of PROBES) {
    try {
      const object = await toolchain.compile(files, key);
      if (object.length === 0) fail(`probe ${key} produced an empty object`);
      if (object.byteOffset !== 0 || object.byteLength !== object.buffer.byteLength) {
        fail(`probe ${key} returned an untrimmed object buffer (${object.byteLength}/${object.buffer.byteLength})`);
      }
    } catch (error) {
      fail(`probe ${key}: ${error.message}`);
    }
  }
  if (probeManifest.providers?.cui) {
    const cuiDesc = probeManifest.providers.cui;
    // Negative pre-lld probes (P4D-1): wrong CUI digest, wrong SDK digest, and missing/duplicate SDK anchor must fail closed.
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
    // Positive pack-time CUI compile + link probe through real titanc.wasm + YoWASP clang/lld + wasm-opt.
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
      // P4C-5: verify loadProviderArchive returns an opaque handle with no exposed writable bytes,
      // and link() rejects forged handles carrying an UNCHANGED valid digest label BEFORE wasm-ld runs.
      const authHandle = await toolchain.loadProviderArchive('cui');
      if ('bytes' in authHandle) fail('loadProviderArchive leaked writable archive bytes on its public handle');
      const emitted = compiler.emit_c(probeFiles, '0'.repeat(64));
      lldCalls = 0;
      let linkThrew = false;
      try {
        await toolchain.link(new Uint8Array(0), [], emitted.providers, [
          { id: 'cui', name: 'cui.a', sha256: cuiDesc.archiveSha256 },
        ]);
      } catch (error) {
        linkThrew = error instanceof ToolchainError && /not authenticated by this Toolchain/.test(error.message);
      }
      if (!linkThrew) fail('negative forged-handle/unchanged-label link probe did not fail closed');
      if (lldCalls !== 0) fail(`negative link probe invoked wasm-ld ${lldCalls} time(s) instead of 0`);
    } finally {
      compiler.dispose();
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

    // Positive pack-time gpu-only (gpu.math) probe: must link gpu.a alone (no cui.a) and NOT grant WebGL2.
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
      // Verify forged gpu archive handle is rejected before wasm-ld runs.
      const authGpuHandle = await toolchain.loadProviderArchive('gpu');
      if ('bytes' in authGpuHandle) fail('loadProviderArchive("gpu") leaked writable archive bytes');
      const emittedMath = gpuOnlyCompiler.emit_c(mathProbeFiles, '0'.repeat(64));
      lldCalls = 0;
      let forgedThrew = false;
      try {
        await toolchain.link(new Uint8Array(0), [], emittedMath.providers, [
          { id: 'gpu', name: 'gpu.a', sha256: gpuDesc.archiveSha256 },
        ]);
      } catch (error) {
        forgedThrew = error instanceof ToolchainError && /not authenticated by this Toolchain/.test(error.message);
      }
      if (!forgedThrew || lldCalls !== 0) fail('negative forged gpu archive handle probe did not fail closed before lld');
    } finally {
      gpuOnlyCompiler.dispose();
    }

    // Positive pack-time cui+gpu probe when both providers are present: verifies [gpu.a, cui.a, titan.a] order + gpuWebgl=true.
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
        comboCompiler.dispose();
      }
    }
  }
}

async function loadAdaptedLlvm(staging, assets) {
  for (const name of ['llvm.mjs', 'wasm-opt.mjs', 'titanc.mjs']) {
    if (assets.has(name)) fs.writeFileSync(path.join(staging, name), assets.get(name).bytes);
  }
  const llvm = await import(pathToFileURL(path.join(staging, 'llvm.mjs')).href);
  llvm.provideResources({
    modules: async () => Object.fromEntries(await Promise.all(LLVM_CORE_MODULES.map(async name =>
      [name, await WebAssembly.compile(assets.get(name).bytes)]))),
    archive: async () => assets.get('llvm-resources-c99.tar').bytes.slice().buffer,
  });
  return llvm;
}

async function pack(options) {
  for (const key of ['titan-bundle', 'titan-revision', 'wasm-opt', 'wasi-sdk', 'out']) {
    if (!options[key]) fail(`missing --${key}`);
  }
  if (!/^[0-9a-f]{7,40}$/.test(options['titan-revision'])) fail('--titan-revision must be a git commit id');
  const fflateVersion = readJson(path.join(ROOT, 'node_modules', 'fflate', 'package.json')).version;
  if (fflateVersion !== FFLATE_VERSION) fail(`fflate ${FFLATE_VERSION} required, found ${fflateVersion}`);
  const bundle = path.resolve(options['titan-bundle']);
  const out = path.resolve(options.out);
  const assets = new Map();
  const add = (name, tier, bytes) => {
    if (name.endsWith('.gz')) fail(`${name}: logical asset path must not end in .gz`);
    if (bytes.length > MAX_DECODED_BYTES) fail(`${name}: decoded size ${bytes.length} exceeds ${MAX_DECODED_BYTES} bytes`);
    if (assets.has(name)) fail(`duplicate asset ${name}`);
    assets.set(name, { tier, bytes });
  };
  const yowasp = path.join(ROOT, 'node_modules', '@yowasp', 'clang');
  const yowaspVersion = readJson(path.join(yowasp, 'package.json')).version;
  if (yowaspVersion !== YOWASP_VERSION) fail(`@yowasp/clang ${YOWASP_VERSION} required, found ${yowaspVersion}`);
  for (const name of LLVM_CORE_MODULES) add(name, 2, read(path.join(yowasp, 'gen', name)));
  add('llvm-resources-c99.tar', 2, buildC99Archive(read(path.join(yowasp, 'gen', 'llvm-resources.tar')),
    path.resolve(options['wasi-sdk'])));
  const resourceBytes = [...LLVM_CORE_MODULES, 'llvm-resources-c99.tar']
    .reduce((sum, name) => sum + assets.get(name).bytes.length, 0);
  add('llvm.mjs', 2, adaptYowaspBundle(read(path.join(yowasp, 'gen', 'bundle.js')), resourceBytes));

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
  // YoWASP (Apache-2.0 package, ISC runtime, bundled nanotar and jco glue),
  // LLVM for Clang/LLD/compiler-rt, and wasi-libc for the packed sysroot.
  for (const name of fs.readdirSync(NOTICES_DIR).sort()) add(`licenses/toolchain/${name}`, 2, read(path.join(NOTICES_DIR, name)));

  for (const name of TITAN_TIER1) add(name, 1, read(path.join(bundle, name)));
  for (const name of TITAN_TIER2) add(name, 2, read(path.join(bundle, name)));
  const linkPlan = readJson(path.join(bundle, 'link-plan.json'));
  const providerPlan = linkPlan.provider_archive;
  if (!providerPlan || providerPlan.path !== 'titan.a.gz' || providerPlan.encoding !== 'gzip') {
    fail('link-plan.json must describe gzip provider_archive titan.a.gz');
  }
  const providerGz = read(path.join(bundle, 'titan.a.gz'));
  let providerRaw;
  try {
    providerRaw = new Uint8Array(zlib.gunzipSync(providerGz, { maxOutputLength: MAX_DECODED_BYTES }));
  } catch (error) {
    fail(`cannot gunzip titan.a.gz: ${error.message}`);
  }
  const providerSha = sha256(providerRaw);
  if (providerRaw.length !== providerPlan.bytes || providerSha !== providerPlan.sha256) {
    fail(`titan.a.gz decoded payload (${providerRaw.length} B, ${providerSha}) does not match link-plan.json`);
  }
  let analysis;
  try {
    analysis = decodeAnalysisTarget(assets.get('analysis-target').bytes);
  } catch (error) {
    fail(`invalid analysis-target descriptor: ${error.message}`);
  }
  if (analysis.provider_sha256 !== providerSha) {
    fail(`analysis-target provider_sha256 (${analysis.provider_sha256}) does not match titan.a (${providerSha})`);
  }
  const absentSha = sha256(assets.get('absent-modules').bytes);
  if (analysis.absent_sha256 !== absentSha) {
    fail(`analysis-target absent_sha256 (${analysis.absent_sha256}) does not match absent-modules (${absentSha})`);
  }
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
    const cuiVersion = sourcesJson.titanCui?.version ?? '0.1.0';
    verifyCleanCuiCheckout(cuiCheckoutDir, cuiRevision);
    const cuiLockRaw = read(path.join(cuiProviderDir, 'cui.lock.json'));
    const cuiLockWrapper = JSON.parse(new TextDecoder().decode(cuiLockRaw));
    if (!cuiLockWrapper || typeof cuiLockWrapper !== 'object' || Array.isArray(cuiLockWrapper) ||
        !cuiLockWrapper.lock || typeof cuiLockWrapper.lock !== 'object' || Array.isArray(cuiLockWrapper.lock) ||
        !cuiLockWrapper.catalog || typeof cuiLockWrapper.catalog !== 'object' || Array.isArray(cuiLockWrapper.catalog) ||
        !cuiLockWrapper.archive || typeof cuiLockWrapper.archive !== 'object' || Array.isArray(cuiLockWrapper.archive)) {
      fail('cui.lock.json must contain non-optional lock, archive, and catalog objects');
    }
    const lock = cuiLockWrapper.lock;
    if (lock.name !== 'cui.a' || lock.build_profile !== 'validation' || lock.abi !== '2' || lock.series !== '0.6' ||
        typeof lock.release !== 'string' || !lock.release ||
        typeof lock.target_fingerprint_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(lock.target_fingerprint_sha256)) {
      fail(`unexpected cui.lock.json identity (${lock.name}/${lock.build_profile}/abi=${lock.abi}/series=${lock.series})`);
    }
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
    const gpuVersion = sourcesJson.titanGpu?.version ?? '0.1.0';
    verifyCleanGpuCheckout(gpuCheckoutDir, gpuRevision);
    const gpuLockRaw = read(path.join(gpuProviderDir, 'gpu.lock.json'));
    const gpuLockWrapper = JSON.parse(new TextDecoder().decode(gpuLockRaw));
    if (!gpuLockWrapper || typeof gpuLockWrapper !== 'object' || Array.isArray(gpuLockWrapper) ||
        !gpuLockWrapper.lock || typeof gpuLockWrapper.lock !== 'object' || Array.isArray(gpuLockWrapper.lock) ||
        !gpuLockWrapper.catalog || typeof gpuLockWrapper.catalog !== 'object' || Array.isArray(gpuLockWrapper.catalog) ||
        !gpuLockWrapper.archive || typeof gpuLockWrapper.archive !== 'object' || Array.isArray(gpuLockWrapper.archive)) {
      fail('gpu.lock.json must contain non-optional lock, archive, and catalog objects');
    }
    const lock = gpuLockWrapper.lock;
    if (lock.name !== 'gpu.a' || lock.build_profile !== 'validation' || lock.abi !== '2' || lock.series !== '0.6' ||
        typeof lock.release !== 'string' || !lock.release ||
        typeof lock.target_fingerprint_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(lock.target_fingerprint_sha256)) {
      fail(`unexpected gpu.lock.json identity (${lock.name}/${lock.build_profile}/abi=${lock.abi}/series=${lock.series})`);
    }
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
    options['titan-bundle'], options['wasm-opt'], options['wasi-sdk'],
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
    const llvm = await loadAdaptedLlvm(staging, assets);
    const recipe = await expandRecipe(llvm, linkPlan);
    add('llvm-recipe.json', 2, text.encode(JSON.stringify(recipe, null, 2) + '\n'));
    await probeToolchain(staging, assets, {
      schema: 2,
      version: versionId,
      titanRevision: options['titan-revision'],
      profile: 'validation',
      sdkArchiveSha256: providerSha,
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
    const wire = encoding === 'gzip' ? gzipSync(bytes, { level: 9, mtime: 0 }) : bytes;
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
    schema: 2,
    version: versionId,
    titanRevision: options['titan-revision'],
    profile: 'validation',
    sdkArchiveSha256: providerSha,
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
  console.log(`playground assets ${versionId} (${rows.length} files, schema 2) in ${versionDir}`);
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
      'wasi-sdk': { type: 'string' }, 'cui-provider': { type: 'string' }, 'cui-dir': { type: 'string' },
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
