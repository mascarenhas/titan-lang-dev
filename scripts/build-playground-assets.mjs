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
const ALLOWED_CUI_REPO = 'mascarenhas/titan-cui';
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

async function probeToolchain(staging, assets, probeManifest) {
  const assetSource = {
    version: 'pack-probe',
    manifest: probeManifest,
    bytes: async name => assets.get(name).bytes,
    wasmModule: async name => WebAssembly.compile(assets.get(name).bytes),
    importModule: async name => import(pathToFileURL(path.join(staging, name)).href),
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
    // Negative pre-lld probes (P4D-1): wrong CUI digest, wrong SDK digest, and missing SDK anchor must fail closed.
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
      const built = await builder.build(probeFiles, toolchain);
      if (!built.providers?.includes('cui') || built.image.wasm.length === 0) {
        fail('pack-time CUI positive probe did not link cui.a cleanly');
      }
      // Verify link() rejects a tampered extra archive before invoking wasm-ld.
      const emitted = compiler.emit_c(probeFiles, '0'.repeat(64));
      let linkThrew = false;
      try {
        await toolchain.link(new Uint8Array(0), [], emitted.providers, [
          { id: 'cui', name: 'cui.a', bytes: new Uint8Array(4), sha256: badHex },
        ]);
      } catch (error) {
        linkThrew = error instanceof ToolchainError;
      }
      if (!linkThrew) fail('negative mounted-archive digest probe did not fail closed before wasm-ld');
    } finally {
      compiler.dispose();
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
  const sdkSqliteSha256 = sha256(assets.get('titan-sqlite3-service.wasm').bytes);
  const sdkStorageWorkerSha256 = sha256(assets.get('titan-storage-worker.mjs').bytes);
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
        !cuiLockWrapper.lock || typeof cuiLockWrapper.lock !== 'object' || Array.isArray(cuiLockWrapper.lock)) {
      fail('cui.lock.json must contain a nested lock object');
    }
    const lock = cuiLockWrapper.lock;
    if (lock.name !== 'cui.a' || lock.build_profile !== 'validation' || lock.abi !== '2' || lock.series !== '0.6') {
      fail(`unexpected cui.lock.json identity (${lock.name}/${lock.build_profile}/abi=${lock.abi}/series=${lock.series})`);
    }
    const cuiCatalogRaw = read(path.join(cuiProviderDir, 'cui_catalog.bin'));
    const cuiCatalogSha = sha256(cuiCatalogRaw);
    if (cuiLockWrapper.catalog && (cuiLockWrapper.catalog.path !== 'cui_catalog.bin' || cuiLockWrapper.catalog.bytes !== cuiCatalogRaw.length)) {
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
    if (cuiLockWrapper.archive && (cuiLockWrapper.archive.path !== 'cui.a.gz' || cuiLockWrapper.archive.encoding !== 'gzip' ||
        cuiLockWrapper.archive.bytes !== cuiArchiveRaw.length)) {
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

  const baseVersion = options.version ?? sourcesJson.playground?.version;
  const versionId = options.preview ? `${baseVersion}-preview-${randomBytes(4).toString('hex')}` : baseVersion;
  if (!isValidVersionId(versionId)) fail(`invalid playground version ${JSON.stringify(versionId)}`);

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
  const versionDir = path.join(out, versionId);
  fs.rmSync(versionDir, { recursive: true, force: true });
  fs.mkdirSync(versionDir, { recursive: true });
  for (const row of rows) {
    const physical = row.encoding === 'gzip' ? `${row.path}.gz` : row.path;
    const file = path.join(versionDir, physical);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, wires.get(row.path));
  }
  fs.writeFileSync(path.join(versionDir, 'playground-assets.json'), manifest);
  fs.writeFileSync(path.join(out, 'playground-assets.json'), manifest);
  if (options['site-manifest']) {
    fs.mkdirSync(path.dirname(path.resolve(options['site-manifest'])), { recursive: true });
    fs.writeFileSync(path.resolve(options['site-manifest']), manifest);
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
