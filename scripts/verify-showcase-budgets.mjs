#!/usr/bin/env node
// Reproducible #468 §4 showcase frame-budget & zero-resource teardown gate.
//
// Builds `mini-react`, `huygens-lander`, and `gravity-assist` against a staged
// playground asset directory, runs each at 640x400 in headless Chromium with
// `addInitScript` instrumentation over WebAssembly imports, requestAnimationFrame,
// EventTarget listeners, ResizeObserver, and WebGL2 resources, and verifies:
//   - Warmed 180-frame active-flight rAF-to-present: median <= 8.0 ms, p95 <= 16.0 ms
//   - Peak synchronous bridge crossings per frame:
//       huygens-lander <= 75 / frame
//       gravity-assist <= 30 / frame (both 1x and 4x multi-tick speed)
//   - Clean `dispose()` teardown: 0 leaked DOM listeners, 0 leaked ResizeObservers,
//     0 leaked rAF callbacks, 0 leaked WebGL2 buffers/user-textures/VAOs/programs,
//     0 residual DOM nodes, 0 runtime errors.
//
// Usage:
//   node scripts/verify-showcase-budgets.mjs --assets <dir> [--chrome <path>]

import fs from 'node:fs';
import http from 'node:http';
import moduleApi from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';
import { chromium } from 'playwright-core';
import { Builder, openCompiler, Toolchain } from '../src/playground/engine/toolchain.ts';
import { mimeOf } from './build-playground-assets.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const { values: options } = parseArgs({
  options: {
    assets: { type: 'string' },
    chrome: { type: 'string' },
    frames: { type: 'string' },
  },
});

if (!options.assets) {
  console.error('usage: node scripts/verify-showcase-budgets.mjs --assets <dir> [--chrome <path>] [--frames 180]');
  process.exit(1);
}

const MEASURED_FRAMES = Number(options.frames ?? 180);
const WARMUP_FRAMES = 30;
const CHROME = options.chrome ?? process.env.TITAN_CHROME ?? '/var/home/mascarenhas/.local/chrome-headless-shell-linux64/chrome-headless-shell';

// Support `?raw` imports when loading `src/playground/examples/index.ts` under Node.
moduleApi.registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('?raw')) return nextLoad(url, context);
    const source = fs.readFileSync(fileURLToPath(url.slice(0, -4)), 'utf8');
    return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(source) + ';' };
  },
});

const { findExample } = await import(pathToFileURL(path.join(ROOT, 'src/playground/examples/index.ts')).href);

const assetsRoot = path.resolve(options.assets);
const pointer = JSON.parse(fs.readFileSync(path.join(assetsRoot, 'playground-assets.json'), 'utf8'));
const versionDir = path.join(assetsRoot, pointer.version);
const manifest = JSON.parse(fs.readFileSync(path.join(versionDir, 'playground-assets.json'), 'utf8'));
const assetRows = new Map(manifest.assets.map(row => [row.path, row]));

function loadAssetBytes(logicalPath) {
  const row = assetRows.get(logicalPath);
  if (!row) throw new Error(`missing asset ${logicalPath}`);
  const physical = row.encoding === 'gzip' ? `${logicalPath}.gz` : logicalPath;
  const raw = fs.readFileSync(path.join(versionDir, physical));
  return row.encoding === 'gzip' ? new Uint8Array(zlib.gunzipSync(raw)) : new Uint8Array(raw);
}

const nodeAssetSource = {
  version: manifest.version,
  async bytes(logicalPath) { return loadAssetBytes(logicalPath); },
  async wasmModule(logicalPath) { return WebAssembly.compile(loadAssetBytes(logicalPath)); },
  async importModule(logicalPath) {
    const file = path.join(versionDir, logicalPath);
    return import(pathToFileURL(file).href);
  },
};

console.log(`showcase budgets: playground ${manifest.version} (titan ${manifest.titanRevision}), ${MEASURED_FRAMES} warmed frames at 640x400`);

const compiler = await openCompiler(nodeAssetSource);
const toolchain = await Toolchain.open(nodeAssetSource);
const builder = new Builder(compiler, manifest.version);

const SLUGS = ['mini-react', 'huygens-lander', 'gravity-assist'];
const builds = new Map();
for (const slug of SLUGS) {
  const example = findExample(slug);
  if (!example) throw new Error(`missing example ${slug}`);
  const build = await builder.build(example.files, toolchain);
  builds.set(slug, { example, build });
  console.log(`  built ${slug}: check ${build.ms.check.toFixed(0)} ms, compile ${build.ms.compile.toFixed(0)} ms, link ${build.ms.link.toFixed(0)} ms`);
}

const threeModuleBytes = loadAssetBytes('vendor/three.module.js');
const threeCoreBytes = loadAssetBytes('vendor/three.core.js');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'titan-budgets-'));
for (const [slug, { example, build }] of builds) {
  const dir = path.join(scratch, slug);
  fs.mkdirSync(path.join(dir, 'vendor'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app.mjs'), build.image.mjs);
  fs.writeFileSync(path.join(dir, 'app.wasm'), build.image.wasm);
  fs.writeFileSync(path.join(dir, 'app.wasm.trace.gz'), build.image.trace);
  fs.writeFileSync(path.join(dir, 'generated.bindings.mjs'), build.generatedBindings.combined);
  fs.writeFileSync(path.join(dir, 'vendor/three.module.js'), threeModuleBytes);
  fs.writeFileSync(path.join(dir, 'vendor/three.core.js'), threeCoreBytes);
  const needsCanvas = example.previewMode === 'canvas2d' || example.previewMode === 'three';
  const importMap = example.previewMode === 'three'
    ? '<script type="importmap">{"imports":{"three":"./vendor/three.module.js"}}</script>'
    : '';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${slug} budget harness</title>
${importMap}
<style>
html, body { margin: 0; padding: 0; width: 640px; height: 400px; overflow: hidden; background: #060807; }
#stage { width: 640px; height: 400px; box-sizing: border-box; }
#stage > canvas { display: block; width: 640px; height: 400px; }
</style>
</head>
<body>
<main id="stage" tabindex="0"></main>
<script type="module">
import create from "./app.mjs";
import * as genMod from "./generated.bindings.mjs";

const stage = document.getElementById("stage");
const canvas = document.createElement("canvas");
canvas.width = 640;
canvas.height = 400;
${needsCanvas ? 'stage.append(canvas);' : ''}
const baselineStageChildren = stage.children.length;
const controller = new AbortController();
const host = { root: stage, canvas, signal: controller.signal };
const { bindings, reflection } = genMod.composeBindings(
  genMod.createGenerated(host, { allowAmbient: true }),
);

let instance = null;
let disposing = false;
window.__startShowcase = async () => {
  window.__BUDGET__.markBaseline();
  instance = create({
    bindings,
    ...(reflection !== undefined ? { reflection } : {}),
    directBlobBorrow: true,
    requireTrace: true,
    stdout() {},
    stderr() {},
    onNotificationError({ kind, error }) { window.__BUDGET__.errors.push(kind + ": " + String(error)); },
    onEngineFailure({ kind, cause }) { window.__BUDGET__.errors.push("engine " + kind + ": " + String(cause)); },
  });
  await instance.initialize();
  window.__showcaseReady = true;
  instance.run([]).catch(err => {
    if (!disposing) window.__BUDGET__.errors.push(String(err));
  });
};

window.__disposeShowcase = async () => {
  disposing = true;
  controller.abort();
  if (instance) await instance.dispose();
  return {
    ...window.__BUDGET__.snapshotResources(),
    extraStageChildren: stage.children.length - baselineStageChildren,
    errors: [...window.__BUDGET__.errors],
  };
};

window.__harnessLoaded = true;
</script>
</body>
</html>`;
  fs.writeFileSync(path.join(dir, 'index.html'), html);
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
  const full = path.join(scratch, urlPath);
  if (!full.startsWith(scratch + path.sep) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404).end('not found');
    return;
  }
  const ext = path.extname(full);
  const type = ext === '.html' ? 'text/html; charset=utf-8' : mimeOf(full);
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(fs.readFileSync(full));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: [
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
  ],
});

const failures = [];
function check(ok, msg) {
  if (!ok) {
    failures.push(msg);
    console.error(`  FAIL ${msg}`);
  } else {
    console.log(`  PASS ${msg}`);
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

async function openInstrumentedPage() {
  const context = await browser.newContext({ viewport: { width: 640, height: 400 } });
  await context.addInitScript(() => {
    const state = {
      liveListeners: [],
      liveResizeObservers: 0,
      pendingRafs: new Set(),
      liveBuffers: new Set(),
      liveTextures: new Set(),
      userTextures: new Set(),
      userTexturesCreated: 0,
      liveVAOs: new Set(),
      livePrograms: new Set(),
      curOps: { total: 0, hostOp: 0, hostCall: 0, bytesSink: 0, glSubCalls: 0, glSubBytes: 0, glSubMaxOffset: 0 },
      prevRafT0: 0,
      lastWorkEnd: 0,
      hasPrevRaf: false,
      recording: false,
      frames: [],
      errors: [],
    };

    // 1. Track EventTarget listeners (per target+type+listener+capture),
    // accounting for explicit removeEventListener, `{ signal }` abort, and `{ once: true }` firing.
    const origAdd = EventTarget.prototype.addEventListener;
    const origRemove = EventTarget.prototype.removeEventListener;
    const captureOf = opts => (typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture));
    const isOnce = opts => (typeof opts === 'object' && opts !== null && Boolean(opts.once));
    const removeEntry = entry => {
      const idx = state.liveListeners.indexOf(entry);
      if (idx >= 0) state.liveListeners.splice(idx, 1);
    };
    let trackingListeners = false;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (trackingListeners && listener) {
        const cap = captureOf(options);
        const once = isOnce(options);
        if (!state.liveListeners.some(e => e.target === this && e.type === type && e.listener === listener && e.cap === cap)) {
          const entry = {
            target: this,
            targetName: this?.constructor?.name ?? typeof this,
            type,
            listener,
            cap,
          };
          state.liveListeners.push(entry);
          const sig = typeof options === 'object' && options ? options.signal : null;
          if (sig && typeof sig.addEventListener === 'function') {
            origAdd.call(sig, 'abort', () => removeEntry(entry), { once: true });
          }
          if (once && typeof listener === 'function') {
            const wrapped = function (...args) {
              removeEntry(entry);
              return listener.apply(this, args);
            };
            entry.wrapped = wrapped;
            return origAdd.call(this, type, wrapped, options);
          }
        }
      }
      return origAdd.call(this, type, listener, options);
    };
    EventTarget.prototype.removeEventListener = function (type, listener, options) {
      if (listener) {
        const cap = captureOf(options);
        const idx = state.liveListeners.findIndex(e => e.target === this && e.type === type && e.listener === listener && e.cap === cap);
        if (idx >= 0) {
          const entry = state.liveListeners[idx];
          state.liveListeners.splice(idx, 1);
          if (entry.wrapped) return origRemove.call(this, type, entry.wrapped, options);
        }
      }
      return origRemove.call(this, type, listener, options);
    };

    // 2. Track ResizeObserver instances
    if (typeof ResizeObserver === 'function') {
      const observedSet = new WeakMap();
      const origObserve = ResizeObserver.prototype.observe;
      const origUnobserve = ResizeObserver.prototype.unobserve;
      const origDisconnect = ResizeObserver.prototype.disconnect;
      ResizeObserver.prototype.observe = function (target, opts) {
        let s = observedSet.get(this);
        if (!s) { s = new Set(); observedSet.set(this, s); }
        if (!s.has(target)) { s.add(target); state.liveResizeObservers++; }
        return origObserve.call(this, target, opts);
      };
      ResizeObserver.prototype.unobserve = function (target) {
        const s = observedSet.get(this);
        if (s && s.delete(target)) state.liveResizeObservers--;
        return origUnobserve.call(this, target);
      };
      ResizeObserver.prototype.disconnect = function () {
        const s = observedSet.get(this);
        if (s) { state.liveResizeObservers -= s.size; s.clear(); }
        return origDisconnect.call(this);
      };
    }

    // 3. Track WebGL2 buffers, textures (distinguishing user scene DataTextures uploaded via
    // texStorage2D/texImage2D with >1x1 size from Three.js WebGLState's 4 static 1x1 emptyTextures),
    // VAOs, and programs.
    if (typeof WebGL2RenderingContext === 'function') {
      const proto = WebGL2RenderingContext.prototype;
      const boundTex2D = new WeakMap();
      const origBindTex = proto.bindTexture;
      const origTexImg2D = proto.texImage2D;
      const origTexStorage2D = proto.texStorage2D;
      const markUserTex = (ctx, target, width, height) => {
        if (target === ctx.TEXTURE_2D && (width > 1 || height > 1)) {
          const tex = boundTex2D.get(ctx);
          if (tex && !state.userTextures.has(tex)) {
            state.userTextures.add(tex);
            state.userTexturesCreated++;
          }
        }
      };
      proto.bindTexture = function (target, tex) {
        if (target === this.TEXTURE_2D) boundTex2D.set(this, tex);
        return origBindTex.call(this, target, tex);
      };
      proto.texImage2D = function (...args) {
        const width = args.length >= 6 && typeof args[3] === 'number' ? args[3] : 0;
        const height = args.length >= 6 && typeof args[4] === 'number' ? args[4] : 0;
        markUserTex(this, args[0], width, height);
        return origTexImg2D.apply(this, args);
      };
      if (typeof origTexStorage2D === 'function') {
        proto.texStorage2D = function (target, levels, internalFormat, width, height) {
          markUserTex(this, target, width, height);
          return origTexStorage2D.call(this, target, levels, internalFormat, width, height);
        };
      }
      const trackPair = (createName, deleteName, set, extraDelete = null) => {
        const origCreate = proto[createName];
        const origDelete = proto[deleteName];
        if (typeof origCreate !== 'function' || typeof origDelete !== 'function') return;
        proto[createName] = function (...args) {
          const obj = origCreate.apply(this, args);
          if (obj) set.add(obj);
          return obj;
        };
        proto[deleteName] = function (obj, ...rest) {
          if (obj) {
            set.delete(obj);
            if (extraDelete) extraDelete(obj);
          }
          return origDelete.call(this, obj, ...rest);
        };
      };
      trackPair('createBuffer', 'deleteBuffer', state.liveBuffers);
      trackPair('createTexture', 'deleteTexture', state.liveTextures, obj => state.userTextures.delete(obj));
      trackPair('createVertexArray', 'deleteVertexArray', state.liveVAOs);
      trackPair('createProgram', 'deleteProgram', state.livePrograms);
      const origBufferSubData = proto.bufferSubData;
      if (typeof origBufferSubData === 'function') {
        proto.bufferSubData = function (target, dstByteOffset, srcData, srcOffset = 0, length = 0) {
          let bytes = 0;
          if (ArrayBuffer.isView(srcData)) {
            const elems = length > 0 ? length : Math.max(0, srcData.length - srcOffset);
            bytes = elems * (srcData.BYTES_PER_ELEMENT || 1);
          } else if (srcData && typeof srcData.byteLength === 'number') {
            bytes = srcData.byteLength;
          }
          state.curOps.glSubCalls++;
          state.curOps.glSubBytes += bytes;
          if (typeof dstByteOffset === 'number' && dstByteOffset > state.curOps.glSubMaxOffset) {
            state.curOps.glSubMaxOffset = dstByteOffset;
          }
          return origBufferSubData.apply(this, arguments);
        };
      }
    }

    // 4. Wrap WebAssembly.instantiate / instantiateStreaming to count EVERY sync host crossing
    // and capture exact completion time of the frame's last synchronous host call / render.
    const wrapImports = imports => {
      if (!imports || typeof imports !== 'object' || !imports.env || typeof imports.env !== 'object') return imports;
      const env = Object.assign(Object.create(null), imports.env);
      const bump = (key, field) => {
        if (typeof env[key] === 'function') {
          const orig = env[key];
          env[key] = function (...args) {
            state.curOps.total++;
            state.curOps[field]++;
            const ret = orig.apply(this, args);
            state.lastWorkEnd = performance.now();
            return ret;
          };
        }
      };
      bump('titan_browser_host_op', 'hostOp');
      bump('titan_browser_host_call', 'hostCall');
      bump('titan_browser_host_bytes_sink', 'bytesSink');
      return { ...imports, env };
    };
    const origInst = WebAssembly.instantiate;
    WebAssembly.instantiate = function (modOrBuf, imports) {
      return origInst.call(this, modOrBuf, wrapImports(imports));
    };
    if (typeof WebAssembly.instantiateStreaming === 'function') {
      const origStream = WebAssembly.instantiateStreaming;
      WebAssembly.instantiateStreaming = function (source, imports) {
        return origStream.call(this, source, wrapImports(imports));
      };
    }

    // 5. Wrap requestAnimationFrame / cancelAnimationFrame: finalize frame k-1 on rAF k entry
    // so 100% of microtask / turnChannel / JSPI drain work and sync crossings are captured.
    const origRaf = window.requestAnimationFrame.bind(window);
    const origCancelRaf = window.cancelAnimationFrame.bind(window);
    window.requestAnimationFrame = function (cb) {
      const id = origRaf(ts => {
        state.pendingRafs.delete(id);
        const now = performance.now();
        if (state.hasPrevRaf && state.recording && state.curOps.total > 0) {
          const ms = state.lastWorkEnd > state.prevRafT0 ? (state.lastWorkEnd - state.prevRafT0) : 0;
          state.frames.push({
            ms,
            ops: state.curOps.total,
            hostOp: state.curOps.hostOp,
            hostCall: state.curOps.hostCall,
            bytesSink: state.curOps.bytesSink,
            glSubCalls: state.curOps.glSubCalls,
            glSubBytes: state.curOps.glSubBytes,
            glSubMaxOffset: state.curOps.glSubMaxOffset,
          });
        }
        state.hasPrevRaf = true;
        state.prevRafT0 = now;
        state.lastWorkEnd = now;
        state.curOps = { total: 0, hostOp: 0, hostCall: 0, bytesSink: 0, glSubCalls: 0, glSubBytes: 0, glSubMaxOffset: 0 };
        return cb(ts);
      });
      state.pendingRafs.add(id);
      return id;
    };
    window.cancelAnimationFrame = function (id) {
      state.pendingRafs.delete(id);
      return origCancelRaf(id);
    };

    window.__BUDGET__ = {
      errors: state.errors,
      markBaseline() { trackingListeners = true; },
      startRecording() {
        state.frames = [];
        state.hasPrevRaf = false;
        state.recording = true;
      },
      stopRecording() { state.recording = false; return state.frames.slice(); },
      frameCount() { return state.frames.length; },
      snapshotResources() {
        return {
          liveListeners: state.liveListeners.length,
          liveListenerDetails: state.liveListeners.map(e => `${e.targetName}:${e.type}`),
          liveResizeObservers: state.liveResizeObservers,
          pendingRafs: state.pendingRafs.size,
          liveWebGLBuffers: state.liveBuffers.size,
          liveWebGLTextures: state.liveTextures.size,
          userTexturesCreated: state.userTexturesCreated,
          liveUserWebGLTextures: state.userTextures.size,
          liveWebGLVAOs: state.liveVAOs.size,
          liveWebGLPrograms: state.livePrograms.size,
        };
      },
    };
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(String(err)));
  return { context, page, pageErrors };
}

async function sampleFrames(page, warmup, target, onTick = null) {
  await page.evaluate(() => window.__BUDGET__.startRecording());
  await page.waitForFunction(n => window.__BUDGET__.frameCount() >= n, warmup, { timeout: 30_000 });
  await page.evaluate(() => window.__BUDGET__.startRecording());
  let lastCount = 0;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const count = await page.evaluate(() => window.__BUDGET__.frameCount());
    if (count >= target) break;
    if (onTick && count > lastCount + 12) {
      lastCount = count;
      await onTick(count);
    }
    await page.waitForTimeout(30);
  }
  const frames = await page.evaluate(() => window.__BUDGET__.stopRecording());
  const slice = frames.slice(0, target);
  const times = slice.map(f => f.ms).sort((a, b) => a - b);
  const ops = slice.map(f => f.ops);
  const hostOps = slice.map(f => f.hostOp);
  const hostCalls = slice.map(f => f.hostCall);
  const byteSinks = slice.map(f => f.bytesSink);
  const glSubBytes = slice.map(f => f.glSubBytes ?? 0);
  const glSubCalls = slice.map(f => f.glSubCalls ?? 0);
  const glSubNonZeroFrames = slice.filter(f => (f.glSubBytes ?? 0) > 0).length;
  const glSubMaxOffset = Math.max(0, ...slice.map(f => f.glSubMaxOffset ?? 0));
  return {
    count: slice.length,
    medianMs: percentile(times, 50),
    p95Ms: percentile(times, 95),
    maxMs: times[times.length - 1] ?? 0,
    meanOps: ops.reduce((a, b) => a + b, 0) / Math.max(1, ops.length),
    maxOps: Math.max(0, ...ops),
    maxHostOp: Math.max(0, ...hostOps),
    maxHostCall: Math.max(0, ...hostCalls),
    maxBytesSink: Math.max(0, ...byteSinks),
    glSubNonZeroFrames,
    maxGlSubCalls: Math.max(0, ...glSubCalls),
    maxGlSubBytes: Math.max(0, ...glSubBytes),
    meanGlSubBytes: glSubBytes.reduce((a, b) => a + b, 0) / Math.max(1, glSubBytes.length),
    glSubMaxOffset,
  };
}

const summary = {
  siteSha: execFileSync('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(),
  titanRevision: manifest.titanRevision,
  playgroundVersion: manifest.version,
  viewport: '640x400',
  measuredFrames: MEASURED_FRAMES,
  results: {},
};

try {
  // 1. Huygens Lander (active RETRO flight with thrusting + particles)
  console.log('\n[1/3] huygens-lander (640x400 active flight + particles)');
  {
    const { context, page, pageErrors } = await openInstrumentedPage();
    await page.goto(`${baseUrl}/huygens-lander/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__harnessLoaded === true, null, { timeout: 30_000 });
    // Prime Playwright's injected global utility listeners BEFORE showcase listener tracking starts.
    await page.locator('#stage').click();
    await page.evaluate(() => window.__startShowcase());
    await page.waitForFunction(() => window.__showcaseReady === true, null, { timeout: 30_000 });
    await page.locator('button[data-control="thrust"]').waitFor({ timeout: 15_000 });
    const thrust = page.locator('button[data-control="thrust"]');
    await thrust.dispatchEvent('pointerdown', { button: 0, pointerId: 1 });
    await page.waitForFunction(() => /RETRO/.test(document.querySelector('[role="status"]')?.textContent ?? ''), null, { timeout: 10_000 });
    const stats = await sampleFrames(page, WARMUP_FRAMES, MEASURED_FRAMES, async count => {
      const hud = await page.evaluate(() => document.querySelector('[role="status"]')?.textContent ?? '');
      if (/LANDED|CRASHED/.test(hud)) {
        await page.locator('button[data-control="restart"]').click();
        await thrust.dispatchEvent('pointerdown', { button: 0, pointerId: 1 });
      } else if (count % 24 < 12) {
        await thrust.dispatchEvent('pointerdown', { button: 0, pointerId: 1 });
      } else {
        await thrust.dispatchEvent('pointerup', { button: 0, pointerId: 1 });
      }
    });
    await thrust.dispatchEvent('pointerup', { button: 0, pointerId: 1 });
    const teardown = await page.evaluate(() => window.__disposeShowcase());
    summary.results['huygens-lander'] = { stats, teardown };
    console.log(`  metrics (CPU rAF->last-sync-return): frames=${stats.count} median=${stats.medianMs.toFixed(2)}ms p95=${stats.p95Ms.toFixed(2)}ms max=${stats.maxMs.toFixed(2)}ms meanOps=${stats.meanOps.toFixed(1)} maxOps=${stats.maxOps} (op=${stats.maxHostOp}, call=${stats.maxHostCall}, sink=${stats.maxBytesSink})`);
    console.log(`  teardown: listeners=${teardown.liveListeners} [${teardown.liveListenerDetails.join(',')}] resize=${teardown.liveResizeObservers} raf=${teardown.pendingRafs} extraDom=${teardown.extraStageChildren} errors=${teardown.errors.length}`);
    check(stats.count === MEASURED_FRAMES, `huygens-lander collected ${MEASURED_FRAMES} warmed non-idle frames`);
    check(stats.medianMs <= 8.0, `huygens-lander CPU rAF-to-sync-return median ${stats.medianMs.toFixed(2)} ms <= 8.0 ms`);
    check(stats.p95Ms <= 16.0, `huygens-lander CPU rAF-to-sync-return p95 ${stats.p95Ms.toFixed(2)} ms <= 16.0 ms`);
    check(stats.maxOps <= 75, `huygens-lander peak sync host crossings ${stats.maxOps}/frame <= 75`);
    check(teardown.liveListeners === 0 && teardown.liveResizeObservers === 0 && teardown.pendingRafs === 0 && teardown.extraStageChildren === 0 && teardown.errors.length === 0 && pageErrors.length === 0,
      `huygens-lander teardown leaves 0 listeners, 0 observers, 0 rAFs, 0 residual DOM, 0 errors`);
    await context.close();
  }

  // 2. Gravity Assist (1x AND 4x multi-tick active flight + WebGL2 teardown)
  console.log('\n[2/3] gravity-assist (640x400 active flight at 1x and 4x speed + WebGL2 teardown)');
  {
    const { context, page, pageErrors } = await openInstrumentedPage();
    await page.goto(`${baseUrl}/gravity-assist/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__harnessLoaded === true, null, { timeout: 30_000 });
    await page.locator('#stage').click();
    await page.evaluate(() => window.__startShowcase());
    await page.waitForFunction(() => window.__showcaseReady === true, null, { timeout: 30_000 });
    await page.locator('button[data-control="launch"]').waitFor({ timeout: 20_000 });

    const burn = page.locator('button[data-control="burn"]');
    const stats1x = await sampleFrames(page, WARMUP_FRAMES, MEASURED_FRAMES, async count => {
      const hud = await page.evaluate(() => document.querySelector('[role="status"]')?.textContent ?? '');
      if (/CAPTURED|ESCAPED|INTERCEPT/.test(hud)) {
        await page.locator('button[data-control="launch"]').click();
      } else if (count % 36 < 12) {
        await burn.dispatchEvent('pointerdown', { button: 0, pointerId: 1 });
      } else {
        await burn.dispatchEvent('pointerup', { button: 0, pointerId: 1 });
      }
    });
    await burn.dispatchEvent('pointerup', { button: 0, pointerId: 1 });

    const speedBtn = page.locator('button[data-control="speed"]');
    await speedBtn.click(); // 2x
    await speedBtn.click(); // 4x
    await page.locator('button[data-control="launch"]').click();
    const stats4x = await sampleFrames(page, WARMUP_FRAMES, MEASURED_FRAMES, async () => {
      const hud = await page.evaluate(() => document.querySelector('[role="status"]')?.textContent ?? '');
      if (/CAPTURED|ESCAPED|INTERCEPT/.test(hud)) {
        await page.locator('button[data-control="launch"]').click();
      }
    });

    const teardown = await page.evaluate(() => window.__disposeShowcase());
    summary.results['gravity-assist'] = { stats1x, stats4x, teardown };
    console.log(`  1x metrics (CPU rAF->last-sync-return): frames=${stats1x.count} median=${stats1x.medianMs.toFixed(2)}ms p95=${stats1x.p95Ms.toFixed(2)}ms max=${stats1x.maxMs.toFixed(2)}ms meanOps=${stats1x.meanOps.toFixed(1)} maxOps=${stats1x.maxOps} (op=${stats1x.maxHostOp}, call=${stats1x.maxHostCall}, sink=${stats1x.maxBytesSink}) glSubMaxBytes=${stats1x.maxGlSubBytes}B (mean=${stats1x.meanGlSubBytes.toFixed(1)}B, activeSubFrames=${stats1x.glSubNonZeroFrames}, maxOff=${stats1x.glSubMaxOffset}B)`);
    console.log(`  4x metrics (CPU rAF->last-sync-return): frames=${stats4x.count} median=${stats4x.medianMs.toFixed(2)}ms p95=${stats4x.p95Ms.toFixed(2)}ms max=${stats4x.maxMs.toFixed(2)}ms meanOps=${stats4x.meanOps.toFixed(1)} maxOps=${stats4x.maxOps} (op=${stats4x.maxHostOp}, call=${stats4x.maxHostCall}, sink=${stats4x.maxBytesSink}) glSubMaxBytes=${stats4x.maxGlSubBytes}B (mean=${stats4x.meanGlSubBytes.toFixed(1)}B, activeSubFrames=${stats4x.glSubNonZeroFrames}, maxOff=${stats4x.glSubMaxOffset}B)`);
    console.log(`  teardown: listeners=${teardown.liveListeners} [${teardown.liveListenerDetails.join(',')}] resize=${teardown.liveResizeObservers} raf=${teardown.pendingRafs} glBuffers=${teardown.liveWebGLBuffers} userGlTex=${teardown.liveUserWebGLTextures}/${teardown.userTexturesCreated} (totalGlTex=${teardown.liveWebGLTextures}) extraDom=${teardown.extraStageChildren} errors=${teardown.errors.length}`);
    check(stats1x.count === MEASURED_FRAMES, `gravity-assist (1x) collected ${MEASURED_FRAMES} warmed active frames`);
    check(stats1x.medianMs <= 8.0, `gravity-assist (1x) CPU rAF-to-sync-return median ${stats1x.medianMs.toFixed(2)} ms <= 8.0 ms`);
    check(stats1x.p95Ms <= 16.0, `gravity-assist (1x) CPU rAF-to-sync-return p95 ${stats1x.p95Ms.toFixed(2)} ms <= 16.0 ms`);
    check(stats1x.maxOps <= 30, `gravity-assist (1x) peak sync host crossings ${stats1x.maxOps}/frame <= 30`);
    check(stats1x.glSubNonZeroFrames >= 120 && stats1x.glSubMaxOffset > 0 && stats1x.maxGlSubBytes <= 2048,
      `gravity-assist (1x) uses partial GPU bufferSubData ranges (${stats1x.maxGlSubBytes}B <= 2048B, maxOff=${stats1x.glSubMaxOffset}B, active=${stats1x.glSubNonZeroFrames}/180)`);
    check(stats4x.count === MEASURED_FRAMES, `gravity-assist (4x) collected ${MEASURED_FRAMES} warmed active frames`);
    check(stats4x.medianMs <= 8.0, `gravity-assist (4x) CPU rAF-to-sync-return median ${stats4x.medianMs.toFixed(2)} ms <= 8.0 ms`);
    check(stats4x.p95Ms <= 16.0, `gravity-assist (4x) CPU rAF-to-sync-return p95 ${stats4x.p95Ms.toFixed(2)} ms <= 16.0 ms`);
    check(stats4x.maxOps <= 30, `gravity-assist (4x) peak sync host crossings ${stats4x.maxOps}/frame <= 30`);
    check(stats4x.glSubNonZeroFrames >= 120 && stats4x.glSubMaxOffset > 0 && stats4x.maxGlSubBytes <= 2048,
      `gravity-assist (4x) uses partial GPU bufferSubData ranges (${stats4x.maxGlSubBytes}B <= 2048B, maxOff=${stats4x.glSubMaxOffset}B, active=${stats4x.glSubNonZeroFrames}/180)`);
    check(teardown.liveListeners === 0 && teardown.liveResizeObservers === 0 && teardown.pendingRafs === 0 &&
      teardown.liveWebGLBuffers === 0 && teardown.userTexturesCreated >= 3 && teardown.liveUserWebGLTextures === 0 &&
      teardown.liveWebGLTextures <= 4 && teardown.liveWebGLVAOs === 0 && teardown.liveWebGLPrograms === 0 &&
      teardown.extraStageChildren === 0 && teardown.errors.length === 0 && pageErrors.length === 0,
      `gravity-assist teardown leaves 0 listeners, 0 observers, 0 rAFs, 0 WebGL buffers/user-textures/VAOs/programs, 0 residual DOM, 0 errors`);
    await context.close();
  }

  // 3. Mini-React DOM + listener teardown
  console.log('\n[3/3] mini-react (640x400 DOM & listener teardown)');
  {
    const { context, page, pageErrors } = await openInstrumentedPage();
    await page.goto(`${baseUrl}/mini-react/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__harnessLoaded === true, null, { timeout: 30_000 });
    await page.locator('#stage').click();
    await page.evaluate(() => window.__startShowcase());
    await page.waitForFunction(() => window.__showcaseReady === true, null, { timeout: 30_000 });
    await page.locator('.mr-app').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Timer' }).click();
    await page.waitForTimeout(250);
    const teardown = await page.evaluate(() => window.__disposeShowcase());
    summary.results['mini-react'] = { teardown };
    console.log(`  teardown: listeners=${teardown.liveListeners} [${teardown.liveListenerDetails.join(',')}] extraDom=${teardown.extraStageChildren} errors=${teardown.errors.length}`);
    check(teardown.liveListeners === 0 && teardown.extraStageChildren === 0 && teardown.errors.length === 0 && pageErrors.length === 0,
      `mini-react teardown leaves 0 listeners, 0 residual DOM nodes, 0 errors`);
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
  fs.rmSync(scratch, { recursive: true, force: true });
}

console.log('\nSummary JSON:');
console.log(JSON.stringify(summary, null, 2));
console.log(failures.length === 0 ? '\nverify-showcase-budgets: PASS' : `\nverify-showcase-budgets: ${failures.length} failure(s)`);
process.exit(failures.length === 0 ? 0 : 1);
