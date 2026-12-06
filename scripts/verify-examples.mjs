#!/usr/bin/env node
// Compiles, links and runs every curated playground example through the real
// playground pipeline (CONTRACTS.md §2):
//
//   node scripts/verify-examples.mjs --assets <staged-dir> [--chrome <path>]
//     [--shots <dir>] [--only <slug>]...
//
// Node 26+: titanc.mjs/titanc.wasm, YoWASP Clang/LLD, Binaryen wasm-opt and
// the trace/embed step build each project exactly as the compiler Worker does
// (engine/toolchain.ts); console images run with requireTrace. Headless JSPI
// Chromium then drives the real engine (compiler Worker, runner Worker and
// opaque preview frame) on a local site origin: every example builds and
// runs, interactive previews respond to input, Stop → edited bindings → Run
// reuses the build, `#v1=` round-trips, and each downloaded zip runs from a
// fresh origin. Exits nonzero on any failure.

import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { unzipSync } from 'fflate';
import { chromium } from 'playwright-core';
import { build as viteBuild } from 'vite';
import { hasDtsFiles, isCompilerSourcePath } from '../src/playground/engine/paths.ts';
import { Builder, compilerSources, openCompiler, Toolchain } from '../src/playground/engine/toolchain.ts';
import { mimeOf, serveAssets } from './build-playground-assets.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const RUN_TIMEOUT_MS = 60_000;

const { values: options } = parseArgs({
  options: {
    assets: { type: 'string' }, chrome: { type: 'string' }, shots: { type: 'string' },
    only: { type: 'string', multiple: true },
  },
});

const failures = [];
function check(condition, message) {
  if (!condition) {
    failures.push(message);
    console.error(`  FAIL ${message}`);
  }
  return Boolean(condition);
}
function fatal(message) {
  console.error(`verify-examples: ${message}`);
  process.exit(1);
}

if (Number(process.versions.node.split('.')[0]) < 26) fatal(`Node 26+ is required (found ${process.version})`);
if (!options.assets) fatal('missing --assets <staged-dir>');

// The registry imports authored files with Vite's `?raw`; load the same files
// here. The registry is imported dynamically because the hook must exist first.
registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('?raw')) return nextLoad(url, context);
    const source = fs.readFileSync(new URL(url.slice(0, -'?raw'.length)), 'utf8');
    return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(source)};` };
  },
});
const { examples } = await import(pathToFileURL(path.join(ROOT, 'src/playground/examples/index.ts')).href);
const engineModule = path.join(ROOT, 'src/playground/engine');

// ---------------------------------------------------------------------------
// What each example must do. Every registry slug needs an entry (and only
// those): a new example cannot ship unverified.

const text = new TextDecoder();

/** Console examples: assertions on the finished run's stdout/stderr/result. */
const returned = run => run.kind === 'returned' && run.status === 0;
const CONSOLE = {
  'saturns-moons': run => returned(run) && /^Titan +2574\.7 km +382\.7 h$/m.test(run.stdout) &&
    /^Huygens: landed on Titan at Adiri$/m.test(run.stdout),
  'options-and-maps': run => returned(run) && /^radar +3 +93\.33 K$/m.test(run.stdout) &&
    /^spectrometer +1 +n\/a$/m.test(run.stdout) && /absent key safely handled/.test(run.stdout),
  generics: run => returned(run) && /^Largest moon: Titan \(2574\.7 km radius\)$/m.test(run.stdout) &&
    /^Titan diameter: 5149\.4 km$/m.test(run.stdout),
  // An intentional uncaught raise: recovered frames first, then a trace whose
  // frames name main.titan lines in user functions.
  'errors-and-traces': run => run.kind === 'failed' && /\[defer\] closed link downlink-17/.test(run.stdout) &&
    /\[catch\] BAD_ALTITUDE on frame #17/.test(run.stdout) && /altitude -12\.5 km is below Titan's surface/.test(run.bytes) &&
    /main\.titan:\d+: in main\.verify_altitude\n.*main\.titan:\d+: in main\.analyze_pass/.test(run.stderr + run.trace),
  'tasks-and-timers': run => returned(run) && /Joined results: radar:ok, lidar:ok, spectrometer:ok/.test(run.stdout) &&
    /Heartbeat stopped cleanly/.test(run.stdout),
  'json-roundtrip': run => returned(run) && /exact round-trip match: true/.test(run.stdout) &&
    /code=type_mismatch path=\$\["site"\]\["lon_deg"\]/.test(run.stdout),
  // Served by the local site origin under /play/data/, read through browser fetch.
  'fetch-json': run => returned(run) && /GET http:\/\/127\.0\.0\.1:\d+\/play\/data\/moons\.json -> 200/.test(run.stdout) &&
    /^Saturn — Cassini-Huygens Mission Archive$/m.test(run.stdout),
  'vfs-sqlite': run => returned(run) &&
    /\[vfs\] sorted entries: manifest\.txt, sensor-notes\.txt/.test(run.stdout) &&
    /\[tx\] committed 3 readings \(ids: 1, 2, 3\)/.test(run.stdout) &&
    /\[tx\] rolled back invalid batch \(code=19 extended=275: CHECK constraint failed: altitude_km >= 0\.0/.test(run.stdout) &&
    /^ 1 +radar +142\.5 km +true +surface lock +000102ff$/m.test(run.stdout) &&
    /^ 2 +hasi +54\.0 km +true +- +102030$/m.test(run.stdout) &&
    /^ 3 +gcms +18\.2 km +false +methane spike +deadbeef$/m.test(run.stdout) &&
    /\[query\] streamed 3 rows via reusable Row:fill target/.test(run.stdout) &&
    /\[cleanup\] unlinked files and removed \/tmp\/cassini-vfs/.test(run.stdout),
  'parallel-threads': run => returned(run) &&
    /\[pool\] workers=1 tiles=16 samples=4096 checksum=349995083 bins=513,511,509,517,512,510,513,511 wall=[\d.]+ ms/.test(run.stdout) &&
    /\[pool\] workers=4 tiles=16 samples=4096 checksum=349995083 bins=513,511,509,517,512,510,513,511 wall=[\d.]+ ms/.test(run.stdout) &&
    /\[summary\] exact match \(checksum=349995083\)/.test(run.stdout) &&
    /\[worker-running\]/.test(run.stdout) &&
    /\[cancel\] demo-cancel confirmed/.test(run.stdout),
  'virtual-processes': run => returned(run) &&
    /\[cassini-bus:1\] TELEMETRY NOMINAL/.test(run.stdout) &&
    /\[cassini-bus:2\] DOWNLINK LOCKED/.test(run.stdout) &&
    /\[daemon\] READY/.test(run.stdout) &&
    /\[daemon\] exited code=0 sig=term num=15/.test(run.stdout) &&
    /\[enoent\] unregistered-tool rejected with ENOENT \(process\.spawn\)/.test(run.stdout) &&
    /\[batch\] admissions #3\.\.#8 succeeded \(6\/6\)/.test(run.stdout) &&
    /\[cap\] 9th spawn rejected with EIO/.test(run.stdout) &&
    /\[filter\] tag=cassini-bus lines=2 bytes=34/.test(run.stderr) &&
    /\[daemon:sig\] term/.test(run.stderr),
};

// The accessible HUD every flagship game binds through `set_text`.
const HUD = '[aria-live="polite"]';

/** Waits until the HUD text matches `pattern`; resolves to the text, or null on timeout. */
async function waitForHud(frame, pattern, timeout = 15_000) {
  try {
    await frame.waitForFunction(([selector, source]) =>
      new RegExp(source).test(document.querySelector(selector)?.textContent ?? ''), [HUD, pattern.source], { timeout });
    return await frame.locator(HUD).first().textContent();
  } catch {
    return null;
  }
}

/** Waits until the HUD's `label` number drops below `limit`; resolves to whether it did. */
async function waitForHudBelow(frame, label, limit, timeout = 15_000) {
  try {
    await frame.waitForFunction(([selector, name, bound]) => {
      const match = new RegExp(`${name} (-?[\\d.]+)`).exec(document.querySelector(selector)?.textContent ?? '');
      return match !== null && Number(match[1]) < bound;
    }, [HUD, label, limit], { timeout });
    return true;
  } catch {
    return false;
  }
}

/**
 * Preview examples: input-driven checks of program-owned state, run against
 * the live opaque frame and against each exported bundle. `expect` records
 * one assertion.
 */
const PREVIEW = {
  // Titan owns the VNode diff and the hooks; the DOM changes only if it runs.
  'mini-react': async (frame, label, expect) => {
    const items = frame.locator('.mr-list > li');
    await items.first().waitFor({ timeout: 20_000 });
    const before = await items.count();
    await frame.getByLabel('New flight task').fill('Verify the playground');
    await frame.getByLabel('New flight task').press('Enter');
    let added = true;
    try {
      await frame.waitForFunction(([selector, count]) => document.querySelectorAll(selector).length === count,
        ['.mr-list > li', before + 1], { timeout: 5000 });
    } catch {
      added = false;
    }
    expect(added && await frame.getByText('Verify the playground').count() > 0, `${label}: Enter adds the task through a state update`);
    // The timer is a useEffect running a `timer.ticker` Task while on; its
    // cleanup cancels the Task when paused.
    const clock = frame.locator('.mr-clock-readout');
    const first = await clock.textContent();
    await frame.getByRole('button', { name: 'Timer' }).click();
    let ticked = true;
    try {
      await frame.waitForFunction(([selector, text]) => document.querySelector(selector)?.textContent !== text,
        ['.mr-clock-readout', first], { timeout: 5000 });
    } catch {
      ticked = false;
    }
    expect(ticked, `${label}: the useEffect timer ticks after Timer`);
    await frame.getByRole('button', { name: 'Pause' }).click();
    await frame.waitForTimeout(300);
    const paused = await clock.textContent();
    await frame.waitForTimeout(1500);
    expect(await clock.textContent() === paused, `${label}: Pause runs the effect cleanup and stops the ticker`);
  },
  // Thrust jettisons the chute (CHUTE → RETRO) and burns fuel.
  'huygens-lander': async (frame, label, expect) => {
    expect(await waitForHud(frame, /CHUTE \| ALT -?\d+m \| VY -?[\d.]+ \| FUEL 100%/) !== null,
      `${label}: the descent starts under the parachute with full fuel`);
    const thrust = frame.locator('button[data-control="thrust"]');
    await thrust.dispatchEvent('pointerdown', { button: 0, pointerId: 1 });
    expect(await waitForHud(frame, /RETRO \| ALT/) !== null, `${label}: thrust jettisons the parachute (RETRO)`);
    expect(await waitForHudBelow(frame, 'FUEL', 100), `${label}: holding thrust burns fuel`);
    // W3P-4: a second pointer leaving the button must NOT cancel pointer 1's active thrust hold.
    const fuelBeforeLeave2 = await frame.evaluate(sel => Number(/FUEL (\d+)%/.exec(document.querySelector(sel)?.textContent ?? '')?.[1] ?? -1), HUD);
    await thrust.dispatchEvent('pointerdown', { button: 0, pointerId: 2 });
    await thrust.dispatchEvent('pointerleave', { button: 0, pointerId: 2 });
    await frame.waitForTimeout(260);
    const fuelAfterLeave2 = await frame.evaluate(sel => Number(/FUEL (\d+)%/.exec(document.querySelector(sel)?.textContent ?? '')?.[1] ?? -1), HUD);
    expect(fuelBeforeLeave2 > 0 && fuelAfterLeave2 < fuelBeforeLeave2,
      `${label}: pointer 2 leaving thrust button preserves pointer 1 hold (FUEL ${fuelBeforeLeave2}% -> ${fuelAfterLeave2}%)`);
    // Pointer 1 leaving releases pointer 1 cleanly.
    await thrust.dispatchEvent('pointerleave', { button: 0, pointerId: 1 });
    await frame.waitForTimeout(80);
    const fuelReleased = await frame.evaluate(sel => /FUEL (\d+)%/.exec(document.querySelector(sel)?.textContent ?? '')?.[1] ?? null, HUD);
    await frame.waitForTimeout(260);
    const fuelAfter = await frame.evaluate(sel => /FUEL (\d+)%/.exec(document.querySelector(sel)?.textContent ?? '')?.[1] ?? null, HUD);
    expect(fuelReleased !== null && fuelReleased === fuelAfter,
      `${label}: pointer 1 leaving stops fuel consumption (${fuelReleased}% -> ${fuelAfter}%)`);
    expect(await canvasDrawn(frame), `${label}: the canvas shows a rendered scene`);
    const restart = frame.locator('button[data-control="restart"]');
    await restart.focus();
    await restart.press('Enter');
    expect(await waitForHud(frame, /CHUTE \| ALT -?\d+m \| VY -?[\d.]+ \| FUEL 100%/) !== null,
      `${label}: New Drop keyboard activation resets to CHUTE with 100% fuel`);
  },
  // Calibrated slingshot: Guide OFF by default, Help modal inert isolation,
  // speed toggle, non-auto-win coast (CAPTURED), camera arrows 0% fuel, and burn/retro indicators.
  'gravity-assist': async (frame, label, expect) => {
    expect(await frame.evaluate(() => Boolean(document.createElement('canvas').getContext('webgl2'))),
      `${label}: WebGL2 is available`);
    const guideBtn = frame.locator('button[data-control="guide"]');
    await guideBtn.waitFor({ timeout: 20_000 });
    expect((await guideBtn.textContent()) === 'Guide: OFF' && (await guideBtn.getAttribute('aria-pressed')) === 'false',
      `${label}: predicted trajectory guide is OFF by default`);

    // Help modal via visible button and '?' key, with inert background isolation & slider focus guard.
    await frame.locator('button[data-control="help"]').click();
    const btnOpened = await frame.waitForFunction(() => {
      const modal = document.getElementById('ga-help-modal');
      const controls = document.querySelector('.ga-controls');
      return Boolean(modal && getComputedStyle(modal).display !== 'none' && !modal.inert && controls?.inert);
    }, null, { timeout: 5_000 }).then(() => true, () => false);
    expect(btnOpened, `${label}: Help button opens modal and sets background controls inert`);
    await frame.locator('button[data-control="help-close"]').click();
    const btnClosed = await frame.waitForFunction(() =>
      document.getElementById('ga-help-modal')?.inert === true && !document.querySelector('.ga-controls')?.inert,
      null, { timeout: 5_000 }).then(() => true, () => false);
    expect(btnClosed, `${label}: Close button dismisses Help modal and restores background controls`);
    const speedSlider = frame.locator('input[type="range"]').first();
    await speedSlider.focus();
    await speedSlider.press('?');
    await frame.waitForTimeout(100);
    expect(await frame.evaluate(() => document.getElementById('ga-help-modal')?.inert === true),
      `${label}: '?' inside a focused input does not open Help`);
    const canvas = frame.locator('canvas').first();
    await canvas.focus();
    await canvas.press('?');
    const keyOpened = await frame.waitForFunction(() => document.getElementById('ga-help-modal')?.inert === false,
      null, { timeout: 5_000 }).then(() => true, () => false);
    expect(keyOpened, `${label}: '?' on canvas opens Help modal`);
    await frame.locator('button[data-control="help-close"]').press('?');
    const keyClosed = await frame.waitForFunction(() => document.getElementById('ga-help-modal')?.inert === true,
      null, { timeout: 5_000 }).then(() => true, () => false);
    expect(keyClosed, `${label}: pressing '?' again closes Help modal`);

    // Speed toggle cycles 1x -> 2x -> 4x, and unpowered Preset 1 coast reaches CAPTURED (never auto-wins!).
    const speedBtn = frame.locator('button[data-control="speed"]');
    const waitSpeed = expected => frame.waitForFunction(
      txt => document.querySelector('button[data-control="speed"]')?.textContent === txt,
      expected, { timeout: 5_000 },
    ).then(() => true, () => false);
    await speedBtn.click();
    expect(await waitSpeed('Speed: 2x'), `${label}: Speed toggle advances to 2x`);
    await speedBtn.click();
    expect(await waitSpeed('Speed: 4x'), `${label}: Speed toggle advances to 4x`);
    const coastEnd = await waitForHud(frame, /CAPTURED \| v [\d.]+ \| Δv [+-][\d.]+ \| Titan [\d.]+ \| Fuel 100%/, 10_000);
    expect(coastEnd !== null && !/INTERCEPT/.test(coastEnd),
      `${label}: unpowered default Preset 1 coast terminates in CAPTURED rather than auto-winning (${coastEnd})`);
    await speedBtn.click();
    expect(await waitSpeed('Speed: 0.5x'), `${label}: Speed toggle advances to 0.5x`);
    await speedBtn.click();
    expect(await waitSpeed('Speed: 1x'), `${label}: Speed toggle wraps back to 1x`);

    // Plan mode, unfocused Arrow camera orbit (0% fuel spent), Launch, and Burn/Retro indicators + release.
    await frame.locator('button[data-control="restart"]').click();
    expect(await waitForHud(frame, /PLAN \| v [\d.]+ \| Δv [+-][\d.]+ \| Titan [\d.]+ \| Fuel 100%/) !== null,
      `${label}: Plan returns to the planning phase with full fuel`);
    await canvas.focus();
    await canvas.press('ArrowRight');
    const camOrbited = await frame.waitForFunction(
      () => /CAMERA ORBIT/i.test(document.querySelector('[data-role="status-note"]')?.textContent ?? ''),
      null, { timeout: 5_000 },
    ).then(() => true, () => false);
    expect(camOrbited && await waitForHud(frame, /PLAN \| .* \| Fuel 100%/) !== null,
      `${label}: Arrow keys orbit camera with 0% fuel spent`);
    await frame.locator('button[data-control="launch"]').click();
    expect(await waitForHud(frame, /(CRUISE|ASSIST|RING DIVE)[A-Z+ ]* \| v/) !== null, `${label}: Launch starts the flight`);
    const thruster = frame.locator('[data-role="thruster-indicator"]');
    const burn = frame.locator('button[data-control="burn"]');
    await burn.dispatchEvent('pointerdown', { button: 0, pointerId: 1 });
    await frame.waitForFunction(() => document.querySelector('[data-role="thruster-indicator"]')?.getAttribute('data-state') === 'prograde',
      null, { timeout: 5_000 });
    // W3P-4: a second pointer leaving Burn must NOT cancel pointer 1's active prograde burn.
    await burn.dispatchEvent('pointerleave', { button: 0, pointerId: 2 });
    await frame.waitForTimeout(80);
    expect((await thruster.getAttribute('data-state')) === 'prograde',
      `${label}: pointer 2 leaving Burn preserves pointer 1 prograde hold`);
    expect(await waitForHudBelow(frame, 'Fuel', 100), `${label}: holding Burn activates prograde indicator and spends fuel`);
    await burn.dispatchEvent('pointerleave', { button: 0, pointerId: 1 });
    await frame.waitForFunction(() => document.querySelector('[data-role="thruster-indicator"]')?.getAttribute('data-state') === 'idle',
      null, { timeout: 5_000 });
    const retro = frame.locator('button[data-control="retro"]');
    await retro.dispatchEvent('pointerdown', { button: 0, pointerId: 2 });
    await frame.waitForFunction(() => document.querySelector('[data-role="thruster-indicator"]')?.getAttribute('data-state') === 'retro',
      null, { timeout: 5_000 });
    await retro.dispatchEvent('pointerup', { button: 0, pointerId: 2 });
    await frame.waitForFunction(() => document.querySelector('[data-role="thruster-indicator"]')?.getAttribute('data-state') === 'idle',
      null, { timeout: 5_000 });
    // W3P-4: a second pointer leaving canvas must NOT cancel pointer 1's active orbit drag.
    await canvas.dispatchEvent('pointerdown', { button: 0, pointerId: 11, clientX: 120, clientY: 120 });
    await canvas.dispatchEvent('pointerleave', { button: 0, pointerId: 22, clientX: 10, clientY: 10 });
    await canvas.dispatchEvent('pointermove', { button: 0, pointerId: 11, clientX: 170, clientY: 135 });
    const dragSurvived = await frame.waitForFunction(
      () => /CAMERA ORBIT/i.test(document.querySelector('[data-role="status-note"]')?.textContent ?? ''),
      null, { timeout: 3_000 },
    ).then(() => true, () => false);
    expect(dragSurvived, `${label}: pointer 22 leaving canvas preserves pointer 11 orbit drag`);
    await canvas.dispatchEvent('pointerleave', { button: 0, pointerId: 11, clientX: 10, clientY: 10 });
    expect((await thruster.getAttribute('data-state')) === 'idle', `${label}: releasing Burn and Retro returns thruster indicator to IDLE`);
    const frameImage = await canvas.screenshot();
    expect(frameImage.length > 8000, `${label}: the renderer draws a non-trivial frame (${frameImage.length} B PNG)`);
  },
};

async function canvasDrawn(frame) {
  return frame.evaluate(() => {
    const canvas = document.querySelector('canvas');
    if (!canvas) return false;
    const pixels = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data;
    if (!pixels) return false;
    const colors = new Set();
    for (let i = 0; i < pixels.length && colors.size < 8; i += 4 * 97) colors.add(pixels[i] << 16 | pixels[i + 1] << 8 | pixels[i + 2]);
    return colors.size >= 8;
  });
}

const slugs = examples.map(example => example.slug);
if (slugs.length === 0) fatal('the examples registry is empty');
const isPreview = example => 'bindings.js' in example.files || hasDtsFiles(example.files) || example.previewMode !== 'console';
for (const slug of slugs) {
  const example = examples.find(entry => entry.slug === slug);
  const interactive = isPreview(example);
  if (!(interactive ? PREVIEW : CONSOLE)[slug]) fatal(`no verification for ${interactive ? 'preview' : 'console'} example ${slug}`);
}
for (const slug of [...Object.keys(CONSOLE), ...Object.keys(PREVIEW)]) {
  if (!slugs.includes(slug)) fatal(`verification names unknown example ${slug}`);
}
for (const slug of options.only ?? []) if (!slugs.includes(slug)) fatal(`--only names unknown example ${slug}`);
const selected = examples.filter(example => !options.only || options.only.includes(example.slug));

// ---------------------------------------------------------------------------
// The staged asset version, validated like the compiler Worker does.

const MAX_WIRE_BYTES = 25 * 1024 * 1024;
const MAX_DECODED_BYTES = 128 * 1024 * 1024;
const VERSION_ID = /^[A-Za-z0-9._-]+$/;
const physicalPath = row => (row.encoding === 'gzip' ? `${row.path}.gz` : row.path);

const staged = path.resolve(options.assets);
const manifest = JSON.parse(fs.readFileSync(path.join(staged, 'playground-assets.json'), 'utf8'));
{
  if (manifest.schema !== 2 || manifest.profile !== 'validation') fatal('the staged manifest schema or profile is invalid');
  if (typeof manifest.version !== 'string' || manifest.version.length === 0 || manifest.version.length > 128 ||
      manifest.version === '.' || manifest.version === '..' || !VERSION_ID.test(manifest.version)) {
    fatal(`invalid staged manifest version ${JSON.stringify(manifest.version)}`);
  }
  if (!Array.isArray(manifest.assets) || manifest.assets.length === 0) fatal('the staged manifest has no assets');
  for (const row of manifest.assets) {
    if (row.path.endsWith('.gz')) fatal(`${row.path}: logical asset path must not end in .gz`);
    if (row.encoding !== 'identity' && row.encoding !== 'gzip') fatal(`${row.path}: invalid encoding ${row.encoding}`);
    if (!Number.isSafeInteger(row.wireBytes) || row.wireBytes < 0 || row.wireBytes >= MAX_WIRE_BYTES) {
      fatal(`${row.path}: wireBytes ${row.wireBytes} out of bounds (< 25 MiB)`);
    }
    if (!Number.isSafeInteger(row.bytes) || row.bytes < 0 || row.bytes > MAX_DECODED_BYTES) {
      fatal(`${row.path}: bytes ${row.bytes} out of bounds (<= 128 MiB)`);
    }
    if (row.encoding === 'identity' && row.wireBytes !== row.bytes) {
      fatal(`${row.path}: identity row wireBytes must equal bytes`);
    }
  }
}
const versionDir = path.join(staged, manifest.version);
const rows = new Map(manifest.assets.map(row => [row.path, row]));
const verified = new Map();
function assetBytes(name) {
  if (!verified.has(name)) {
    const row = rows.get(name);
    if (!row) throw new Error(`${name} is not in the manifest`);
    const wire = new Uint8Array(fs.readFileSync(path.join(versionDir, physicalPath(row))));
    if (wire.length >= MAX_WIRE_BYTES || wire.length !== row.wireBytes) {
      throw new Error(`${name}: wire size mismatch (${wire.length}/${row.wireBytes})`);
    }
    const bytes = row.encoding === 'gzip'
      ? new Uint8Array(zlib.gunzipSync(wire, { maxOutputLength: Math.max(row.bytes, 1) }))
      : wire;
    if (bytes.length !== row.bytes) {
      throw new Error(`${name}: decoded size mismatch (${bytes.length}/${row.bytes})`);
    }
    verified.set(name, bytes);
  }
  return verified.get(name);
}
const nodeAssets = {
  version: manifest.version,
  bytes: async name => assetBytes(name),
  wasmModule: async name => WebAssembly.compile(assetBytes(name)),
  importModule: async name => {
    const row = rows.get(name);
    if (!row || row.encoding !== 'identity') throw new Error(`${name}: ES module assets must use identity encoding`);
    assetBytes(name);
    return import(pathToFileURL(path.join(versionDir, name)).href);
  },
};

// The release carries the link plan and the notices of everything it
// redistributes, each checked against its manifest size.
for (const name of ['link-plan.json', 'licenses/image-NOTICES.txt', 'licenses/binaryen-LICENSE.txt',
  'licenses/emscripten/emscripten-LICENSE.txt', 'licenses/toolchain/llvm-LICENSE.txt', 'licenses/toolchain/wasi-libc-LICENSE.txt',
  'licenses/toolchain/yowasp-clang-LICENSE.txt', 'licenses/toolchain/yowasp-runtime-LICENSE.txt', 'licenses/titan-LICENSE.txt',
  'vendor/three.LICENSE.txt']) {
  try {
    check(assetBytes(name).length > 0, `the release carries ${name}`);
  } catch (error) {
    check(false, `the release carries ${name} (${error.message})`);
  }
}

// ---------------------------------------------------------------------------
// Local origins: CDN-like assets, and the site (harness, manifest pointer,
// /play/data fixtures with the production headers' CORS).

function listen(server) {
  const { promise, resolve, reject } = Promise.withResolvers();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server));
  return promise;
}
const originOf = server => `http://127.0.0.1:${server.address().port}`;

/** Parses Cloudflare Static Assets `_headers` blocks in declaration order. */
function parseHeadersFile(contents) {
  const blocks = [];
  let current = null;
  for (const rawLine of contents.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(rawLine)) {
      current = { route: trimmed, ops: [] };
      blocks.push(current);
      continue;
    }
    if (!current) continue;
    if (trimmed.startsWith('!')) {
      current.ops.push({ remove: trimmed.slice(1).trim().toLowerCase() });
      continue;
    }
    const colon = trimmed.indexOf(':');
    if (colon !== -1) {
      current.ops.push({ name: trimmed.slice(0, colon).trim(), value: trimmed.slice(colon + 1).trim() });
    }
  }
  return blocks;
}

function routeMatches(pattern, pathname) {
  if (pattern.endsWith('*')) return pathname.startsWith(pattern.slice(0, -1));
  return pathname === pattern;
}

function headersForPath(blocks, pathname) {
  const resolved = new Map();
  for (const block of blocks) {
    if (!routeMatches(block.route, pathname)) continue;
    for (const op of block.ops) {
      if (op.remove) resolved.delete(op.remove);
      else resolved.set(op.name.toLowerCase(), [op.name, op.value]);
    }
  }
  const out = {};
  for (const [, [name, value]] of resolved) out[name] = value;
  return out;
}

function staticServer(routes, { onRequest = null, headerRules = null } = {}) {
  return http.createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    onRequest?.(request, url);
    for (const [prefix, directory, headers = {}] of routes) {
      if (!url.pathname.startsWith(prefix)) continue;
      let relative = decodeURIComponent(url.pathname.slice(prefix.length));
      if (relative === '' || relative.endsWith('/')) relative += 'index.html';
      const file = path.join(directory, relative);
      if (file.startsWith(directory + path.sep) && fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
        const type = file.endsWith('.html') ? 'text/html; charset=utf-8' : mimeOf(file);
        const applied = headerRules ? headersForPath(headerRules, url.pathname) : { 'Cache-Control': 'no-store' };
        response.writeHead(200, { 'Content-Type': type, ...applied, ...headers });
        response.end(fs.readFileSync(file));
        return;
      }
    }
    response.writeHead(404).end();
  });
}

const assetServer = await serveAssets(staged, 0);
const assetBase = `${originOf(assetServer)}/playground/`;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'titan-verify-examples-'));
const harnessDir = path.join(scratch, 'harness');
const harnessDist = path.join(scratch, 'dist');
const pointerDir = path.join(scratch, 'pointer');
const rootDir = path.join(scratch, 'root');
fs.mkdirSync(pointerDir);
fs.mkdirSync(rootDir);
fs.writeFileSync(path.join(rootDir, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>Root</title></head><body>ok</body></html>\n');
fs.copyFileSync(path.join(staged, 'playground-assets.json'), path.join(pointerDir, 'playground-assets.json'));
const siteHeaderRules = parseHeadersFile(fs.readFileSync(path.join(ROOT, 'public/_headers'), 'utf8'));
const fixtureRequests = [];
const site = await listen(staticServer([
  ['/play/data/', path.join(ROOT, 'public/play/data')],
  ['/play/', pointerDir],
  ['/_astro/', path.join(harnessDist, '_astro')],
  ['/play/', harnessDist],
  ['/', rootDir],
], {
  headerRules: siteHeaderRules,
  onRequest: (request, url) => {
    if (url.pathname.startsWith('/play/data/')) {
      fixtureRequests.push({ path: url.pathname, origin: request.headers.origin ?? null });
    }
  },
}));
const siteOrigin = originOf(site);

// ---------------------------------------------------------------------------
// Node phase.

const metrics = [];

const virtualProcessFile = path.join(engineModule, 'virtual-process.js');
const virtualProcessPolicyUrl = pathToFileURL(path.join(engineModule, 'virtual-process-policy.js')).href;

/** Runs a console image in a worker thread with the loader's own options. */
function runImage(directory, env, { hasProcess = false } = {}) {
  const worker = new Worker(`
    const { parentPort, workerData, Worker: NodeWorker } = require('node:worker_threads');
    (async () => {
      const { default: create } = await import(workerData.module);
      let spawnedWorkers = 0;
      let processes;
      if (workerData.processModule) {
        const { createProcessRegistry } = await import(workerData.policyModule);
        processes = createProcessRegistry({
          moduleUrl: workerData.processModule,
          createWorker: () => new NodeWorker(new URL(workerData.module), { workerData: { titanOsProcess: true } }),
          onSpawn: count => { spawnedWorkers = count; },
        });
      }
      const instance = create({
        requireTrace: true, env: workerData.env,
        ...(processes ? { processes } : {}),
        stdout: bytes => { parentPort.postMessage({ channel: 'stdout', bytes }); },
        stderr: bytes => { parentPort.postMessage({ channel: 'stderr', bytes }); },
      });
      try {
        const result = await instance.run([]);
        parentPort.postMessage({ result: { kind: result.kind, status: result.status, bytes: result.bytes, trace: result.trace, spawnedWorkers } });
      } catch (error) {
        parentPort.postMessage({ error: String(error && error.stack || error) });
      } finally {
        await instance.dispose();
      }
    })();`, {
    eval: true,
    workerData: {
      module: pathToFileURL(path.join(directory, 'app.mjs')).href,
      env,
      processModule: hasProcess ? pathToFileURL(path.join(directory, 'virtual-process.js')).href : null,
      policyModule: virtualProcessPolicyUrl,
    },
  });
  const out = { stdout: '', stderr: '', kind: 'timeout', status: -1, bytes: '', trace: '', error: '', spawnedWorkers: 0 };
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const { promise, resolve } = Promise.withResolvers();
  const timer = setTimeout(() => { worker.terminate(); resolve(out); }, RUN_TIMEOUT_MS);
  worker.on('message', message => {
    if (message.channel) out[message.channel] += decoders[message.channel].decode(message.bytes, { stream: true });
    if (message.result) {
      Object.assign(out, message.result, { bytes: text.decode(message.result.bytes ?? new Uint8Array()),
        trace: text.decode(message.result.trace ?? new Uint8Array()) });
    }
    if (message.error) out.error = message.error;
  });
  worker.on('error', error => { out.error = String(error); });
  worker.on('exit', () => { clearTimeout(timer); resolve(out); });
  return promise;
}

function writeImage(directory, image) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'app.mjs'), image.mjs);
  fs.writeFileSync(path.join(directory, 'app.wasm'), image.wasm);
  fs.writeFileSync(path.join(directory, 'app.wasm.trace'), image.trace);
  fs.writeFileSync(path.join(directory, 'app.wasm.map'), image.map);
  for (const [name, bytes] of Object.entries(image.companions ?? {})) {
    fs.writeFileSync(path.join(directory, name), bytes);
  }
  if (image.capabilities?.process === true) {
    fs.copyFileSync(virtualProcessFile, path.join(directory, 'virtual-process.js'));
  }
}

const THREAD_FIXTURE = { v: 1, previewMode: 'console', files: {
  'main.titan': `local io = import "io"
local os = import "os"
local thread = import "thread"

record WorkItem
  const id: integer
  const vals: {integer}
end

function main(_args: {string}): integer
  local mode = "normal"
  do
    local c? = os.stdin:read()
    if c ~= nil and #c > 0 then mode = c end
  catch
  end
  if mode == "hold" then
    local ready_tx, ready_rx = thread.channel<|string|>(1)
    local hold_tx, hold_rx = thread.channel<|string|>(1)
    defer ready_rx:close()
    defer hold_rx:close()
    defer hold_tx:close()
    local w = thread.spawn_two(function (rtx: thread.Sender<|string|>, hrx: thread.Receiver<|string|>): integer
      rtx:send("worker-running")
      local _: string = hrx:receive()
      return 0
    end, ready_tx, hold_rx)
    local msg = ready_rx:receive()
    io.print("[" .. msg .. "]")
    local _ = w:join()
    return 0
  end
  local tx, rx = thread.channel<|integer|>(4)
  defer rx:close()
  local g = thread.group(2, true)
  for i = 1, 2 do
    local item = WorkItem(i, { i * 10, i * 20 })
    g:spawn_two(function (job: WorkItem, reply: thread.Sender<|integer|>)
      local sum = 0
      for k = 1, #job.vals do sum = sum + job.vals[k] end
      reply:send(sum)
    end, item, tx)
  end
  local errs = g:wait()
  tx:close()
  if #errs > 0 then raise "thread group failed" end
  local total = 0
  for _, v in rx:incoming() do total = total + v end
  io.print("thread-total=" .. total)
  return 0
end
`,
} };

const SQLITE_FIXTURE = { v: 1, previewMode: 'console', files: {
  'main.titan': `local fs = import "fs"
local io = import "io"
local sqlite3 = import "sqlite3"

function main(_args: {string}): integer
  local dir = "/tmp/p4p-vfs"
  if fs.stat(dir) ~= nil then raise "vfs leaked across runs" end
  fs.mkdir(dir)
  local f = fs.open(dir .. "/probe.txt", "w")
  defer f:close()
  f:write("ephemeral")
  f:close()
  local db = sqlite3.connect(dir .. "/state.db")
  defer db:close()
  do
    local ddl = db:prepare("CREATE TABLE kv(k TEXT PRIMARY KEY, v INTEGER)")
    defer ddl:close()
    ddl:execute()
  end
  do
    local ins = db:prepare("INSERT INTO kv(k, v) VALUES (?, ?)")
    defer ins:close()
    ins:execute("titan", 42)
  end
  local sel = db:prepare("SELECT k, v FROM kv")
  defer sel:close()
  local cur = sel:query()
  defer cur:close()
  local row? = cur:fetch()
  if row == nil then raise "missing row" end
  local k: string = row:get(1)
  local v: integer = row:get(2)
  io.print("sqlite=" .. k .. ":" .. v)
  return 0
end
`,
} };

const VFS_ONLY_FIXTURE = { v: 1, previewMode: 'dom', files: {
  'main.titan': `local fs = import "fs"
local io = import "io"

function main(_args: {string}): integer
  fs.mkdir("/tmp/vfs-only")
  local f = fs.open("/tmp/vfs-only/a.txt", "w")
  defer f:close()
  f:write("ok-vfs")
  f:close()
  local r = fs.open("/tmp/vfs-only/a.txt", "r")
  defer r:close()
  local content = r:read(64) or ""
  io.print("vfs-only=" .. content)
  return 0
end
`,
} };

const PROCESS_FIXTURE = { v: 1, previewMode: 'console', files: {
  'main.titan': `local async = import "async"
local io = import "io"
local os = import "os"
local strings = import "string"

local function drain(s: os.InputStream): string
  local w = strings.writer()
  defer w:close()
  for chunk in s:read do w:write(chunk) end
  return w:drain()
end

local function run_filter(tag: string, input: string): (integer, string, string)
  local p = os.spawn("pipe-worker", { "filter" }, os.with_env("TAG", tag))
  local sin = p.stdin
  local sout = p.stdout
  local serr = p.stderr
  defer sin:close()
  defer sout:close()
  defer serr:close()
  local writer_task = async.run(function (): integer
    do sin:write(input) catch end
    sin:close()
    return 0
  end)
  local out_task = async.run(function (): string return drain(sout) end)
  local err_task = async.run(function (): string return drain(serr) end)
  local out_s, err_s = async.all_two(out_task, err_task)
  local _ = async.join(writer_task)
  local st = p:wait()
  return st.code, out_s, err_s
end

function main(_args: {string}): integer
  local mode = "full"
  do
    local c? = os.stdin:read()
    if c ~= nil and #c > 0 then mode = c end
  catch
  end
  if mode == "daemon-hold" then
    local p = os.spawn("pipe-worker", { "daemon" })
    local sout = p.stdout
    local serr = p.stderr
    defer sout:close()
    defer serr:close()
    local ready = sout:read(64) or ""
    if ready ~= "READY\\n" then raise "expected READY in daemon-hold" end
    io.print("[daemon-live] " .. ready)
    local _ = p:wait()
    return 0
  end
  local c1, o1, e1 = run_filter("cassini-bus", "alpha\\nbeta")
  if c1 ~= 0 then raise "filter failed" end
  io.print("filter-out=" .. o1)
  os.stderr:write("filter-err=" .. e1)
  do
    local d = os.spawn("pipe-worker", { "daemon" })
    local dout = d.stdout
    local derr = d.stderr
    defer dout:close()
    defer derr:close()
    local ready = dout:read(64) or ""
    if ready ~= "READY\\n" then raise "expected READY" end
    d:kill("term")
    local d_err = drain(derr)
    local st = d:wait()
    if st.code ~= 0 or st.signal ~= "term" or st.signal_number ~= 15 then raise "bad daemon status" end
    io.print("daemon-ok code=0 sig=term num=15")
    os.stderr:write("daemon-err=" .. d_err)
  end
  do
    local _ = os.spawn("unregistered-tool", {})
    raise "expected ENOENT"
  catch
    if not (error is async.OperationError) then raise "expected OperationError" end
    local op: async.OperationError = error as async.OperationError
    if op.name ~= "ENOENT" then raise "expected ENOENT, got " .. op.name end
    io.print("unregistered=ENOENT")
  end
  local c3, _, e3 = run_filter("cap", strings.rep("x", 4097))
  if c3 ~= 65 then raise "expected exit 65" end
  io.print("oversize-exit=65")
  os.stderr:write("oversize-err=" .. e3)
  for i = 4, 8 do
    local ci, _, _ = run_filter("b", "ok\\n")
    if ci ~= 0 then raise "spawn failed" end
  end
  do
    local _ = os.spawn("pipe-worker", { "filter" })
    raise "expected EIO on 9th spawn"
  catch
    if not (error is async.OperationError) then raise "expected OperationError on 9th" end
    local op: async.OperationError = error as async.OperationError
    if op.name ~= "EIO" then raise "expected EIO, got " .. op.name end
    io.print("ninth=EIO")
  end
  return 0
end
`,
} };
console.log(`playground assets ${manifest.version} (titan ${manifest.titanRevision})`);
console.log('Node phase');
let started = performance.now();
const compiler = await openCompiler(nodeAssets);
const tier1Ms = performance.now() - started;
started = performance.now();
const toolchain = await Toolchain.open(nodeAssets);
const tier2Ms = performance.now() - started;
console.log(`  tier 1 open ${tier1Ms.toFixed(0)} ms, tier 2 open ${tier2Ms.toFixed(0)} ms`);
const builder = new Builder(compiler, manifest.version);

for (const example of selected) {
  const slug = example.slug;
  console.log(`  ${slug}`);
  const sources = compilerSources(example.files);
  started = performance.now();
  const diagnostics = compiler.check(sources);
  const checkMs = performance.now() - started;
  check(!diagnostics.some(d => d.severity === 'error'),
    `${slug}: check reports no errors (${diagnostics.map(d => d.message).join('; ')})`);
  let dtsResult = null;
  if (hasDtsFiles(example.files)) {
    dtsResult = compiler.generate_dts(sources);
    check(dtsResult.diagnostics.length === 0 && typeof dtsResult.combined_bindings === 'string' && dtsResult.combined_bindings.length > 0,
      `${slug}: generate_dts produces combined_bindings with 0 diagnostics (${dtsResult.diagnostics.map(d => d.message).join('; ')})`);
    const firstDts = Object.keys(sources).filter(file => file.endsWith('.d.ts')).sort()[0];
    const brokenDts = { ...sources, [firstDts]: `${sources[firstDts]}\ntype __BrokenConditional<T> = T extends string ? number : boolean;\n` };
    const brokenDiags = compiler.check(brokenDts);
    check(brokenDiags.some(d => d.severity === 'error' && d.at?.path === firstDts),
      `${slug}: invalid edit in ${firstDts} surfaces a diagnostic anchored to ${firstDts}`);
  }
  let build;
  try {
    build = await builder.build(example.files, toolchain);
  } catch (error) {
    check(false, `${slug}: build failed: ${error.message}`);
    continue;
  }
  if (dtsResult) {
    check(build.generatedBindings?.combined === dtsResult.combined_bindings,
      `${slug}: Build carries generatedBindings matching generate_dts`);
  }
  const row = { slug, checkMs, ...build.ms, wasm: build.image.wasm.length, trace: build.image.trace.length,
    map: build.image.map.length, sections: build.sections.length };
  // Adding a function to main.titan recompiles main.c and reuses every other
  // module's object (including modules generated from .d.ts files).
  if (Object.keys(sources).filter(isCompilerSourcePath).length > 1) {
    const edited = { ...example.files,
      'main.titan': `${example.files['main.titan']}\nfunction playground_edit(): integer\n  return 1\nend\n` };
    const rebuilt = await builder.build(edited, toolchain);
    row.editCompile = rebuilt.ms.compile;
    row.reusedAfterEdit = rebuilt.reused.length;
    const others = Object.keys(sources)
      .filter(file => isCompilerSourcePath(file) && file !== 'main.titan')
      .map(file => file.replace(/(?:\.d\.ts|\.titan)$/, '.c'));
    check(!rebuilt.reused.includes('main.c') && others.every(unit => rebuilt.reused.includes(unit)),
      `${slug}: editing main.titan recompiles main.c and reuses ${others.join(', ')} (reused ${rebuilt.reused.join(', ')})`);
  }
  if (!isPreview(example)) {
    const directory = path.join(scratch, 'node', slug);
    writeImage(directory, build.image);
    started = performance.now();
    const run = await runImage(directory, { PLAYGROUND_ORIGIN: siteOrigin },
      { hasProcess: build.image.capabilities?.process === true });
    row.runMs = performance.now() - started;
    check(!run.error, `${slug}: runs without a loader error (${run.error})`);
    check(CONSOLE[slug](run), `${slug}: console output matches (kind ${run.kind}, status ${run.status})\n` +
      `${run.stdout}\n${run.stderr}\n${run.bytes}\n${run.trace}`.split('\n').map(line => `      ${line}`).join('\n'));
    if (slug === 'vfs-sqlite') {
      const run2 = await runImage(directory, { PLAYGROUND_ORIGIN: siteOrigin });
      check(!run2.error && CONSOLE[slug](run2), `${slug}: second consecutive Node run succeeds cleanly (${run2.error || run2.kind})`);
    } else if (slug === 'virtual-processes') {
      check(!/\[filter\]|\[daemon:sig\]/.test(run.stdout) && !/\[cassini-bus:1\]|\[daemon\] exited/.test(run.stderr) &&
        run.spawnedWorkers === 8, `${slug}: Node separates stdout/stderr and admits exactly 8 child workers (got ${run.spawnedWorkers})`);
      const run2 = await runImage(directory, { PLAYGROUND_ORIGIN: siteOrigin }, { hasProcess: true });
      check(!run2.error && CONSOLE[slug](run2) && run2.spawnedWorkers === 8,
        `${slug}: second consecutive Node run resets admissions (spawned=${run2.spawnedWorkers}, err=${run2.error})`);
    }
  }
  metrics.push(row);
  console.log(`    check ${row.checkMs.toFixed(0)} ms, compile ${row.compile.toFixed(0)} ms, link+opt+trace ${row.link.toFixed(0)} ms` +
    `${row.runMs ? `, run ${row.runMs.toFixed(0)} ms` : ''}; wasm ${row.wasm} B, trace ${row.trace} B` +
    `${row.editCompile !== undefined ? `; edit recompiles in ${row.editCompile.toFixed(0)} ms reusing ${row.reusedAfterEdit}` : ''}`);
}
if (!options.only) {
  console.log('  [phase3-capabilities] Node checks (thread, sqlite3, process)');
  {
    const built = await builder.build(THREAD_FIXTURE.files, toolchain);
    check(built.image.capabilities?.threads === true, 'node thread fixture reports capabilities.threads === true');
    const dir = path.join(scratch, 'node', '_cap-thread');
    writeImage(dir, built.image);
    const run = await runImage(dir, { PLAYGROUND_ORIGIN: siteOrigin });
    check(!run.error && returned(run) && /thread-total=90/.test(run.stdout),
      `node thread fixture succeeds (kind ${run.kind}, status ${run.status}, err ${run.error}, out ${run.stdout.trim()})`);
  }
  {
    const built = await builder.build(SQLITE_FIXTURE.files, toolchain);
    check(built.image.capabilities?.storage === 'sql' && 'app.worker.mjs' in built.image.companions &&
      'app.sqlite3.wasm' in built.image.companions, 'node sqlite fixture reports storage=sql and companions');
    const dir = path.join(scratch, 'node', '_cap-sqlite');
    writeImage(dir, built.image);
    const run1 = await runImage(dir, { PLAYGROUND_ORIGIN: siteOrigin });
    const run2 = await runImage(dir, { PLAYGROUND_ORIGIN: siteOrigin });
    check(!run1.error && returned(run1) && /sqlite=titan:42/.test(run1.stdout) &&
      !run2.error && returned(run2) && /sqlite=titan:42/.test(run2.stdout),
    `node sqlite fixture passes two consecutive runs (${run1.error || run1.stdout.trim()} / ${run2.error || run2.stdout.trim()})`);
  }
  {
    const built = await builder.build(PROCESS_FIXTURE.files, toolchain);
    check(built.image.capabilities?.process === true, 'node process fixture reports capabilities.process === true');
    const dir = path.join(scratch, 'node', '_cap-process');
    writeImage(dir, built.image);
    const run1 = await runImage(dir, { PLAYGROUND_ORIGIN: siteOrigin }, { hasProcess: true });
    const run2 = await runImage(dir, { PLAYGROUND_ORIGIN: siteOrigin }, { hasProcess: true });
    const okProcess = run => !run.error && returned(run) &&
      /\[cassini-bus:1\] ALPHA/.test(run.stdout) && /\[cassini-bus:2\] BETA/.test(run.stdout) &&
      /\[filter\] tag=cassini-bus lines=2 bytes=10/.test(run.stderr) && !/\[filter\]/.test(run.stdout) &&
      /daemon-ok code=0 sig=term num=15/.test(run.stdout) && /\[daemon:sig\] term/.test(run.stderr) &&
      /unregistered=ENOENT/.test(run.stdout) && /oversize-exit=65/.test(run.stdout) &&
      /\[error\] line exceeds 4096 bytes/.test(run.stderr) && /ninth=EIO/.test(run.stdout) &&
      run.spawnedWorkers === 8;
    check(okProcess(run1), `node process fixture run 1 (spawned=${run1.spawnedWorkers}, kind=${run1.kind}, err=${run1.error})`);
    check(okProcess(run2), `node process fixture run 2 resets admissions (spawned=${run2.spawnedWorkers}, kind=${run2.kind}, err=${run2.error})`);
  }
}
compiler.dispose();
// ---------------------------------------------------------------------------
// Browser phase: the real engine in a Vite-built harness page.

fs.mkdirSync(harnessDir, { recursive: true });
fs.writeFileSync(path.join(harnessDir, 'index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8">
<link rel="icon" href="data:,">
<title>Playground verification harness</title>
<style>
:root { --surface: #0d0f0a; --ink: #eae4d3; color-scheme: dark; }
:root[data-theme="light"] { --surface: #efeadd; --ink: #2b2a24; color-scheme: light; }
body { margin: 0; font: 14px system-ui; color: var(--ink); background: var(--surface); }
#preview { width: 960px; height: 760px; background: var(--surface); }
#terminal, #editor { width: 960px; height: 180px; overflow: auto; }
</style></head>
<body>
<div id="preview"></div>
<div id="terminal"></div>
<div id="editor"></div>
<script type="module" src="./harness.js"></script></body></html>`);
fs.writeFileSync(path.join(harnessDir, 'harness.js'), `
import { compilerSources, createEngine, decodeShare, encodeShare, exportBundle } from ${JSON.stringify(path.join(engineModule, 'index.ts'))};
import { createEditor } from ${JSON.stringify(path.join(ROOT, 'src/playground/ui/editor.ts'))};
import { faultLocation, Terminal } from ${JSON.stringify(path.join(ROOT, 'src/playground/ui/output.ts'))};

const state = { engine: null, progress: [], revision: 0, builds: new Map(), handle: null, run: null, warming: 'idle',
  createdBlobs: [], revokedBlobs: new Set(), editor: null, terminal: null, cursor: null, traceProject: null };
const origCreateObjectURL = URL.createObjectURL.bind(URL);
const origRevokeObjectURL = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = obj => { const u = origCreateObjectURL(obj); state.createdBlobs.push(u); return u; };
URL.revokeObjectURL = u => { state.revokedBlobs.add(u); return origRevokeObjectURL(u); };
const OrigMessageChannel = window.MessageChannel;
window.MessageChannel = class extends OrigMessageChannel {
  constructor() {
    super();
    const tracked = state.run;
    const origPost = this.port1.postMessage.bind(this.port1);
    this.port1.postMessage = (msg, ...rest) => {
      if (tracked && msg?.type === 'close') tracked.closeSentAt = performance.now();
      return origPost(msg, ...rest);
    };
    this.port1.addEventListener('message', ev => {
      if (tracked && ev.data?.type === 'closed') {
        tracked.closedAck = true;
        tracked.closedAckMs = tracked.closeSentAt !== null ? performance.now() - tracked.closeSentAt : 0;
      }
    });
  }
};
const base64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(s); };
const titan = files => compilerSources(files);

window.harness = {
  async createEngine() {
    const started = performance.now();
    state.engine = await createEngine(event => state.progress.push(event));
    return performance.now() - started;
  },
  async failedEngine() {
    try {
      (await createEngine(() => {})).dispose();
      return null;
    } catch (error) {
      return error.message;
    }
  },
  startWarm() {
    state.warming = 'pending';
    const started = performance.now();
    state.warmed = state.engine.request('warm', { tier: 2 }, 0).then(() => { state.warming = 'done'; return performance.now() - started; },
      error => { state.warming = 'failed: ' + error.message; return -1; });
  },
  warmState() { return state.warming; },
  async warmDone() {
    const ms = await state.warmed;
    const assets = state.progress.filter(event => event.event === 'asset' && event.loaded === event.total);
    return { ms, assets: assets.length, cached: assets.filter(event => event.cached).length,
      storage: state.progress.filter(event => event.event === 'storage').map(event => event.persistent) };
  },
  async intelligence(files) {
    const revision = ++state.revision;
    await state.engine.request('sync', { revision, files: titan(files) }, revision);
    const diagnostics = await state.engine.request('check', null, revision);
    const emit = await state.engine.request('emit_c', null, revision);
    return { diagnostics: diagnostics.length, units: emit.units.length };
  },
  async dtsCheck(files, hoverAt, completeAt, dtsAt) {
    const revision = ++state.revision;
    await state.engine.request('sync', { revision, files: titan(files) }, revision);
    const diagnostics = await state.engine.request('check', null, revision);
    const dts = await state.engine.request('generate_dts', null, revision);
    const hover = hoverAt ? await state.engine.request('hover', hoverAt, revision) : null;
    const complete = completeAt ? await state.engine.request('complete', completeAt, revision) : null;
    const dtsHover = dtsAt ? await state.engine.request('hover', dtsAt, revision) : null;
    const dtsComplete = dtsAt ? await state.engine.request('complete', dtsAt, revision) : null;
    return {
      diagnostics,
      hasCombined: typeof dts.combined_bindings === 'string' && dts.combined_bindings.length > 0,
      imports: dts.imports,
      hover,
      completeLabels: (complete?.items ?? []).map(item => item.label),
      dtsHover,
      dtsComplete,
    };
  },
  async queuePreemption(files, hoverAt) {
    const revision = ++state.revision;
    await state.engine.request('sync', { revision, files: titan(files) }, revision);
    // Occupy the synchronous Wasm lane with emit_c so the entire burst of
    // hovers, checks, and ready build sits queued in the worker simultaneously (PG-6).
    const order = [];
    const blockerPromise = state.engine.request('emit_c', null, revision).then(
      () => { order.push('blocker'); return { ok: true }; },
      e => ({ ok: false, code: e.code }),
    );
    await new Promise(r => setTimeout(r, 15));
    const hoverPromises = Array.from({ length: 8 }, () =>
      state.engine.request('hover', hoverAt, revision).then(
        v => { if (v !== null) order.push('hover'); return { ok: true, value: v }; },
        e => ({ ok: false, code: e.code }),
      ),
    );
    const checkPromises = Array.from({ length: 4 }, () =>
      state.engine.request('check', null, revision).then(
        v => { order.push('check'); return { ok: true, value: v }; },
        e => ({ ok: false, code: e.code }),
      ),
    );
    const buildResult = await state.engine.request('build', null, revision).then(
      v => { order.push('build'); return { ok: true, ms: v.ms }; },
      e => ({ ok: false, code: e.code, message: e.message }),
    );
    const blocker = await blockerPromise;
    const hovers = await Promise.all(hoverPromises);
    const checks = await Promise.all(checkPromises);
    const bIdx = order.indexOf('build');
    const hIdx = order.indexOf('hover');
    const cIdx = order.indexOf('check');
    return {
      blockerOk: blocker.ok,
      buildOk: buildResult.ok,
      order,
      buildBeforeBackground: bIdx >= 0 && hIdx > bIdx && cIdx > bIdx,
      supersededHovers: hovers.filter(h => h.ok && h.value === null).length,
      resolvedHovers: hovers.filter(h => h.ok && h.value !== null).length,
      staleChecks: checks.filter(c => !c.ok && c.code === 'stale').length,
      resolvedChecks: checks.filter(c => c.ok).length,
    };
  },
  async staleBuildPreflight(files1) {
    const rev1 = ++state.revision;
    await state.engine.request('sync', { revision: rev1, files: titan(files1) }, rev1);
    const buildOutcome = state.engine.request('build', null, rev1).then(
      () => ({ ok: true, code: null }),
      e => ({ ok: false, code: e.code, message: e.message }),
    );
    window.__staleBuildOutcome = buildOutcome;
    return { rev1 };
  },
  async staleBuildFinish(files2) {
    const rev2 = ++state.revision;
    await state.engine.request('sync', { revision: rev2, files: titan(files2) }, rev2);
    const diags = await state.engine.request('check', null, rev2);
    const buildRes = await window.__staleBuildOutcome;
    return { rev2, diags: diags.length, buildRes };
  },
  async tryBuild(key, project) {
    const revision = ++state.revision;
    await state.engine.request('sync', { revision, files: titan(project.files) }, revision);
    try {
      const build = await state.engine.request('build', null, revision);
      state.builds.set(key, build);
      return { ok: true, ms: build.ms, hasGeneratedBindings: Boolean(build.generatedBindings?.combined), imports: build.generatedBindings?.imports ?? [] };
    } catch (error) {
      return { ok: false, message: error.message, diagnostics: error.diagnostics ?? [] };
    }
  },
  async corruptStoredBuild(mutateKind) {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('titan-playground-builds-v1', 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction('builds', 'readwrite');
    const store = tx.objectStore('builds');
    const keys = await new Promise((resolve, reject) => {
      const req = store.getAllKeys();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    let mutated = 0;
    for (const k of keys) {
      const rec = await new Promise((resolve, reject) => {
        const req = store.get(k);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      if (rec?.build?.generatedBindings) {
        if (mutateKind === 'strip') delete rec.build.generatedBindings;
        else if (mutateKind === 'bad-import') rec.build.generatedBindings.imports = ['evil-unbundled'];
        await new Promise((resolve, reject) => {
          const req = store.put(rec);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
        });
        mutated++;
      }
    }
    await new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    return mutated;
  },
  async build(key, project) {
    const revision = ++state.revision;
    await state.engine.request('sync', { revision, files: titan(project.files) }, revision);
    const diagnostics = await state.engine.request('check', null, revision);
    const build = await state.engine.request('build', null, revision);
    state.builds.set(key, build);
    return { diagnostics, ms: build.ms, reused: build.reused, wasm: build.image.wasm.length, sections: build.sections,
      capabilities: build.image.capabilities, companions: Object.keys(build.image.companions ?? {}).sort(),
      hasGeneratedBindings: Boolean(build.generatedBindings?.combined), dtsImports: build.generatedBindings?.imports ?? [] };
  },
  run(key, project, stdin) {
    state.handle?.stop();
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    const run = { stdout: '', stderr: '', console: [], errors: [], result: null, ready: false, stopped: false,
      bindings: null, events: [], closeSentAt: null, closedAck: false, closedAckMs: null };
    state.run = run;
    const blobsBefore = state.createdBlobs.length;
    state.handle = state.engine.run({ build: state.builds.get(key), project, revision: state.revision,
      ...(stdin !== undefined ? { stdin } : {}),
      preview: document.getElementById('preview'), onEvent: event => {
        run.events.push(event.type);
        if (event.type === 'stream') run[event.channel] += decoders[event.channel].decode(event.bytes, { stream: true });
        else if (event.type === 'console') run.console.push(event.level + ': ' + event.text);
        else if (event.type === 'error') run.errors.push(event.message);
        else if (event.type === 'ready') run.ready = true;
        else if (event.type === 'stopped') run.stopped = true;
        else if (event.type === 'bindings') run.bindings = event.names;
        else if (event.type === 'result') run.result = { kind: event.kind, status: event.status,
          bytes: new TextDecoder().decode(event.bytes), trace: new TextDecoder().decode(event.trace) };
      } });
    return state.createdBlobs.slice(blobsBefore);
  },
  async checkBlobsRevoked(urls) {
    const results = [];
    for (const u of urls) {
      let fetched = false;
      try { await fetch(u); fetched = true; } catch {}
      results.push({ url: u, recorded: state.revokedBlobs.has(u), fetched });
    }
    return results;
  },
  state() { return state.run; },
  stop() { state.handle?.stop(); state.handle = null; },
  dispose() { state.engine?.dispose(); state.engine = null; },
  async share(project) {
    const fragment = await encodeShare(project);
    const decoded = await decodeShare(fragment);
    return { length: fragment.length, same: JSON.stringify(decoded) === JSON.stringify(project) };
  },
  async zip(key, project) {
    const built = state.builds.get(key);
    const blob = await exportBundle(project, built.image, built.generatedBindings ?? null);
    return base64(new Uint8Array(await blob.arrayBuffer()));
  },
  showFailure(project, message, trace) {
    state.traceProject = project;
    state.cursor = null;
    if (!state.editor) {
      state.editor = createEditor(document.getElementById('editor'), {
        onChange() {},
        onCursor(path, line, column) { state.cursor = { path, line, column }; },
        hover: async () => null,
        complete: async () => null,
        run() {},
        share() {},
        toggleDrawer() {},
        cardKicker: s => s,
        cardSource: 'Titan',
      });
    }
    if (!state.terminal) {
      state.terminal = new Terminal(document.getElementById('terminal'), {
        open(frame) {
          const text = state.traceProject?.files?.[frame.path];
          if (typeof text !== 'string') return;
          state.editor.open(frame.path, text, false);
          if (frame.line !== null) state.editor.reveal(frame.path, frame.line);
        },
        sources: () => Object.keys(state.traceProject?.files ?? {}).filter(p => p.endsWith('.titan')),
      });
    }
    state.editor.open('main.titan', project.files['main.titan'], false);
    state.terminal.clear();
    state.terminal.failure(message, trace);
    return faultLocation(message, trace, Object.keys(project.files).filter(p => p.endsWith('.titan')));
  },
  editorSelection() {
    return { current: state.editor?.current() ?? null, cursor: state.cursor };
  },
};
window.harnessReady = true;
`);
await viteBuild({
  root: harnessDir, base: '/', configFile: false, logLevel: 'warn',
  define: { 'import.meta.env.PUBLIC_PLAYGROUND_CDN_BASE': JSON.stringify(assetBase) },
  worker: { format: 'es' },
  build: { outDir: harnessDist, assetsDir: '_astro', emptyOutDir: true, target: 'esnext' },
});

const resolveBinary = name => !name ? null : name.includes(path.sep)
  ? (fs.existsSync(name) ? name : null)
  : process.env.PATH.split(path.delimiter).map(dir => path.join(dir, name)).find(file => fs.existsSync(file)) ?? null;
const executablePath = resolveBinary(options.chrome ?? process.env.TITAN_CHROME ?? 'google-chrome');
if (!executablePath) fatal('no Chrome: pass --chrome, set TITAN_CHROME, or put google-chrome on PATH');
const browser = await chromium.launch({
  executablePath, headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const pageErrors = [];
let expectedConsoleError = null;
async function openHarness(context) {
  const page = await context.newPage();
  page.on('pageerror', error => pageErrors.push(String(error)));
  page.on('console', message => {
    if (message.type() === 'error' && !(expectedConsoleError && expectedConsoleError.test(message.text()))) {
      pageErrors.push(message.text());
    }
  });
  await page.goto(`${siteOrigin}/play/`);
  await page.waitForFunction(() => window.harnessReady === true);
  return page;
}
async function verifyBlobsRevoked(page, urls) {
  expectedConsoleError = /Failed to load resource: net::ERR_FILE_NOT_FOUND/;
  try {
    return await page.evaluate(list => window.harness.checkBlobsRevoked(list), urls);
  } finally {
    expectedConsoleError = null;
  }
}
const newContext = () => browser.newContext({ viewport: { width: 1280, height: 900 } });
async function shot(page, name) {
  if (!options.shots) return;
  fs.mkdirSync(options.shots, { recursive: true });
  const file = path.join(path.resolve(options.shots), `verify-${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  console.log(`Screenshot: ${file} | ${name}`);
}
/** The live preview frame as a playwright Frame (locators and evaluate). */
async function previewFrame(page) {
  const handle = await page.locator('#preview iframe[title="Program preview"]').last().elementHandle();
  const frame = await handle?.contentFrame();
  if (!frame) throw new Error('no preview frame');
  return frame;
}
async function waitForRun(page, predicate, timeout = RUN_TIMEOUT_MS) {
  await page.waitForFunction(predicate, null, { timeout, polling: 100 });
  return page.evaluate(() => window.harness.state());
}
function within(promise, ms, what) {
  const { promise: timeout, reject } = Promise.withResolvers();
  const timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
const projectOf = example => ({ v: 1, files: { ...example.files }, previewMode: example.previewMode });

/**
 * Unpacks a downloaded bundle, optionally breaks it (`mutate`), serves it from
 * a new origin, and lets `run` assert on the running page through `expect`.
 */
async function runBundle(context, name, zipBase64, run, { mutate = null, expect = check } = {}) {
  const zip = unzipSync(Buffer.from(zipBase64, 'base64'));
  const zipDir = path.join(scratch, 'zip', name);
  fs.rmSync(zipDir, { recursive: true, force: true });
  for (const [entry, bytes] of Object.entries(zip)) {
    if (entry.endsWith('/')) continue;
    fs.mkdirSync(path.dirname(path.join(zipDir, entry)), { recursive: true });
    fs.writeFileSync(path.join(zipDir, entry), bytes);
  }
  if (mutate) {
    mutate(zipDir);
  } else {
    for (const entry of ['index.html', 'app.mjs', 'app.wasm', 'app.wasm.trace', 'app.wasm.map', 'NOTICES.txt', 'project/main.titan']) {
      check(entry in zip, `${name}: the bundle contains ${entry}`);
    }
    check(zip['NOTICES.txt'] && Buffer.from(zip['NOTICES.txt']).equals(Buffer.from(assetBytes('licenses/image-NOTICES.txt'))),
      `${name}: the bundle's NOTICES.txt is the release's verified image notices`);
  }
  const bundleHeaders = { 'Access-Control-Allow-Origin': '*' };
  if (zip['_headers']) {
    let inRoot = false;
    for (const line of text.decode(zip['_headers']).split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (!/^\s/.test(line)) { inRoot = trimmed === '/*'; continue; }
      if (!inRoot || trimmed.startsWith('!')) continue;
      const colon = trimmed.indexOf(':');
      if (colon !== -1) bundleHeaders[trimmed.slice(0, colon).trim()] = trimmed.slice(colon + 1).trim();
    }
  }
  const fresh = await listen(staticServer([['/', zipDir, bundleHeaders]]));
  const standalone = await context.newPage();
  if (!mutate) standalone.on('pageerror', error => pageErrors.push(`${name} bundle: ${error}`));
  try {
    await standalone.goto(`${originOf(fresh)}/`);
    await run(standalone, expect);
  } catch (error) {
    expect(false, `${name}: the bundle runs from a fresh origin (${error.message})`);
  } finally {
    await standalone.close();
    fresh.close();
  }
  return zip;
}

/** A console bundle's run, once its page prints the final `(kind, status N)` line. */
async function bundleConsoleRun(standalone) {
  const ended = /\((returned|failed|exited), status (-?\d+)\)\n$/;
  await standalone.waitForFunction(source => new RegExp(source).test(document.getElementById('output').textContent),
    ended.source, { timeout: 30_000 });
  const output = await standalone.locator('#output').textContent();
  const [, kind, status] = ended.exec(output);
  // One page shows every channel, so each assertion reads the whole text.
  return { kind, status: Number(status), stdout: output, stderr: output, bytes: output, trace: output };
}

/** The same per-example assertions as the playground run, against an exported page. */
async function runExportedExample(example, standalone, expect) {
  if (isPreview(example)) {
    await PREVIEW[example.slug](standalone.mainFrame(), `${example.slug} bundle`, expect);
  } else {
    const run = await bundleConsoleRun(standalone);
    expect(CONSOLE[example.slug](run), `${example.slug} bundle: output matches (kind ${run.kind}, status ${run.status})`);
  }
}

// Breakages each bundle oracle must catch: a fetch bundle without its data
// fixture, and a preview bundle whose program cannot run.
const BROKEN_BUNDLES = {
  'fetch-json': ['without its data fixture', dir => fs.rmSync(path.join(dir, 'play/data/moons.json'))],
  'mini-react': ['whose program cannot run', dir => fs.writeFileSync(path.join(dir, 'app.wasm'), 'not wasm')],
};

// Verification fixtures beyond the gallery: bindings that load Three by a
// computed specifier in a non-Three mode, and a program that fails after its
// bindings started a timer.
const THREE_PROJECT = { v: 1, previewMode: 'dom', files: {
  'main.titan': 'local browser = import "browser"\n\nfunction main(_args: {string}): integer\n' +
    '  local show = browser.binding("show_three_revision")\n  defer show:close()\n  show:call()\n  return 0\nend\n',
  'bindings.js': 'export default function createBindings(host) {\n  const name = "three";\n  return {\n' +
    '    async show_three_revision() {\n      const THREE = await import(name);\n      const line = document.createElement("p");\n' +
    '      line.id = "three-revision";\n      line.textContent = `three ${THREE.REVISION}`;\n      host.root.append(line);\n    },\n  };\n}\n',
} };
const FAILING_PROJECT = { v: 1, previewMode: 'dom', files: {
  'main.titan': 'local browser = import "browser"\n\nfunction main(_args: {string}): integer\n' +
    '  local start = browser.binding("start_ticking")\n  defer start:close()\n  start:call()\n' +
    '  raise "preview failure after starting a timer"\nend\n',
  'bindings.js': 'export default function createBindings(host) {\n  return {\n    start_ticking() {\n' +
    '      const timer = setInterval(() => console.log("tick"), 20);\n' +
    '      host.signal.addEventListener("abort", () => clearInterval(timer));\n    },\n  };\n}\n',
} };

console.log('Browser phase');

// A failed start leaves nothing running, and a retry succeeds.
{
  const context = await newContext();
  const page = await openHarness(context);
  const catalog = `${assetBase}${manifest.version}/${physicalPath(rows.get('stdlib_catalog.bin'))}`;
  await page.route(catalog, route => route.fulfill({ status: 200, body: 'corrupt', contentType: 'application/gzip' }));
  const failure = await page.evaluate(() => window.harness.failedEngine());
  check(failure !== null && /size|gzip/.test(failure), `a corrupt Tier 1 asset fails createEngine (${failure})`);
  await page.waitForTimeout(200);
  check(page.workers().length === 0, `a failed createEngine leaves no Worker running (${page.workers().length})`);
  await page.unroute(catalog);
  check(await page.evaluate(() => window.harness.failedEngine()) === null, 'createEngine succeeds on retry');
  await page.waitForTimeout(200);
  check(page.workers().length === 0, 'disposing the engine stops its Workers');
  await context.close();
}

const context = await newContext();
// Route isolation check against actual `public/_headers` rules:
// `/` unisolated, `/play/` isolated, `/_astro/*` COEP+CORP, `/play/data/*` CORP+ACAO.
{
  const rootResp = await fetch(`${siteOrigin}/`);
  check(rootResp.ok && rootResp.headers.get('cross-origin-opener-policy') === null &&
    rootResp.headers.get('cross-origin-embedder-policy') === null,
  'public/_headers leaves / without COOP/COEP');
  const playResp = await fetch(`${siteOrigin}/play/`);
  check(playResp.ok && playResp.headers.get('cross-origin-opener-policy') === 'same-origin' &&
    playResp.headers.get('cross-origin-embedder-policy') === 'require-corp',
  'public/_headers isolates /play/ with COOP same-origin + COEP require-corp');
  const astroFiles = fs.readdirSync(path.join(harnessDist, '_astro')).filter(name => name.endsWith('.js'));
  check(astroFiles.length > 0, 'harness emits /_astro/*.js assets');
  if (astroFiles.length > 0) {
    const astroResp = await fetch(`${siteOrigin}/_astro/${astroFiles[0]}`);
    check(astroResp.ok && astroResp.headers.get('cross-origin-embedder-policy') === 'require-corp' &&
      astroResp.headers.get('cross-origin-resource-policy') === 'cross-origin',
    'public/_headers serves /_astro/* with COEP require-corp + CORP cross-origin');
  }
  const dataResp = await fetch(`${siteOrigin}/play/data/moons.json`);
  check(dataResp.ok && dataResp.headers.get('access-control-allow-origin') === '*' &&
    dataResp.headers.get('cross-origin-resource-policy') === 'cross-origin',
  'public/_headers serves /play/data/* with ACAO * + CORP cross-origin');
  const rootPage = await context.newPage();
  await rootPage.goto(`${siteOrigin}/`);
  check(await rootPage.evaluate(() => !window.crossOriginIsolated), '/ is not cross-origin isolated');
  await rootPage.close();
}
let page = await openHarness(context);
check(await page.evaluate(() => typeof WebAssembly.Suspending === 'function'), 'Chromium exposes WebAssembly JSPI');
check(await page.evaluate(() => window.crossOriginIsolated === true), '/play/ harness page is cross-origin isolated');
// Tier 1 intelligence keeps working while Tier 2 is still downloading.
{
  const { promise: held, resolve: release } = Promise.withResolvers();
  const core = `${assetBase}${manifest.version}/${physicalPath(rows.get('llvm.core.wasm'))}`;
  await page.route(core, async route => { await held; await route.continue(); });
  const tier1 = await page.evaluate(() => window.harness.createEngine());
  await page.evaluate(() => window.harness.startWarm());
  try {
    const intel = await within(page.evaluate(files => window.harness.intelligence(files), examples[0].files), 30_000,
      'sync/check/emit_c while Tier 2 downloads');
    check(intel.units > 0, `check and emit_c answer a new revision while Tier 2 downloads (${intel.units} units)`);
  } catch (error) {
    check(false, error.message);
  }
  check(await page.evaluate(() => window.harness.warmState()) === 'pending', 'Tier 2 was still downloading meanwhile');
  release();
  const cold = await page.evaluate(() => window.harness.warmDone());
  await page.unroute(core);
  check(cold.storage.includes(true) && !cold.storage.includes(false), `Cache Storage is reported persistent (${cold.storage})`);
  console.log(`  cold: tier 1 ready ${tier1.toFixed(0)} ms, tier 2 staged ${cold.ms.toFixed(0)} ms after it (${cold.assets} assets, ${cold.cached} cached)`);
}

for (const example of selected) {
  const slug = example.slug;
  const project = projectOf(example);
  console.log(`  ${slug}`);
  let built;
  try {
    built = await page.evaluate(([key, value]) => window.harness.build(key, value), [slug, project]);
  } catch (error) {
    check(false, `${slug}: browser build failed: ${error.message}`);
    continue;
  }
  console.log(`    check+emit ${built.ms.check.toFixed(0)} ms, compile ${built.ms.compile.toFixed(0)} ms, link+opt+trace ${built.ms.link.toFixed(0)} ms`);
  // Run opaque-preview (Origin: null) fixture fetch BEFORE the console run warms
  // `/play/data/moons.json` (`max-age=3600`) in Chrome 156's HTTP cache.
  if (slug === 'fetch-json') {
    const beforeReqs = fixtureRequests.length;
    await page.evaluate(([key, value]) => window.harness.run(key, value), [slug, { ...project, previewMode: 'dom' }]);
    const opaqueRun = await waitForRun(page, () => window.harness.state().result !== null || window.harness.state().errors.length > 0);
    const opaqueResult = opaqueRun.result ?? { kind: 'none', status: -1, bytes: '', trace: '' };
    const nullOriginReq = fixtureRequests.slice(beforeReqs).find(
      req => req.path === '/play/data/moons.json' && req.origin === 'null',
    );
    check(opaqueRun.errors.length === 0 && CONSOLE[slug]({ ...opaqueResult, stdout: opaqueRun.stdout, stderr: opaqueRun.stderr }),
      `fetch-json runs cleanly in opaque preview (${opaqueRun.errors.join('; ') || `${opaqueResult.kind}/${opaqueResult.status}`})`);
    check(nullOriginReq !== undefined,
      `fetch-json opaque preview fetched /play/data/moons.json with Origin: null (seen: ${JSON.stringify(fixtureRequests.slice(beforeReqs))})`);
    await page.evaluate(() => window.harness.stop());
    await page.waitForTimeout(200);
    check(await page.locator('#preview iframe').count() === 0, 'fetch-json opaque preview removes its frame after Stop');
  }
  await page.evaluate(([key, value]) => window.harness.run(key, value), [slug, project]);
  if (isPreview(example)) {
    const run = await waitForRun(page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
    check(run.errors.length === 0, `${slug}: preview starts without errors (${run.errors.join('; ')})`);
    try {
      await PREVIEW[slug](await previewFrame(page), slug, check);
    } catch (error) {
      check(false, `${slug}: interaction failed: ${error.message}`);
    }
    await shot(page, slug);
    const after = await page.evaluate(() => window.harness.state());
    check(after.errors.length === 0, `${slug}: no errors while interacting (${after.errors.join('; ')})`);
    // Stop → edit bindings.js → Run (on first preview example with custom bindings.js)
    // and live theme-following check (on first preview example).
    const firstPreview = selected.find(isPreview);
    const firstCustomBindings = selected.find(e => isPreview(e) && 'bindings.js' in e.files);
    if (example === firstCustomBindings) {
      const marker = 'edited-bindings-marker';
      const edited = projectOf(example);
      edited.files['bindings.js'] = edited.files['bindings.js']
        .replace(/export default function createBindings\(host\)\s*\{/, `$&\n  console.info(${JSON.stringify(marker)});`);
      check(edited.files['bindings.js'] !== example.files['bindings.js'], `${slug}: bindings.js has the documented entry point`);
      await page.evaluate(() => window.harness.stop());
      const rebuilt = await page.evaluate(([key, value]) => window.harness.build(key, value), [slug, edited]);
      check(rebuilt.ms.compile === 0 && rebuilt.ms.link === 0, `${slug}: a bindings-only edit reuses the last build`);
      await page.evaluate(([key, value]) => window.harness.run(key, value), [slug, edited]);
      const rerun = await waitForRun(page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
      check(rerun.console.some(line => line.includes(marker)), `${slug}: the edited bindings.js runs after Stop → Run`);
    }
    if (example === firstPreview) {
      // The live frame follows the page's theme without restarting the run.
      const frame = await previewFrame(page);
      const frameBackground = () => frame.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
      for (const [theme, expected] of [['light', 'rgb(239, 234, 221)'], [null, 'rgb(13, 15, 10)']]) {
        await page.evaluate(value => {
          if (value) document.documentElement.dataset.theme = value;
          else delete document.documentElement.dataset.theme;
        }, theme);
        const followed = await frame.waitForFunction(value => getComputedStyle(document.documentElement).backgroundColor === value,
          expected, { timeout: 5_000 }).then(() => true, () => false);
        check(followed, `${slug}: the running preview follows the ${theme ?? 'dark'} theme (${await frameBackground()})`);
      }
      const live = await page.evaluate(() => window.harness.state());
      check(!live.stopped && live.errors.length === 0 && await page.locator('#preview iframe').count() === 1,
        `${slug}: a theme change keeps the same run`);
    }
    await page.evaluate(() => window.harness.stop());
    const acked = await page.waitForFunction(() => window.harness.state().closedAck === true, null, { timeout: 1000, polling: 10 })
      .then(() => true, () => false);
    const stoppedState = await page.evaluate(() => window.harness.state());
    check(acked && stoppedState.closedAckMs !== null && stoppedState.closedAckMs < 400,
      `${slug}: Stop receives preview 'closed' ACK before 400 ms grace timeout (ack=${acked}, ms=${stoppedState.closedAckMs?.toFixed(1)})`);
    check(await page.locator('#preview iframe').count() === 0, `${slug}: Stop removes the preview frame`);
  } else {
    const run = await waitForRun(page, () => window.harness.state().stopped);
    check(run.errors.length === 0, `${slug}: runs without errors (${run.errors.join('; ')})`);
    const result = run.result ?? { kind: 'none', status: -1, bytes: '', trace: '' };
    check(CONSOLE[slug]({ ...result, stdout: run.stdout, stderr: run.stderr }),
      `${slug}: browser console output matches (kind ${result.kind}, status ${result.status})`);
    // Real Terminal -> click `.pg-trace-link` -> CodeMirror editor selection check (reuses built Image).
    if (slug === 'errors-and-traces') {
      const fault = await page.evaluate(([p, m, t]) => window.harness.showFailure(p, m, t),
        [project, result.bytes, result.trace]);
      check(fault?.path === 'main.titan' && fault.line === 53,
        `errors-and-traces faultLocation resolves to main.titan:53 (got ${JSON.stringify(fault)})`);
      const frame53 = page.locator('#terminal button.pg-trace-link', { hasText: /^main\.titan:53$/ }).first();
      await frame53.waitFor({ state: 'visible', timeout: 5_000 });
      await frame53.click();
      const sel53 = await page.evaluate(() => window.harness.editorSelection());
      check(sel53.current === 'main.titan' && sel53.cursor?.path === 'main.titan' && sel53.cursor?.line === 53,
        `errors-and-traces trace link click selects main.titan:53 (${JSON.stringify(sel53)})`);
      const frame80 = page.locator('#terminal button.pg-trace-link', { hasText: /^main\.titan:80$/ }).first();
      await frame80.waitFor({ state: 'visible', timeout: 5_000 });
      await frame80.click();
      const sel80 = await page.evaluate(() => window.harness.editorSelection());
      check(sel80.current === 'main.titan' && sel80.cursor?.path === 'main.titan' && sel80.cursor?.line === 80,
        `errors-and-traces trace link click selects main.titan:80 (${JSON.stringify(sel80)})`);
    }
    if (slug === 'vfs-sqlite') {
      await page.evaluate(([key, value]) => window.harness.run(key, value), [slug, project]);
      const run2 = await waitForRun(page, () => window.harness.state().stopped);
      const res2 = run2.result ?? { kind: 'none', status: -1, bytes: '', trace: '' };
      check(run2.errors.length === 0 && CONSOLE[slug]({ ...res2, stdout: run2.stdout, stderr: run2.stderr }),
        `${slug}: second consecutive browser run succeeds cleanly (${run2.errors.join('; ') || res2.kind})`);
    } else if (slug === 'parallel-threads') {
      const waitWorkers = async (pred, ms = 5_000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { if (pred(page.workers().length)) return page.workers().length; await page.waitForTimeout(25); }
        return page.workers().length;
      };
      const baseW = page.workers().length;
      await page.evaluate(([key, value]) => window.harness.run(key, value), [slug, project]);
      await waitForRun(page, () => window.harness.state().stdout.includes('[worker-running]') ||
        window.harness.state().stopped || window.harness.state().errors.length > 0);
      const pre = await page.evaluate(() => window.harness.state());
      const liveW = await waitWorkers(n => n >= baseW + 2, 2_000);
      check(pre.stdout.includes('[worker-running]') && !pre.stopped && pre.errors.length === 0 && liveW >= baseW + 2,
        `${slug}: mid-run Stop observes active child worker (workers=${liveW}, base=${baseW})`);
      await page.evaluate(() => window.harness.stop());
      const afterW = await waitWorkers(n => n === baseW);
      const frozenOut = (await page.evaluate(() => window.harness.state())).stdout;
      await page.waitForTimeout(200);
      check(afterW === baseW && (await page.evaluate(() => window.harness.state())).stdout === frozenOut,
        `${slug}: mid-run Stop terminates child workers (${liveW} -> ${afterW}) with zero post-stop output`);
    } else if (slug === 'virtual-processes') {
      check(!/\[filter\]|\[daemon:sig\]/.test(run.stdout) && !/\[cassini-bus:1\]|\[daemon\] exited/.test(run.stderr),
        `${slug}: browser separates stdout and stderr channels`);
      const waitWorkers = async (pred, ms = 5_000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { if (pred(page.workers().length)) return page.workers().length; await page.waitForTimeout(25); }
        return page.workers().length;
      };
      const baseW = page.workers().length;
      const midBlobs = await page.evaluate(([key, value]) => window.harness.run(key, value), [slug, project]);
      await waitForRun(page, () => window.harness.state().stdout.includes('[daemon] READY') ||
        window.harness.state().stopped || window.harness.state().errors.length > 0);
      const pre = await page.evaluate(() => window.harness.state());
      const liveW = await waitWorkers(n => n >= baseW + 2, 2_000);
      check(pre.stdout.includes('[daemon] READY') && !pre.stopped && pre.errors.length === 0 && liveW >= baseW + 2,
        `${slug}: mid-run Stop observes active daemon child worker (workers=${liveW}, base=${baseW})`);
      await page.evaluate(() => window.harness.stop());
      const afterW = await waitWorkers(n => n === baseW);
      const revoked = await verifyBlobsRevoked(page, midBlobs);
      check(afterW === baseW && revoked.length >= 4 && revoked.every(r => r.recorded && !r.fetched),
        `${slug}: mid-run Stop terminates daemon worker (${liveW} -> ${afterW}) and revokes all ${revoked.length} blob URLs`);
    }
    await shot(page, slug);
  }
  const shared = await page.evaluate(value => window.harness.share(value), project);
  check(shared.same, `${slug}: #v1= share link round-trips (${shared.length} chars)`);
  const zipped = await page.evaluate(([key, value]) => window.harness.zip(key, value), [slug, project]);
  const zip = await runBundle(context, slug, zipped, (standalone, expect) => runExportedExample(example, standalone, expect));
  if (hasDtsFiles(example.files)) {
    check('generated.bindings.mjs' in zip, `${slug}: bundle includes generated.bindings.mjs`);
    for (const dtsPath of Object.keys(example.files).filter(p => p.endsWith('.d.ts'))) {
      check(`project/${dtsPath}` in zip, `${slug}: bundle includes project/${dtsPath}`);
    }
    if (example.previewMode === 'three') {
      check(['vendor/three.module.js', 'vendor/three.core.js', 'vendor/three.LICENSE.txt'].every(entry => entry in zip),
        `${slug}: three .d.ts bundle vendors Three and its license`);
    }
  }
  if (slug === 'vfs-sqlite') {
    check('app.worker.mjs' in zip && 'app.sqlite3.wasm' in zip && !('_headers' in zip),
      'vfs-sqlite bundle includes SQLite companions and omits _headers');
  } else if (slug === 'parallel-threads') {
    check('_headers' in zip, 'parallel-threads bundle includes COOP/COEP _headers');
  } else if (slug === 'virtual-processes') {
    check('virtual-process.js' in zip && 'virtual-process-policy.js' in zip,
      'virtual-processes bundle includes virtual-process.js and virtual-process-policy.js');
  }
  if (BROKEN_BUNDLES[slug]) {
    const [breakage, mutate] = BROKEN_BUNDLES[slug];
    const caught = [];
    await runBundle(context, `${slug}-broken`, zipped, (standalone, expect) => runExportedExample(example, standalone, expect),
      { mutate, expect: (ok, message) => { if (!ok) caught.push(message); } });
    check(caught.length > 0, `${slug}: the bundle check rejects a bundle ${breakage}`);
  }
}

// Live .d.ts intelligence (check/hover/complete/diagnostics), mixed .d.ts +
// custom bindings.js composition, cache reuse on bindings-only edit, cache
// invalidation on .d.ts edit, and standalone ZIP execution.
if (!options.only) {
  const MIXED_DTS_PROJECT = {
    v: 1,
    previewMode: 'dom',
    files: {
      'dom.d.ts': `interface HTMLElement {
  /** Visible text content of the element. */
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  append(child: HTMLElement): void;
}
interface Document {
  createElement(tag: string): HTMLElement;
}
/** @titan-root roots.root */
declare const root: HTMLElement;
/** @titan-root globalThis.document */
declare const doc: Document;
/** Format a custom status badge from bindings.js. */
declare function formatBadge(label: string): string;
`,
      'main.titan': `local dom = import "dom"

function main(_args: {string}): integer
  const stage = dom.root()
  defer stage:close()
  const document = dom.doc()
  defer document:close()
  const el = document:create_element("p")
  defer el:close()
  el:set_attribute("id", "dts-mixed-badge")
  el:set_text_content(dom.format_badge("composed"))
  stage:append(el)
  return 0
end
`,
      'bindings.js': `export default function createBindings(host) {
  return {
    formatBadge(label) { return "badge:" + label; },
  };
}
`,
    },
  };
  const mainText = MIXED_DTS_PROJECT.files['main.titan'];
  const hoverOffset = mainText.indexOf('set_text_content') + 4;
  const completeSource = mainText.replace('stage:append(el)', 'stage:a\n  stage:append(el)');
  const completeOffset = completeSource.indexOf('stage:a') + 'stage:a'.length;
  const intel = await page.evaluate(
    ([files, hAt, cAt, dAt]) => window.harness.dtsCheck(files, hAt, cAt, dAt),
    [
      MIXED_DTS_PROJECT.files,
      { path: 'main.titan', offset: hoverOffset },
      null,
      { path: 'dom.d.ts', offset: 12 },
    ],
  );
  const compIntel = await page.evaluate(
    ([files, cAt]) => window.harness.dtsCheck(files, null, cAt, null),
    [{ ...MIXED_DTS_PROJECT.files, 'main.titan': completeSource }, { path: 'main.titan', offset: completeOffset }],
  );
  check(intel.diagnostics.length === 0 && intel.hasCombined,
    `mixed .d.ts project checks cleanly and emits combined_bindings (${intel.diagnostics.map(d => d.message).join('; ')})`);
  check(intel.hover !== null && intel.hover.signature.includes('set_text_content(val: string?): ()'),
    `hover in main.titan over .d.ts-generated method returns named-param signature (${intel.hover?.signature})`);
  check(intel.hover?.origin?.path === 'dom.d.ts' && typeof intel.hover?.origin?.line === 'number',
    `hover in main.titan carries .d.ts origin provenance (${JSON.stringify(intel.hover?.origin)})`);
  check(compIntel.completeLabels.includes('append'),
    `completion in main.titan over .d.ts-generated receiver offers append (${compIntel.completeLabels.join(', ')})`);
  check(intel.dtsHover === null && intel.dtsComplete === null,
    'hover and complete inside .d.ts return null cleanly');
  const brokenFiles = {
    ...MIXED_DTS_PROJECT.files,
    'dom.d.ts': `${MIXED_DTS_PROJECT.files['dom.d.ts']}\ntype BadCond<T> = T extends string ? number : boolean;\n`,
  };
  const brokenIntel = await page.evaluate(
    ([files]) => window.harness.dtsCheck(files, null, null, null),
    [brokenFiles],
  );
  check(brokenIntel.diagnostics.some(d => d.severity === 'error' && d.at?.path === 'dom.d.ts'),
    `editing dom.d.ts with unsupported syntax produces a live diagnostic on dom.d.ts (${brokenIntel.diagnostics.map(d => `${d.at?.path}:${d.message}`).join('; ')})`);

  const mixedBuilt = await page.evaluate(([k, p]) => window.harness.build(k, p), ['dts-mixed', MIXED_DTS_PROJECT]);
  check(mixedBuilt.hasGeneratedBindings, 'mixed .d.ts build carries generatedBindings');
  // PG-6: verify ready build completes ahead of burst-queued hovers/checks while coalescing redundant background ops.
  const queueStats = await page.evaluate(
    ([files, hAt]) => window.harness.queuePreemption(files, hAt),
    [MIXED_DTS_PROJECT.files, { path: 'main.titan', offset: hoverOffset }],
  );
  check(queueStats.buildOk && queueStats.buildBeforeBackground && queueStats.supersededHovers >= 5 && queueStats.staleChecks >= 2 && queueStats.resolvedHovers >= 1 && queueStats.resolvedChecks >= 1,
    `worker scheduler prioritizes ready build ahead of coalesced background work (${JSON.stringify(queueStats)})`);
  await page.evaluate(([k, p]) => window.harness.run(k, p), ['dts-mixed', MIXED_DTS_PROJECT]);
  const mixedRun = await waitForRun(page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
  check(mixedRun.errors.length === 0, `mixed .d.ts + bindings.js runs without errors (${mixedRun.errors.join('; ')})`);
  {
    const frame = await previewFrame(page);
    await frame.locator('#dts-mixed-badge').waitFor({ timeout: 10_000 });
    const badgeText = await frame.locator('#dts-mixed-badge').textContent();
    check(badgeText === 'badge:composed', `mixed .d.ts + bindings.js renders composed DOM (${badgeText})`);
  }
  // Edit ONLY bindings.js -> image reused, edited binding runs
  const editedCustom = {
    ...MIXED_DTS_PROJECT,
    files: {
      ...MIXED_DTS_PROJECT.files,
      'bindings.js': MIXED_DTS_PROJECT.files['bindings.js'].replace('badge:', 'edited-badge:'),
    },
  };
  await page.evaluate(() => window.harness.stop());
  const reusedBuild = await page.evaluate(([k, p]) => window.harness.build(k, p), ['dts-mixed', editedCustom]);
  check(reusedBuild.ms.compile === 0 && reusedBuild.ms.link === 0, 'mixed .d.ts: editing only bindings.js reuses cached build');
  await page.evaluate(([k, p]) => window.harness.run(k, p), ['dts-mixed', editedCustom]);
  await waitForRun(page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
  {
    const frame = await previewFrame(page);
    await frame.locator('#dts-mixed-badge').waitFor({ timeout: 10_000 });
    const badgeText = await frame.locator('#dts-mixed-badge').textContent();
    check(badgeText === 'edited-badge:composed', `mixed .d.ts: edited bindings.js runs on reused image (${badgeText})`);
  }
  await page.evaluate(() => window.harness.stop());
  // Edit dom.d.ts -> invalidates image cache and rebuilds
  const editedDts = {
    ...MIXED_DTS_PROJECT,
    files: {
      ...MIXED_DTS_PROJECT.files,
      'dom.d.ts': MIXED_DTS_PROJECT.files['dom.d.ts'].replace(
        'append(child: HTMLElement): void;',
        'append(child: HTMLElement): void;\n  remove(): void;',
      ),
    },
  };
  const dtsRebuilt = await page.evaluate(([k, p]) => window.harness.build(k, p), ['dts-mixed-edited', editedDts]);
  check(dtsRebuilt.ms.compile > 0 || dtsRebuilt.ms.link > 0,
    `editing dom.d.ts invalidates build cache and rebuilds (compile=${dtsRebuilt.ms.compile.toFixed(0)} ms, link=${dtsRebuilt.ms.link.toFixed(0)} ms)`);
  // Download ZIP for mixed .d.ts + bindings.js runs from fresh origin
  const mixedZipped = await page.evaluate(([k, p]) => window.harness.zip(k, p), ['dts-mixed', MIXED_DTS_PROJECT]);
  const mixedZip = await runBundle(context, 'dts-mixed', mixedZipped, async (standalone, expect) => {
    await standalone.locator('#dts-mixed-badge').waitFor({ timeout: 15_000 });
    const txt = await standalone.locator('#dts-mixed-badge').textContent();
    expect(txt === 'badge:composed', `mixed .d.ts ZIP bundle runs standalone (${txt})`);
  });
  check('generated.bindings.mjs' in mixedZip && 'bindings.js' in mixedZip && 'project/dom.d.ts' in mixedZip,
    'mixed .d.ts ZIP bundle contains generated.bindings.mjs, bindings.js, and project/dom.d.ts');

  // W3P-3: non-compiler filename collision preflight (create / rename / remove colliding path after cache hit)
  {
    const colliding = {
      ...MIXED_DTS_PROJECT,
      files: { ...MIXED_DTS_PROJECT.files, 'dom.bindings.mjs': '// conflicting user file\n' },
    };
    const colIntel = await page.evaluate(([files]) => window.harness.dtsCheck(files, null, null, null), [colliding.files]);
    check(colIntel.diagnostics.some(d => d.severity === 'error' && /dom\.bindings\.mjs|collide|exists/i.test(d.message)),
      `W3P-3: creating colliding dom.bindings.mjs surfaces collision diagnostic (${colIntel.diagnostics.map(d => d.message).join('; ')})`);
    const colBuild = await page.evaluate(([k, p]) => window.harness.tryBuild(k, p), ['dts-collide', colliding]);
    check(!colBuild.ok && colBuild.diagnostics.some(d => /dom\.bindings\.mjs|collide|exists/i.test(d.message)),
      `W3P-3: build rejects colliding dom.bindings.mjs instead of returning cached build`);
    // Rename dom.bindings.mjs -> notes.txt clears the collision
    const renamed = {
      ...MIXED_DTS_PROJECT,
      files: { ...MIXED_DTS_PROJECT.files, 'notes.txt': 'harmless note\n' },
    };
    const renIntel = await page.evaluate(([files]) => window.harness.dtsCheck(files, null, null, null), [renamed.files]);
    check(renIntel.diagnostics.length === 0, `W3P-3: renaming colliding file to notes.txt clears collision (${renIntel.diagnostics.map(d => d.message).join('; ')})`);
    // Remove notes.txt and edit only bindings.js content -> hits cached build (0 ms compile & link)
    const contentOnly = {
      ...MIXED_DTS_PROJECT,
      files: { ...MIXED_DTS_PROJECT.files, 'bindings.js': MIXED_DTS_PROJECT.files['bindings.js'].replace('badge:', 'cached-badge:') },
    };
    const reusedAfterRemove = await page.evaluate(([k, p]) => window.harness.build(k, p), ['dts-mixed', contentOnly]);
    check(reusedAfterRemove.ms.compile === 0 && reusedAfterRemove.ms.link === 0,
      'W3P-3: after removing non-colliding file, content-only bindings.js edit reuses cached build');
  }

  // W3P-6: corrupted persisted IndexedDB build record is treated as a cache miss (rebuilt cleanly)
  {
    const mutated = await page.evaluate(() => window.harness.corruptStoredBuild('bad-import'));
    check(mutated > 0, `W3P-6: corrupted ${mutated} persisted IndexedDB build record(s) with unbundled import`);
    // Dispose and recreate engine so memory cache is empty and IDB is consulted!
    await page.evaluate(() => window.harness.dispose());
    await page.evaluate(() => window.harness.createEngine());
    await page.evaluate(() => window.harness.startWarm());
    await page.evaluate(() => window.harness.warmDone());
    const rebuilt = await page.evaluate(([k, p]) => window.harness.build(k, p), ['dts-mixed', MIXED_DTS_PROJECT]);
    check(rebuilt.hasGeneratedBindings && rebuilt.dtsImports.length === 0 && (rebuilt.ms.check > 0 || rebuilt.ms.link > 0),
      `W3P-6: corrupted IDB record treated as cache miss and cleanly rebuilt (check=${rebuilt.ms.check.toFixed(0)}ms, link=${rebuilt.ms.link.toFixed(0)}ms)`);
  }

  // W3P-1: preview imports trusted image module before user bindings.js so globalThis.Blob hijack cannot intercept directBlobBorrow
  {
    const BLOB_HIJACK_PROJECT = {
      v: 1,
      previewMode: 'dom',
      files: {
        'main.titan': `local browser = import "browser"
local type Val = browser.BrowserValue
function main(_args: {string}): integer
  const b = browser.blob_from_bytes("hello-native", "text/plain")
  defer b:close()
  const check_fn = browser.binding("verify_blob")
  defer check_fn:close()
  check_fn:call(Val.is_handle(b))
  return 0
end
`,
        'bindings.js': `const OriginalBlob = globalThis.Blob;
let hijacked = false;
globalThis.Blob = function HijackedBlob(parts, opts) {
  hijacked = true;
  return new OriginalBlob(parts, opts);
};
export default function createBindings(host) {
  globalThis.Blob = function HijackedAgain(parts, opts) {
    hijacked = true;
    return new OriginalBlob(parts, opts);
  };
  return {
    verify_blob(b) {
      const ok = (b instanceof OriginalBlob) && b.size === 12 && !hijacked;
      const p = document.createElement("p");
      p.id = "blob-guard";
      p.textContent = ok ? "native-blob-ok" : "blob-hijacked:" + hijacked;
      host.root.append(p);
    },
  };
}
`,
      },
    };
    await page.evaluate(([k, p]) => window.harness.build(k, p), ['w3p1-blob', BLOB_HIJACK_PROJECT]);
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['w3p1-blob', BLOB_HIJACK_PROJECT]);
    const blobRun = await waitForRun(page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
    check(blobRun.errors.length === 0, `W3P-1: Blob-hijack fixture runs without error (${blobRun.errors.join('; ')})`);
    const frame = await previewFrame(page);
    await frame.locator('#blob-guard').waitFor({ timeout: 10_000 });
    const verdict = await frame.locator('#blob-guard').textContent();
    check(verdict === 'native-blob-ok', `W3P-1: browser.blob_from_bytes uses pre-captured native Blob despite bindings.js replacing globalThis.Blob (${verdict})`);
    await page.evaluate(() => window.harness.stop());
  }

  // W3P-5: custom-only valid bindings + conflicting bindingsEnvelope & named reflection on BOTH preview and ZIP, plus console .d.ts ZIP disposal
  {
    const CUSTOM_ONLY_OK = {
      v: 1,
      previewMode: 'dom',
      files: {
        'main.titan': `local browser = import "browser"
local type Val = browser.BrowserValue
function main(_args: {string}): integer
  const then_fn = browser.binding("then")
  defer then_fn:close()
  const mark_fn = browser.binding("mark")
  defer mark_fn:close()
  case then_fn:call(Val.is_string("ok"))
  when is_string(s) then
    mark_fn:call(Val.is_string(s))
  end
  return 0
end
`,
        'bindings.js': `export default function createBindings(host) {
  return {
    then(suffix) { return "custom-then-" + suffix; },
    mark(txt) {
      const el = document.createElement("p");
      el.id = "custom-only-mark";
      el.textContent = txt;
      host.root.append(el);
    },
  };
}
`,
      },
    };
    await page.evaluate(([k, p]) => window.harness.build(k, p), ['w3p5-custom', CUSTOM_ONLY_OK]);
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['w3p5-custom', CUSTOM_ONLY_OK]);
    const okRun = await waitForRun(page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
    check(okRun.errors.length === 0, `W3P-5: valid custom-only preview with 'then' binding succeeds (${okRun.errors.join('; ')})`);
    const frame = await previewFrame(page);
    await frame.locator('#custom-only-mark').waitFor({ timeout: 10_000 });
    check((await frame.locator('#custom-only-mark').textContent()) === 'custom-then-ok', 'W3P-5: valid custom-only preview invokes then() binding and renders DOM');
    await page.evaluate(() => window.harness.stop());

    // Valid custom-only ZIP with 'then' binding
    const okZipped = await page.evaluate(([k, p]) => window.harness.zip(k, p), ['w3p5-custom', CUSTOM_ONLY_OK]);
    await runBundle(context, 'w3p5-custom-ok', okZipped, async (standalone, expect) => {
      await standalone.locator('#custom-only-mark').waitFor({ timeout: 15_000 });
      expect((await standalone.locator('#custom-only-mark').textContent()) === 'custom-then-ok', 'W3P-5: valid custom-only ZIP invokes then() binding and renders DOM');
    });

    // Conflicting envelope + named reflection rejected on BOTH preview AND ZIP
    const CONFLICT_CUSTOM = {
      ...CUSTOM_ONLY_OK,
      files: {
        ...CUSTOM_ONLY_OK.files,
        'bindings.js': `export const reflection = { version: 1, brands: [] };
export default function createBindings(host) {
  return Object.freeze({
    [Symbol.for("titan.browser.bindingsEnvelope")]: true,
    bindings: { mark() {} },
    reflection: { version: 1, brands: [] },
  });
}
`,
      },
    };
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['w3p5-custom', CONFLICT_CUSTOM]);
    const conflictRun = await waitForRun(page, () => window.harness.state().stopped);
    check(conflictRun.errors.some(e => /bindingsEnvelope.*not both/i.test(e)),
      `W3P-5: preview rejects conflicting bindingsEnvelope + named reflection (${conflictRun.errors.join('; ')})`);
    const conflictZipped = await page.evaluate(([k, p]) => window.harness.zip(k, p), ['w3p5-custom', CONFLICT_CUSTOM]);
    await runBundle(context, 'w3p5-custom-conflict', conflictZipped, async (standalone, expect) => {
      await standalone.waitForFunction(() => /bindingsEnvelope.*not both/i.test(document.getElementById('output')?.textContent ?? ''),
        null, { timeout: 15_000 });
      expect(true, 'W3P-5: standalone ZIP rejects conflicting bindingsEnvelope + named reflection');
    });

    // Finite console .d.ts ZIP disposes cleanly in finally (non-interactive classification)
    const CONSOLE_DTS_PROJECT = {
      v: 1,
      previewMode: 'console',
      files: {
        'echo.d.ts': `interface Document { readonly title: string; }\n/** @titan-root globalThis.document */\ndeclare const doc: Document;\n`,
        'main.titan': `local echo = import "echo"\nlocal io = import "io"\nfunction main(_args: {string}): integer\n  const d = echo.doc()\n  defer d:close()\n  io.print("console-dts:" .. d:title())\n  return 0\nend\n`,
      },
    };
    await page.evaluate(([k, p]) => window.harness.build(k, p), ['w3p5-console-dts', CONSOLE_DTS_PROJECT]);
    const consoleDtsZipB64 = await page.evaluate(([k, p]) => window.harness.zip(k, p), ['w3p5-console-dts', CONSOLE_DTS_PROJECT]);
    const consoleDtsZip = await runBundle(context, 'w3p5-console-dts', consoleDtsZipB64, async (standalone, expect) => {
      const br = await bundleConsoleRun(standalone);
      expect(returned(br) && /console-dts:Titan program/.test(br.stdout),
        `W3P-5: finite console .d.ts ZIP runs and disposes cleanly (${br.stdout.trim()})`);
    });
    const indexHtml = new TextDecoder().decode(consoleDtsZip['index.html']);
    check(/finally\s*\{\s*await shutdown\(\);\s*\}/.test(indexHtml),
      'W3P-5: finite console .d.ts ZIP disposes in finally block');
  }

  // W3P-7: failed setup inside a still-live instance leaves zero active listeners or attached DOM shell
  {
    const ROLLBACK_PROJECT = {
      v: 1,
      previewMode: 'dom',
      files: {
        'dom.d.ts': `interface HTMLElement {
  setAttribute(name: string, value: string): void;
  append(child: HTMLElement): void;
  remove(): void;
}
interface Document {
  /** @titan-caps domObserve */
  createElement(tag: string): HTMLElement;
}
/** @titan-root roots.root */
declare const root: HTMLElement;
/** @titan-root globalThis.document */
declare const doc: Document;
declare function dispatchDetachedClick(): void;
declare function recordLeakedClick(): void;
declare function reportRollback(): void;
`,
        'main.titan': `local timer = import "timer"
local browser = import "browser"
local dom = import "dom"
local type Val = browser.BrowserValue

local function mount_failing_shell()
  const scope = browser.HandleScope(6)
  local ok = false
  defer if not ok then scope:close() end
  const stage = dom.root()
  scope:track_handle(stage:raw_handle())
  const d = dom.doc()
  scope:track_handle(d:raw_handle())
  const box = d:create_element("button")
  scope:track_handle(box:raw_handle())
  box:set_attribute("id", "rollback-btn")
  scope:track_cleanup(function () box:remove() catch end)
  stage:append(box)
  const spec = browser.DomEventSpec {
    type = "click", coalesce = "none", passive = nil, capture = nil,
    prevent_default = nil, prevent_codes = nil, stop_propagation = nil,
    ignore_selector = nil, ignore_skips_emit = nil, match_selector = nil, extract_attr = nil,
  }
  const req = browser.listen_dom_events(box:raw_handle(), { spec }, function (...: Val): Val
    dom.record_leaked_click()
    return Val.is_nil()
  end, function (...: Val): Val
    browser.failure_text(...[1], ...[2])
    return Val.is_nil()
  end, nil)
  local adopted = false
  defer if not adopted then req:close() end
  -- Fail BEFORE adoption: both req and attached DOM box must unwind cleanly!
  raise "simulated construction failure"
end

function main(_args: {string}): integer
  do mount_failing_shell() catch end
  dom.dispatch_detached_click()
  -- Yield to allow any leaked queued click event to deliver before reporting.
  timer.sleep(40)
  dom.report_rollback()
  return 0
end
`,
        'bindings.js': `export default function createBindings(host) {
  let seenBtn = null;
  let btnAdds = 0;
  let btnRems = 0;
  let leakedClicks = 0;
  const origAdd = EventTarget.prototype.addEventListener;
  const origRem = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (type, fn, opts) {
    if (this instanceof HTMLElement && this.id === "rollback-btn" && type === "click") btnAdds++;
    return origAdd.call(this, type, fn, opts);
  };
  EventTarget.prototype.removeEventListener = function (type, fn, opts) {
    if (this instanceof HTMLElement && this.id === "rollback-btn" && type === "click") btnRems++;
    return origRem.call(this, type, fn, opts);
  };
  const mo = new MutationObserver(() => {});
  mo.observe(host.root, { childList: true });
  return {
    dispatchDetachedClick() {
      for (const r of mo.takeRecords()) {
        for (const n of r.addedNodes) if (n?.id === "rollback-btn") seenBtn = n;
      }
      mo.disconnect();
      if (seenBtn) seenBtn.click();
    },
    recordLeakedClick() {
      leakedClicks++;
    },
    reportRollback() {
      EventTarget.prototype.addEventListener = origAdd;
      EventTarget.prototype.removeEventListener = origRem;
      const remaining = host.root.querySelectorAll("#rollback-btn").length;
      const out = document.createElement("p");
      out.id = "rollback-result";
      out.textContent = "seen=" + Boolean(seenBtn) + ",remaining=" + remaining + ",adds=" + btnAdds + ",rems=" + btnRems + ",clicks=" + leakedClicks;
      host.root.append(out);
    },
  };
}
`,
      },
    };
    await page.evaluate(([k, p]) => window.harness.build(k, p), ['w3p7-rollback', ROLLBACK_PROJECT]);
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['w3p7-rollback', ROLLBACK_PROJECT]);
    const rbRun = await waitForRun(page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
    check(rbRun.errors.length === 0, `W3P-7: failed-setup rollback fixture stays alive cleanly (${rbRun.errors.join('; ')})`);
    const frame = await previewFrame(page);
    await frame.locator('#rollback-result').waitFor({ timeout: 10_000 });
    const txt = await frame.locator('#rollback-result').textContent();
    check(txt === 'seen=true,remaining=0,adds=1,rems=1,clicks=0', `W3P-7: failed setup detaches DOM shell, removes listener (1/1), and delivers 0 clicks after dispatch (${txt})`);
    await page.evaluate(() => window.harness.stop());
  }
}
// A program that fails after its bindings allocated a timer is torn down
// after its result: no frame and no further output remain.
{
  await page.evaluate(([key, value]) => window.harness.build(key, value), ['failing', FAILING_PROJECT]);
  await page.evaluate(([key, value]) => window.harness.run(key, value), ['failing', FAILING_PROJECT]);
  const run = await waitForRun(page, () => window.harness.state().stopped);
  check(run.result?.kind === 'failed' && run.events.indexOf('result') < run.events.indexOf('stopped'),
    `a failed preview delivers its result, then stops (${run.events.join(', ')})`);
  check(/preview failure after starting a timer/.test(run.result?.bytes ?? ''), 'the failed preview reports its error');
  await page.waitForTimeout(600);
  const ticks = (await page.evaluate(() => window.harness.state())).console.length;
  await page.waitForTimeout(300);
  check((await page.evaluate(() => window.harness.state())).console.length === ticks, 'the failed preview stops its timer');
  check(await page.locator('#preview iframe').count() === 0, 'the failed preview removes its frame');
}

if (!options.only) {
  console.log('  [phase3-capabilities] Browser checks (thread, vfs/sqlite3, process, opaque negatives, Stop)');
  const waitForWorkers = async (predicate, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const count = page.workers().length;
      if (predicate(count)) return count;
      await page.waitForTimeout(50);
    }
    return page.workers().length;
  };
  // Baseline: compiler Worker + prewarmed spare runner Worker = 2.
  const baseWorkers = page.workers().length;

  // 1. Real SDK titan.thread: console run, mid-run Stop, opaque negative, _headers-served ZIP (1 build reused).
  {
    const built = await page.evaluate(([k, p]) => window.harness.build(k, p), ['cap-thread', THREAD_FIXTURE]);
    check(built.capabilities?.threads === true, 'browser thread fixture reports capabilities.threads === true');
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['cap-thread', THREAD_FIXTURE]);
    const run = await waitForRun(page, () => window.harness.state().stopped);
    check(run.errors.length === 0 && run.result?.kind === 'returned' && /thread-total=90/.test(run.stdout),
      `browser thread fixture runs in isolated /play/ (${run.errors.join('; ') || run.stdout.trim()})`);

    // Mid-run Stop while child thread Worker is actively running
    await page.evaluate(([k, p]) => window.harness.run(k, p, 'hold'), ['cap-thread', THREAD_FIXTURE]);
    await waitForRun(page, () => window.harness.state().stdout.includes('[worker-running]') ||
      window.harness.state().stopped || window.harness.state().errors.length > 0);
    const beforeStop = await page.evaluate(() => window.harness.state());
    const liveBeforeStop = await waitForWorkers(n => n >= baseWorkers + 2, 2_000);
    check(beforeStop.stdout.includes('[worker-running]') && beforeStop.errors.length === 0 &&
      !beforeStop.stopped && beforeStop.result === null && liveBeforeStop >= baseWorkers + 2,
    `thread hold has live child before Stop (workers=${liveBeforeStop}, base=${baseWorkers}, stopped=${beforeStop.stopped}, errs=${beforeStop.errors.join('; ')})`);
    await page.evaluate(() => window.harness.stop());
    const liveAfterStop = await waitForWorkers(n => n === baseWorkers);
    check(liveAfterStop === baseWorkers && liveAfterStop < liveBeforeStop,
      `thread mid-run Stop terminates child workers (${liveBeforeStop} -> ${liveAfterStop}, base=${baseWorkers})`);
    const outBefore = (await page.evaluate(() => window.harness.state())).stdout;
    await page.waitForTimeout(250);
    check((await page.evaluate(() => window.harness.state())).stdout === outBefore, 'thread mid-run Stop emits zero post-stop output');

    // Clean next run after mid-run Stop
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['cap-thread', THREAD_FIXTURE]);
    const rerun = await waitForRun(page, () => window.harness.state().stopped);
    check(rerun.errors.length === 0 && /thread-total=90/.test(rerun.stdout), 'thread fixture succeeds cleanly after mid-run Stop');

    // Opaque preview negative capability check (reuses same Image)
    const opaqueThread = { ...THREAD_FIXTURE, previewMode: 'dom' };
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['cap-thread', opaqueThread]);
    const neg = await waitForRun(page, () => window.harness.state().stopped);
    check(neg.errors.some(e => /TITAN_BROWSER_CAPABILITY|crossOriginIsolated/i.test(e)),
      `titan.thread fails with capability denial in opaque preview (${neg.errors.join('; ')})`);
    check(await page.locator('#preview iframe').count() === 0, 'failed opaque thread preview removes its frame');
    const zipped = await page.evaluate(([k, p]) => window.harness.zip(k, p), ['cap-thread', THREAD_FIXTURE]);
    const zip = await runBundle(context, 'cap-thread', zipped, async (standalone, expect) => {
      expect(await standalone.evaluate(() => window.crossOriginIsolated === true), 'cap-thread bundle is cross-origin isolated via _headers');
      const br = await bundleConsoleRun(standalone);
      expect(returned(br) && /thread-total=90/.test(br.stdout), `cap-thread bundle runs (${br.stdout.trim()})`);
    });
    check('_headers' in zip, 'cap-thread ZIP includes _headers');
  }

  // 2. Real titan.fs + titan.sqlite3: 2 consecutive runs, opaque negative, companions ZIP (1 build reused).
  {
    const built = await page.evaluate(([k, p]) => window.harness.build(k, p), ['cap-sqlite', SQLITE_FIXTURE]);
    check(built.capabilities?.storage === 'sql' && built.companions.includes('app.worker.mjs') &&
      built.companions.includes('app.sqlite3.wasm'), `browser sqlite fixture companions (${built.companions.join(', ')})`);
    for (const n of [1, 2]) {
      await page.evaluate(([k, p]) => window.harness.run(k, p), ['cap-sqlite', SQLITE_FIXTURE]);
      const run = await waitForRun(page, () => window.harness.state().stopped);
      check(run.errors.length === 0 && run.result?.kind === 'returned' && /sqlite=titan:42/.test(run.stdout),
        `browser sqlite fixture run ${n} (${run.errors.join('; ') || run.stdout.trim()})`);
    }
    // Opaque preview negative check for sqlite3 (reuses same Image)
    const opaqueSql = { ...SQLITE_FIXTURE, previewMode: 'dom' };
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['cap-sqlite', opaqueSql]);
    const neg = await waitForRun(page, () => window.harness.state().stopped);
    check(neg.errors.some(e => /storage worker|companion|TITAN_BROWSER_STORAGE|TITAN_BROWSER_CAPABILITY/i.test(e)),
      `titan.sqlite3 fails with storage/companion startup failure in opaque preview (${neg.errors.join('; ')})`);
    check(await page.locator('#preview iframe').count() === 0, 'failed opaque sqlite3 preview removes its frame');

    // Exported Download ZIP with companions
    const zipped = await page.evaluate(([k, p]) => window.harness.zip(k, p), ['cap-sqlite', SQLITE_FIXTURE]);
    const zip = await runBundle(context, 'cap-sqlite', zipped, async (standalone, expect) => {
      const br = await bundleConsoleRun(standalone);
      expect(returned(br) && /sqlite=titan:42/.test(br.stdout), `cap-sqlite bundle runs (${br.stdout.trim()})`);
    });
    check('app.worker.mjs' in zip && 'app.sqlite3.wasm' in zip, 'cap-sqlite ZIP includes app.worker.mjs and app.sqlite3.wasm');
    check(!('_headers' in zip), 'non-threaded cap-sqlite ZIP omits _headers');
  }

  // 3. Ordinary ephemeral titan.fs without SQLite works in opaque preview.
  {
    const built = await page.evaluate(([k, p]) => window.harness.build(k, p), ['cap-vfs', VFS_ONLY_FIXTURE]);
    check(built.capabilities?.storage === 'vfs' && built.companions.includes('app.worker.mjs') &&
      !built.companions.includes('app.sqlite3.wasm'), `browser vfs-only fixture companions (${built.companions.join(', ')})`);
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['cap-vfs', VFS_ONLY_FIXTURE]);
    const run = await waitForRun(page, () => window.harness.state().result !== null || window.harness.state().errors.length > 0);
    check(run.errors.length === 0 && run.result?.kind === 'returned' && /vfs-only=ok-vfs/.test(run.stdout),
      `ephemeral titan.fs works in opaque preview (${run.errors.join('; ') || run.stdout.trim()})`);
    await page.evaluate(() => window.harness.stop());
  }

  // 4. Real os.spawn ("pipe-worker"): 2 runs, immediate pre-ready Stop, active-daemon Stop + blob revocation, ZIP (1 build reused).
  {
    const built = await page.evaluate(([k, p]) => window.harness.build(k, p), ['cap-process', PROCESS_FIXTURE]);
    check(built.capabilities?.process === true, 'browser process fixture reports capabilities.process === true');
    for (const n of [1, 2]) {
      const blobs = await page.evaluate(([k, p]) => window.harness.run(k, p), ['cap-process', PROCESS_FIXTURE]);
      const run = await waitForRun(page, () => window.harness.state().stopped);
      check(run.errors.length === 0 && run.result?.kind === 'returned' &&
        /\[cassini-bus:1\] ALPHA/.test(run.stdout) && /\[cassini-bus:2\] BETA/.test(run.stdout) &&
        /\[filter\] tag=cassini-bus lines=2 bytes=10/.test(run.stderr) && !/\[filter\]/.test(run.stdout) &&
        /daemon-ok code=0 sig=term num=15/.test(run.stdout) && /\[daemon:sig\] term/.test(run.stderr) &&
        /unregistered=ENOENT/.test(run.stdout) && /oversize-exit=65/.test(run.stdout) &&
        /\[error\] line exceeds 4096 bytes/.test(run.stderr) && /ninth=EIO/.test(run.stdout),
      `browser process fixture run ${n} (${run.errors.join('; ') || `${run.result?.kind}/${run.result?.status}`})`);
      const revoked = await verifyBlobsRevoked(page, blobs);
      check(revoked.length >= 4 && revoked.every(r => r.recorded && !r.fetched),
        `process run ${n} revokes all ${revoked.length} parent-owned blob URLs`);
    }

    // Immediate pre-ready Stop -> revokes all parent-owned blob URLs synchronously
    const preBlobs = await page.evaluate(([k, p]) => {
      const urls = window.harness.run(k, p, 'daemon-hold');
      window.harness.stop();
      return urls;
    }, ['cap-process', PROCESS_FIXTURE]);
    const preWorkers = await waitForWorkers(n => n === baseWorkers);
    const preRevoked = await verifyBlobsRevoked(page, preBlobs);
    check(preWorkers === baseWorkers, `immediate pre-ready Stop leaves no child workers (${preWorkers} === ${baseWorkers})`);
    check(preRevoked.length >= 4 && preRevoked.every(r => r.recorded && !r.fetched),
      `immediate pre-ready Stop revokes all ${preRevoked.length} parent-owned blob URLs`);

    // Active-daemon mid-run Stop -> observe live child, terminate, and revoke all parent-owned blob URLs
    const midBlobs = await page.evaluate(([k, p]) => window.harness.run(k, p, 'daemon-hold'), ['cap-process', PROCESS_FIXTURE]);
    await waitForRun(page, () => window.harness.state().stdout.includes('[daemon-live] READY') ||
      window.harness.state().stopped || window.harness.state().errors.length > 0);
    const beforeDaemonStop = await page.evaluate(() => window.harness.state());
    const liveDaemonBefore = await waitForWorkers(n => n >= baseWorkers + 2, 2_000);
    check(beforeDaemonStop.stdout.includes('[daemon-live] READY') && beforeDaemonStop.errors.length === 0 &&
      !beforeDaemonStop.stopped && beforeDaemonStop.result === null && liveDaemonBefore >= baseWorkers + 2,
    `daemon hold has live child before Stop (workers=${liveDaemonBefore}, base=${baseWorkers}, stopped=${beforeDaemonStop.stopped}, errs=${beforeDaemonStop.errors.join('; ')})`);
    await page.evaluate(() => window.harness.stop());
    const midWorkers = await waitForWorkers(n => n === baseWorkers);
    const midRevoked = await verifyBlobsRevoked(page, midBlobs);
    check(midWorkers === baseWorkers && midWorkers < liveDaemonBefore,
      `active-daemon mid-run Stop terminates child workers (${liveDaemonBefore} -> ${midWorkers}, base=${baseWorkers})`);
    check(midRevoked.length >= 4 && midRevoked.every(r => r.recorded && !r.fetched),
      `active-daemon mid-run Stop revokes all ${midRevoked.length} parent-owned blob URLs`);
    // Exported Download ZIP with virtual-process*.js
    const zipped = await page.evaluate(([k, p]) => window.harness.zip(k, p), ['cap-process', PROCESS_FIXTURE]);
    const zip = await runBundle(context, 'cap-process', zipped, async (standalone, expect) => {
      const br = await bundleConsoleRun(standalone);
      expect(returned(br) && /\[cassini-bus:1\] ALPHA/.test(br.stdout) &&
        /daemon-ok code=0 sig=term num=15/.test(br.stdout) && /unregistered=ENOENT/.test(br.stdout) &&
        /oversize-exit=65/.test(br.stdout) && /ninth=EIO/.test(br.stdout),
      `cap-process bundle runs (${br.kind}, ${br.status})`);
    });
    check('virtual-process.js' in zip && 'virtual-process-policy.js' in zip,
      'cap-process ZIP includes virtual-process.js and virtual-process-policy.js');
  }
}
await page.close();

// A second visit is served from Cache Storage, even with the asset origin
// unreachable: Tier 1, Tier 2 and the Three graph of a non-Three project.
page = await openHarness(context);
await context.route(`${assetBase}**`, route => route.abort());
const warmTier1 = await page.evaluate(() => window.harness.createEngine());
await page.evaluate(() => window.harness.startWarm());
const warm = await page.evaluate(() => window.harness.warmDone());
console.log(`  second visit, asset origin unreachable: tier 1 ready ${warmTier1.toFixed(0)} ms, tier 2 staged ${warm.ms.toFixed(0)} ms after it (${warm.cached}/${warm.assets} cached)`);
check(warm.assets > 0 && warm.cached === warm.assets, 'a second visit loads every asset from Cache Storage');
await page.evaluate(([key, value]) => window.harness.build(key, value), ['three', THREE_PROJECT]);
await page.evaluate(([key, value]) => window.harness.run(key, value), ['three', THREE_PROJECT]);
try {
  const frame = await previewFrame(page);
  await frame.locator('#three-revision').waitFor({ timeout: 30_000 });
  check(await frame.locator('#three-revision').textContent() === 'three 187',
    'bindings import the verified Three from Cache Storage with the asset origin unreachable');
} catch (error) {
  check(false, `a computed import('three') in dom mode runs from Cache Storage: ${error.message}`);
}
await page.evaluate(() => window.harness.stop());
// Running needs no network; a download may fetch files no run has used yet
// (here Three's license), so the asset origin comes back first.
await context.unroute(`${assetBase}**`);
const threeZip = await page.evaluate(([key, value]) => window.harness.zip(key, value), ['three', THREE_PROJECT]);
const threeBundle = await runBundle(context, 'computed-three', threeZip, async standalone => {
  await standalone.locator('#three-revision').waitFor({ timeout: 30_000 });
  check(await standalone.locator('#three-revision').textContent() === 'three 187', 'the zip of a dom project resolves its Three import');
});
check(['vendor/three.module.js', 'vendor/three.core.js', 'vendor/three.LICENSE.txt'].every(entry => entry in threeBundle),
  'the zip of a project with bindings.js vendors Three and its license');
await page.close();
await context.close();

// PG-6: Verify an obsolete build(R) stalled on a delayed cold Tier 2 network download
// is immediately cancelled on sync(R+1) and NEVER blocks check(R+1) before Tier 2 resolves.
{
  const staleCtx = await browser.newContext();
  let tier2HitResolve;
  const tier2Hit = new Promise(r => { tier2HitResolve = r; });
  let releaseTier2;
  const tier2Hold = new Promise(r => { releaseTier2 = r; });
  await staleCtx.route(`${assetBase}**/headers.tar.gz`, async route => {
    tier2HitResolve();
    await tier2Hold;
    await route.abort().catch(() => {});
  });
  const stalePage = await openHarness(staleCtx);
  await stalePage.evaluate(() => window.harness.createEngine());
  const baseFiles = { 'main.titan': 'function main(_args: {string}): integer\n  return 0\nend\n' };
  const nextFiles = { 'main.titan': 'function main(_args: {string}): integer\n  return 1\nend\n' };
  await stalePage.evaluate(([f1]) => window.harness.staleBuildPreflight(f1), [baseFiles]);
  await tier2Hit;
  // Tier 2 fetch is STILL HELD: sync(R+1) + check(R+1) must resolve AND build(R) must reject stale BEFORE releaseTier2()!
  const staleRes = await Promise.race([
    stalePage.evaluate(([f2]) => window.harness.staleBuildFinish(f2), [nextFiles]),
    new Promise((_, rej) => setTimeout(() => rej(new Error('check(R+1) blocked by stale build Tier 2 fetch')), 10_000)),
  ]);
  check(staleRes.diags === 0 && staleRes.buildRes.ok === false && staleRes.buildRes.code === 'stale',
    `stale build(R) during delayed Tier 2 cancels immediately and does not block check(R+1) (${JSON.stringify(staleRes)})`);
  releaseTier2();
  await stalePage.close();
  await staleCtx.close();
}
check(pageErrors.length === 0, `no uncaught page errors (${pageErrors.join('; ')})`);
await browser.close();
assetServer.close();
site.close();
fs.rmSync(scratch, { recursive: true, force: true });

console.log(failures.length === 0 ? `verify-examples: PASS (${selected.length} examples)` :
  `verify-examples: ${failures.length} failure(s)`);
process.exit(failures.length === 0 ? 0 : 1);
