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
import { AssetManager, manifestCacheScope, validateManifestStructure } from '../src/playground/engine/assets.ts';
import { hasDtsFiles, isCompilerSourcePath, isPreviewMode, PREVIEW_MODES } from '../src/playground/engine/paths.ts';
import {
  analysisProfile, buildProfile, detectLocalCuiShadow, detectLocalGpuShadow, detectProviderConflicts,
  detectReachedCuiHud, detectReachedGpuWebgl, scanTitanImports,
} from '../src/playground/engine/providers.ts';
import { MAX_EPHEMERAL_FILE_BYTES, STORAGE_SQLITE_ASSET, STORAGE_WORKER_ASSET, StorageRelay } from '../src/playground/engine/storage-relay.ts';
import {
  Builder, compilerSources, loadProviderCatalog, loadTier1Assets, openCompiler, TIER2_PATHS, Toolchain,
  verifyEmittedProviders,
} from '../src/playground/engine/toolchain.ts';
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
  'hello-cui': async (frame, label, expect) => {
    const canvas = frame.locator('canvas').first();
    const before = await waitForCanvasDrawn(frame, 25_000);
    expect(before !== null && pngColorCount(before) > 20, `${label}: hello-cui canvas rendered`);
    if (!before) return;
    await canvas.click({ position: { x: 80, y: 172 } });
    const changed = await waitForCanvasDiff(frame, before, 30, 5_000);
    expect(changed > 30, `${label}: clicking "Click me" updated counter pixels (${changed} px)`);
    const taCount = await frame.locator('textarea').count();
    expect(taCount === 1, `${label}: CUI host mounts single hidden IME textarea (${taCount})`);
  },
  'todo-cui': async (frame, label, expect) => {
    const canvas = frame.locator('canvas').first();
    const before = await waitForCanvasDrawn(frame, 25_000);
    expect(before !== null && pngColorCount(before) > 20, `${label}: todo-cui canvas rendered`);
    if (!before) return;
    await canvas.click({ position: { x: 200, y: 90 } });
    await frame.waitForTimeout(200);
    const focusedTa = await frame.evaluate(() => document.activeElement?.tagName === 'TEXTAREA');
    expect(focusedTa, `${label}: clicking input focuses IME textarea without #stage stealing focus`);
    await frame.page().keyboard.insertText('Verify playground task');
    await frame.page().keyboard.press('Enter');
    const rowChanged = await waitForCanvasDiff(
      frame, before, 150, 8_000,
      { x0: 0, y0: 150, x1: before.width, y1: Math.min(before.height, 480) },
    );
    expect(rowChanged > 150, `${label}: adding a task rendered a row (${rowChanged} px)`);
  },
  'caffeine-instrument': async (frame, label, expect) => {
    const canvas = frame.locator('canvas').first();
    const before = await waitForCanvasDrawn(frame, 25_000);
    expect(before !== null && pngColorCount(before) > 20, `${label}: caffeine-instrument canvas rendered`);
    if (!before) return;
    const box = await canvas.boundingBox();
    expect(box !== null && box.width >= 300, `${label}: canvas has non-zero layout box`);
    if (!box) return;
    const ACCENT = [107, 163, 255];
    const countAccent = img => {
      const y0 = Math.max(0, img.height - 70);
      const y1 = Math.max(y0, img.height - 16);
      let n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = 20; x < img.width - 20; x++) {
          if (rgbNear(pngPixel(img, x, y), ACCENT, 34)) n++;
        }
      }
      return n;
    };
    const beforeAccent = countAccent(before);
    expect(beforeAccent === 0, `${label}: default caffeine verdict is non-warning (${beforeAccent} accent px)`);
    const colW = Math.min(box.width, 880);
    const left = (box.width - colW) / 2;
    const x16 = Math.round(left + 28 + (colW - 56 - 34) * (10 / 24));
    await canvas.click({ position: { x: x16, y: 260 } });
    let warned = 0;
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
      const cur = decodePng(await canvas.screenshot());
      warned = countAccent(cur);
      if (warned > 120) break;
      await frame.waitForTimeout(200);
    }
    expect(warned > 120, `${label}: clicking chart at 16:00 poured a cup and lit warning verdict (${warned} accent px)`);
  },
  'async-dashboard': async (frame, label, expect) => {
    const canvas = frame.locator('canvas').first();
    const a = await waitForCanvasDrawn(frame, 25_000);
    expect(a !== null && pngColorCount(a) > 20, `${label}: async-dashboard canvas rendered`);
    if (!a) return;
    const liveMoved = await waitForCanvasDiff(frame, a, 40, 4_000);
    expect(liveMoved > 40, `${label}: live telemetry samples redraw canvas (${liveMoved} px)`);
    const box = await canvas.boundingBox();
    const sideY = box ? Math.max(120, Math.round(box.height - 100)) : 500;
    await canvas.click({ position: { x: 100, y: sideY } });
    await frame.waitForTimeout(150);
    // Ctrl+K opens command palette; Escape closes it without stopping the app.
    await frame.page().keyboard.press('Control+k');
    await frame.waitForTimeout(450);
    await frame.page().keyboard.press('Escape');
    await frame.waitForTimeout(350);
    expect(await canvas.count() === 1, `${label}: Escape inside command palette did not stop preview`);
    // Reopen palette and run "pause".
    await frame.page().keyboard.press('Control+k');
    await frame.waitForTimeout(450);
    await frame.page().keyboard.insertText('pause');
    await frame.waitForTimeout(250);
    await frame.page().keyboard.press('Enter');
    await frame.waitForTimeout(1_400);
    const pausedA = decodePng(await canvas.screenshot());
    await frame.waitForTimeout(1_200);
    const pausedB = decodePng(await canvas.screenshot());
    const stillDiff = pngDiff(pausedA, pausedB);
    expect(stillDiff === 0, `${label}: paused dashboard stays still (${stillDiff} px changed)`);
  },
  'orbital-hud': async (frame, label, expect) => {
    const canvas = frame.locator('canvas').first();
    const a = await waitForCanvasDrawn(frame, 25_000);
    expect(a !== null && pngColorCount(a) > 20, `${label}: orbital-hud canvas rendered`);
    if (!a) return;
    const moving = await waitForCanvasDiff(frame, a, 1, 2_500);
    expect(moving > 0, `${label}: orbit animates while playing (${moving} px)`);
    // Click Play/Pause button (top-left control panel).
    await canvas.click({ position: { x: 70, y: 88 } });
    await frame.waitForTimeout(700);
    const pausedA = decodePng(await canvas.screenshot());
    await frame.waitForTimeout(600);
    const pausedB = decodePng(await canvas.screenshot());
    expect(pngDiff(pausedA, pausedB) === 0, `${label}: Pause freezes orbital animation (${pngDiff(pausedA, pausedB)} px)`);
    await canvas.click({ position: { x: 70, y: 88 } });
    const resumed = await waitForCanvasDiff(frame, pausedB, 1, 2_500);
    expect(resumed > 0, `${label}: clicking Play resumes orbital animation (${resumed} px)`);
  },
  'workbench-studio': async (frame, label, expect) => {
    const canvas = frame.locator('canvas').first();
    const a0 = await waitForCanvasDrawn(frame, 25_000);
    expect(a0 !== null && pngColorCount(a0) > 20, `${label}: workbench-studio canvas rendered`);
    if (!a0) return;
    // Wait briefly for scripted assistant + highlighted editor pane to settle.
    await frame.waitForTimeout(2_000);
    const a = decodePng(await canvas.screenshot());
    const KEYWORD = [198, 153, 248];
    let kw = 0;
    for (let y = 55; y < Math.min(a.height, 360); y++) {
      for (let x = 230; x < Math.min(a.width, 860); x++) {
        if (rgbNear(pngPixel(a, x, y), KEYWORD, 16)) kw++;
      }
    }
    expect(kw > 150, `${label}: Titan keywords highlighted in code editor (${kw} px)`);
    await canvas.click({ position: { x: 313, y: 30 } });
    const diffChanged = await waitForCanvasDiff(frame, a, 3_000, 4_000);
    expect(diffChanged > 3_000, `${label}: clicking Diff tab switches view (${diffChanged} px)`);
  },
  'gravity-assist-gpu': async (frame, label, expect) => {
    const canvas = frame.locator('canvas').first();
    const a0 = await waitForCanvasDrawn(frame, 30_000);
    expect(a0 !== null && pngColorCount(a0) > 40, `${label}: gravity-assist-gpu WebGL2 + CUI canvas rendered`);
    if (!a0) return;
    // Live mission animation advances spacecraft / plume / trail over time.
    const moved = await waitForCanvasDiff(frame, a0, 100, 5_000);
    expect(moved > 100, `${label}: gravity-assist-gpu animates live 3D scene (${moved} px)`);
    const box = await canvas.boundingBox();
    expect(box !== null && box.width >= 300 && box.height >= 200, `${label}: gravity-assist-gpu canvas has non-zero layout box`);
    // Focus viewport and press '?' to open CUI Help sheet, then Escape to close without stopping preview.
    if (box) {
      await canvas.click({ position: { x: Math.round(box.width * 0.55), y: Math.round(box.height * 0.5) } });
      await frame.waitForTimeout(150);
      const beforeHelp = decodePng(await canvas.screenshot());
      await frame.page().keyboard.press('Shift+?');
      const helpOpened = await waitForCanvasDiff(frame, beforeHelp, 800, 4_000);
      expect(helpOpened > 800, `${label}: pressing '?' opens CUI Help sheet (${helpOpened} px)`);
      await frame.page().keyboard.press('Escape');
      await frame.waitForTimeout(300);
      expect(await canvas.count() === 1, `${label}: Escape closes Help sheet without stopping preview`);
    }
  },
  'arcane-library': async (frame, label, expect) => {
    const canvas = frame.locator('canvas').first();
    const a0 = await waitForCanvasDrawn(frame, 30_000);
    expect(a0 !== null && pngColorCount(a0) > 60, `${label}: arcane-library WebGL2 + CUI canvas rendered`);
    if (!a0) return;
    const moved = await waitForCanvasDiff(frame, a0, 80, 5_000);
    expect(moved > 80, `${label}: arcane-library flickers dynamic lights live (${moved} px)`);
    const box = await canvas.boundingBox();
    expect(box !== null && box.width >= 300 && box.height >= 200, `${label}: arcane-library canvas has non-zero layout box`);
    if (box) {
      const beforeClick = decodePng(await canvas.screenshot());
      await canvas.click({ position: { x: Math.round(box.width * 0.45), y: Math.round(box.height * 0.52) } });
      await frame.waitForTimeout(350);
      const walked = await waitForCanvasDiff(frame, beforeClick, 100, 4_000);
      expect(walked > 100, `${label}: clicking inside arcane-library moves character / updates view (${walked} px)`);
    }
  },
};

function rgbNear(a, b, tol) {
  return Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;
}

/** Pure-Node 8-bit RGB/RGBA PNG decoder (filters 0..4) for WebGL2/Canvas2D screenshot pixel oracles. */
function decodePng(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idats = [];
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const len = view.getUint32(offset);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    const start = offset + 8;
    if (type === 'IHDR') {
      width = view.getUint32(start);
      height = view.getUint32(start + 4);
      bitDepth = bytes[start + 8];
      colorType = bytes[start + 9];
    } else if (type === 'IDAT') {
      idats.push(bytes.subarray(start, start + len));
    } else if (type === 'IEND') {
      break;
    }
    offset = start + len + 4;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`unsupported PNG format (depth=${bitDepth}, colorType=${colorType})`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const data = new Uint8Array(width * height * 4);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    for (let x = 0; x < stride; x++) {
      const v = raw[src++];
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let recon = v;
      if (filter === 1) recon = (v + a) & 255;
      else if (filter === 2) recon = (v + b) & 255;
      else if (filter === 3) recon = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) recon = (v + paeth(a, b, c)) & 255;
      cur[x] = recon;
    }
    const rowOut = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = x * bpp;
      const o = rowOut + x * 4;
      data[o] = cur[i];
      data[o + 1] = cur[i + 1];
      data[o + 2] = cur[i + 2];
      data[o + 3] = bpp === 4 ? cur[i + 3] : 255;
    }
    prev.set(cur);
  }
  return { width, height, data };
}

function pngPixel(img, x, y) {
  const cx = Math.max(0, Math.min(img.width - 1, Math.floor(x)));
  const cy = Math.max(0, Math.min(img.height - 1, Math.floor(y)));
  const i = (cy * img.width + cx) * 4;
  return [img.data[i], img.data[i + 1], img.data[i + 2]];
}

function pngColorCount(img, cap = 64) {
  const colors = new Set();
  for (let i = 0; i < img.data.length && colors.size < cap; i += 4 * 29) {
    colors.add((img.data[i] << 16) | (img.data[i + 1] << 8) | img.data[i + 2]);
  }
  return colors.size;
}

function pngDiff(a, b, region = null, tol = 24) {
  const x0 = Math.max(0, region?.x0 ?? 0);
  const y0 = Math.max(0, region?.y0 ?? 0);
  const x1 = Math.min(a.width, b.width, region?.x1 ?? a.width);
  const y1 = Math.min(a.height, b.height, region?.y1 ?? a.height);
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const ia = (y * a.width + x) * 4;
      const ib = (y * b.width + x) * 4;
      if (Math.abs(a.data[ia] - b.data[ib]) > tol ||
          Math.abs(a.data[ia + 1] - b.data[ib + 1]) > tol ||
          Math.abs(a.data[ia + 2] - b.data[ib + 2]) > tol) n++;
    }
  }
  return n;
}

async function waitForCanvasDrawn(frame, timeout = 20_000) {
  const canvas = frame.locator('canvas').first();
  await canvas.waitFor({ state: 'visible', timeout });
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const img = decodePng(await canvas.screenshot());
      if (pngColorCount(img) > 20) return img;
    } catch { /* canvas still initializing */ }
    await frame.waitForTimeout(200);
  }
  return null;
}

async function waitForCanvasDiff(frame, baseline, minPixels, timeout = 5_000, region = null) {
  const canvas = frame.locator('canvas').first();
  const deadline = Date.now() + timeout;
  let last = 0;
  while (Date.now() < deadline) {
    try {
      const cur = decodePng(await canvas.screenshot());
      last = pngDiff(baseline, cur, region);
      if (last >= minPixels) return last;
    } catch { /* retry */ }
    await frame.waitForTimeout(180);
  }
  return last;
}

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
// Independently enumerated non-CUI (13) and CUI (6) registry slugs (`P4C-8`):
// never derive Gate N0 classification from `analysisProfile` itself.
const EXPECTED_NON_CUI_SLUGS = [
  'saturns-moons',
  'options-and-maps',
  'generics',
  'errors-and-traces',
  'tasks-and-timers',
  'json-roundtrip',
  'mini-react',
  'huygens-lander',
  'gravity-assist',
  'fetch-json',
  'vfs-sqlite',
  'parallel-threads',
  'virtual-processes',
];
const EXPECTED_CUI_SLUGS = [
  'hello-cui',
  'todo-cui',
  'caffeine-instrument',
  'async-dashboard',
  'orbital-hud',
  'workbench-studio',
];
const EXPECTED_CUI_GPU_SLUGS = [
  'gravity-assist-gpu',
  'arcane-library',
];
const NON_CUI_SLUG_SET = new Set(EXPECTED_NON_CUI_SLUGS);
const CUI_SLUG_SET = new Set(EXPECTED_CUI_SLUGS);
const CUI_GPU_SLUG_SET = new Set(EXPECTED_CUI_GPU_SLUGS);

const slugs = examples.map(example => example.slug);
if (slugs.length === 0) fatal('the examples registry is empty');
const expectedTotal = EXPECTED_NON_CUI_SLUGS.length + EXPECTED_CUI_SLUGS.length + EXPECTED_CUI_GPU_SLUGS.length;
if (slugs.length !== expectedTotal) {
  fatal(`registry slug count mismatch: expected ${expectedTotal}, got ${slugs.length}`);
}
const isPreview = example => 'bindings.js' in example.files || hasDtsFiles(example.files) || example.previewMode !== 'console';
for (const slug of slugs) {
  const example = examples.find(entry => entry.slug === slug);
  const hits = [NON_CUI_SLUG_SET.has(slug), CUI_SLUG_SET.has(slug), CUI_GPU_SLUG_SET.has(slug)].filter(Boolean).length;
  if (hits !== 1) fatal(`registry slug ${slug} must appear in exactly one independent N0 enumeration set`);
  const expectedProviders = CUI_GPU_SLUG_SET.has(slug) ? ['cui', 'gpu'] : CUI_SLUG_SET.has(slug) ? ['cui'] : [];
  const actualProviders = [...(example.providers ?? [])].sort();
  if (actualProviders.join(',') !== expectedProviders.join(',')) {
    fatal(`registry slug ${slug} providers=${JSON.stringify(example.providers)} disagrees with independent N0 enumeration (${JSON.stringify(expectedProviders)})`);
  }
  const expectedProfile = CUI_GPU_SLUG_SET.has(slug) ? 'cui+gpu' : CUI_SLUG_SET.has(slug) ? 'cui' : 'base';
  const profile = analysisProfile(example.files);
  if (profile !== expectedProfile) {
    fatal(`registry slug ${slug} analysisProfile=${profile} disagrees with independent N0 enumeration (${expectedProfile})`);
  }
  const interactive = isPreview(example);
  if (!(interactive ? PREVIEW : CONSOLE)[slug]) fatal(`no verification for ${interactive ? 'preview' : 'console'} example ${slug}`);
}
for (const slug of [...EXPECTED_NON_CUI_SLUGS, ...EXPECTED_CUI_SLUGS, ...EXPECTED_CUI_GPU_SLUGS]) {
  if (!slugs.includes(slug)) fatal(`independent N0 enumeration names missing example ${slug}`);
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
  try {
    validateManifestStructure(manifest);
  } catch (error) {
    fatal(`invalid staged manifest: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const row of manifest.assets) {
    check(!('sha256' in row), `${row.path}: manifest.assets row must stay digest-free (obs-054f0847)`);
  }
}
const versionDir = path.join(staged, manifest.version);
const rows = new Map(manifest.assets.map(row => [row.path, row]));
const verified = new Map();
const nodeAssetLookups = [];
function assetBytes(name) {
  nodeAssetLookups.push(name);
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
  manifest,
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
const requiredNotices = ['link-plan.json', 'licenses/image-NOTICES.txt', 'licenses/binaryen-LICENSE.txt',
  'licenses/emscripten/emscripten-LICENSE.txt', 'licenses/toolchain/llvm-LICENSE.txt', 'licenses/toolchain/wasi-libc-LICENSE.txt',
  'licenses/toolchain/yowasp-clang-LICENSE.txt', 'licenses/toolchain/yowasp-runtime-LICENSE.txt', 'licenses/titan-LICENSE.txt',
  'vendor/three.LICENSE.txt'];
if (manifest.providers?.cui) requiredNotices.push(manifest.providers.cui.noticesPath);
if (manifest.providers?.gpu) requiredNotices.push(manifest.providers.gpu.noticesPath);
for (const name of requiredNotices) {
  try {
    check(assetBytes(name).length > 0, `the release carries ${name}`);
  } catch (error) {
    check(false, `the release carries ${name} (${error.message})`);
  }
}
// Verify P0 geometric growth patch & -O1 recipe invariant on staged assets.
{
  const llvmText = text.decode(assetBytes('llvm.mjs'));
  check(/this\.file\._owned/.test(llvmText) && /cap\s*\*=\s*2/.test(llvmText) &&
    !/new Uint8Array\(Math\.max\(this\.file\.data\.length/.test(llvmText),
  'staged llvm.mjs preserves P0 geometric WriteStream.write growth');
  const recipeJson = JSON.parse(text.decode(assetBytes('llvm-recipe.json')));
  check(Array.isArray(recipeJson.cc1) && recipeJson.cc1.includes('-O1'),
    'staged llvm-recipe.json compiles user C at -O1');
}
nodeAssetLookups.length = 0;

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
const assetRequests = [];
assetServer.on('request', request => {
  assetRequests.push(request.url ?? '');
});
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
const tier1Assets = await loadTier1Assets(nodeAssets);
const compiler = await openCompiler(nodeAssets, { tier1: tier1Assets });
const tier1Ms = performance.now() - started;
const extraCatalogs = new Map();
async function getProviderCatalog(id) {
  if (!extraCatalogs.has(id)) extraCatalogs.set(id, await loadProviderCatalog(nodeAssets, id));
  return extraCatalogs.get(id);
}
const profileCompilers = new Map([['base', compiler]]);
const PROFILE_IDS = { base: [], cui: ['cui'], gpu: ['gpu'], 'cui+gpu': ['cui', 'gpu'] };
async function getProfileCompiler(profile) {
  if (!profileCompilers.has(profile)) {
    const catalogs = await Promise.all(PROFILE_IDS[profile].map(id => getProviderCatalog(id)));
    profileCompilers.set(profile, await openCompiler(nodeAssets, { providers: catalogs, tier1: tier1Assets }));
  }
  return profileCompilers.get(profile);
}
started = performance.now();
const toolchain = await Toolchain.open(nodeAssets);
const tier2Ms = performance.now() - started;
console.log(`  tier 1 open ${tier1Ms.toFixed(0)} ms, tier 2 open ${tier2Ms.toFixed(0)} ms`);
const builder = new Builder(
  profile => getProfileCompiler(profile),
  manifestCacheScope(manifest),
  null,
  manifest,
);

// Run non-CUI examples first, then CUI-only examples, then CUI+GPU examples so Node Gate N0
// proves 0 CUI/GPU lookups on base projects and 0 GPU lookups on CUI-only projects (`P4C-8`, `B6.4`).
const nonCuiSelected = selected.filter(example => NON_CUI_SLUG_SET.has(example.slug));
const cuiOnlySelected = selected.filter(example => CUI_SLUG_SET.has(example.slug));
const cuiGpuSelected = selected.filter(example => CUI_GPU_SLUG_SET.has(example.slug));
const orderedSelected = [...nonCuiSelected, ...cuiOnlySelected, ...cuiGpuSelected];

const isCuiAssetName = name => name.startsWith('providers/cui/') || name === 'licenses/cui-NOTICES.txt';
const isGpuAssetName = name => name.startsWith('providers/gpu/') || name === 'licenses/gpu-NOTICES.txt';
let checkedNodeZeroCui = false;
let checkedNodeZeroGpu = false;
for (const example of orderedSelected) {
  if (!checkedNodeZeroCui && !NON_CUI_SLUG_SET.has(example.slug)) {
    checkedNodeZeroCui = true;
    const leaked = nodeAssetLookups.filter(name => isCuiAssetName(name) || isGpuAssetName(name));
    check(leaked.length === 0,
      `Node N0 (base): ${nonCuiSelected.length} non-CUI examples triggered 0 CUI/GPU asset lookups (${leaked.join(', ')})`);
  }
  if (!checkedNodeZeroGpu && CUI_GPU_SLUG_SET.has(example.slug)) {
    checkedNodeZeroGpu = true;
    const leaked = nodeAssetLookups.filter(isGpuAssetName);
    check(leaked.length === 0,
      `Node N0 (cui-only): ${nonCuiSelected.length + cuiOnlySelected.length} non-GPU examples triggered 0 GPU asset lookups (${leaked.join(', ')})`);
  }
  const slug = example.slug;
  const profile = analysisProfile(example.files);
  const activeCompiler = await getProfileCompiler(profile);
  console.log(`  ${slug}`);
  const sources = compilerSources(example.files);
  started = performance.now();
  const diagnostics = activeCompiler.check(sources);
  const checkMs = performance.now() - started;
  check(!diagnostics.some(d => d.severity === 'error'),
    `${slug}: check reports no errors (${diagnostics.map(d => d.message).join('; ')})`);
  let dtsResult = null;
  if (hasDtsFiles(example.files)) {
    dtsResult = activeCompiler.generate_dts(sources);
    check(dtsResult.diagnostics.length === 0 && typeof dtsResult.combined_bindings === 'string' && dtsResult.combined_bindings.length > 0,
      `${slug}: generate_dts produces combined_bindings with 0 diagnostics (${dtsResult.diagnostics.map(d => d.message).join('; ')})`);
    const firstDts = Object.keys(sources).filter(file => file.endsWith('.d.ts')).sort()[0];
    const brokenDts = { ...sources, [firstDts]: `${sources[firstDts]}\ntype __BrokenConditional<T> = T extends string ? number : boolean;\n` };
    const brokenDiags = activeCompiler.check(brokenDts);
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
  if (profile === 'cui+gpu') {
    check(build.providers?.join(',') === 'gpu,cui' && build.gpuWebgl === true,
      `${slug}: CUI+GPU build reports providers=['gpu','cui'] and gpuWebgl=true (got ${JSON.stringify(build.providers)} / ${String(build.gpuWebgl)})`);
  } else if (profile === 'cui') {
    check(build.providers?.join(',') === 'cui' && !build.gpuWebgl,
      `${slug}: CUI build reports providers=['cui'] and no gpuWebgl (got ${JSON.stringify(build.providers)})`);
  } else {
    check((!build.providers || build.providers.length === 0) && !build.gpuWebgl,
      `${slug}: non-CUI build reports no extra providers`);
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
  // Node-phase Gate P2: scanner, local-cui shadow (incl. sentinel filenames A2), and pre-lld digest rejection.
  console.log('  [phase4-node] Gate P2 (scanner, sentinels, pre-lld digest) & Gate R1 (StorageRelay protocol)');
  {
    check(PREVIEW_MODES.includes('cui') && isPreviewMode('cui') && !isPreviewMode('unknown'),
      'P4D-9: unified PREVIEW_MODES includes cui');
    check(detectLocalCuiShadow({ 'main.titan': '', 'cui.titan': '' }), 'P2: cui.titan triggers local shadow');
    check(detectLocalCuiShadow({ 'main.titan': '', 'cui/foo.titan': '' }), 'P2: cui/foo.titan triggers local shadow');
    check(detectLocalCuiShadow({ 'main.titan': '', 'cui.notes': 'hi' }), 'A2: non-compiler sentinel cui.notes triggers local shadow');
    check(detectLocalCuiShadow({ 'main.titan': '', 'cui/asset.txt': 'hi' }), 'A2: non-compiler sentinel cui/asset.txt triggers local shadow');
    check(analysisProfile({
      'main.titan': 'local cui = import "cui"\nfunction main(_a: {string}): integer return cui.val() end\n',
      'cui.titan': 'function val(): integer return 7 end\n',
    }) === 'base', 'P2: local cui.titan keeps analysisProfile at base');
    check(analysisProfile({
      'main.titan': 'function main(_a: {string}): integer return 0 end\n',
      'only.native.titan': 'local cui = import "cui"\n',
    }) === 'base', 'P2: inactive only.native.titan import stays base');
    check(analysisProfile({
      'main.titan': '-- local a = import "cui"\n--[[ local b = import "cui.app" ]]\n' +
        'foreign import "cui/cui.h"\nlocal s = \'local x = import "cui"\'\n' +
        'local m = import "cui.titan"\nfunction main(_a: {string}): integer return 0 end\n',
    }) === 'base', 'P2: comments, strings, foreign import, and .titan suffix stay base');
    check(analysisProfile({
      'main.titan': 'local c = import [[cui]]\nfunction main(_a: {string}): integer return 0 end\n',
    }) === 'cui', 'P2: long-string import [[cui]] selects cui profile');
    check(analysisProfile({
      'main.titan': 'local c = import "\\x63ui"\nfunction main(_a: {string}): integer return 0 end\n',
    }) === 'cui', 'P2: escaped import "\\x63ui" selects cui profile');
    const scanned = scanTitanImports('local a = import ("cui.controls")\nlocal b = import "cui.titan"\n');
    check(scanned.length === 2 && scanned[0].name === 'cui.controls' && !scanned[0].sourceRequired &&
      scanned[1].name === 'cui' && scanned[1].sourceRequired,
    `P2: scanTitanImports distinguishes module vs sourceRequired (${JSON.stringify(scanned)})`);
    // P4C-7: LF-CR & CR-LF long-string initial newline stripping, reserved owned/finally keywords, and folder-main HUD ownership
    {
      const lfcr = scanTitanImports('local c = import [[\n\rcui]]\n');
      const crlf = scanTitanImports('local c = import [[\r\ncui]]\n');
      check(lfcr.length === 1 && lfcr[0].name === 'cui' && crlf.length === 1 && crlf[0].name === 'cui',
        `P4C-7: long-string initial \\n\\r and \\r\\n both strip cleanly (${JSON.stringify({ lfcr, crlf })})`);
      const kwBlocked = scanTitanImports('local owned = import "cui"\nlocal finally = import "cui.app"\n');
      check(kwBlocked.length === 0,
        `P4C-7: reserved keywords owned/finally cannot stand as import binding names (${JSON.stringify(kwBlocked)})`);
      const flatWithUnusedNested = {
        'main.titan': 'local cui = import "cui"\nlocal ui = import "ui"\nfunction main(_a: {string}): integer return ui.val() end\n',
        'ui.titan': 'function val(): integer return 1 end\n',
        'ui/tools.titan': 'local web = import "cui.web"\nfunction h(): integer return 2 end\n',
      };
      check(detectReachedCuiHud(flatWithUnusedNested, ['main.c', 'ui.c']) === false,
        'P4C-7: flat ui.titan never pulls in unrelated nested ui/tools.titan importing cui.web');
      const folderWithContributor = {
        'main.titan': 'local cui = import "cui"\nlocal ui = import "ui"\nfunction main(_a: {string}): integer return ui.val() end\n',
        'ui/ui.titan': 'function val(): integer return 1 end\n',
        'ui/tools.titan': 'local web = import "cui.web"\nfunction h(): integer return 2 end\n',
      };
      check(detectReachedCuiHud(folderWithContributor, ['main.c', 'ui.c']) === true,
        'P4C-7: real folder module ui/ui.titan + contributor ui/tools.titan enables HUD');
      const browserFolderMain = {
        'main.titan': 'local cui = import "cui"\nlocal ui = import "ui"\nfunction main(_a: {string}): integer return ui.val() end\n',
        'ui/ui.browser.titan': 'function val(): integer return 1 end\n',
        'ui/tools.titan': 'local web = import "cui.web"\nfunction h(): integer return 2 end\n',
      };
      check(detectReachedCuiHud(browserFolderMain, ['main.c', 'ui.c']) === true,
        'P4C-7: browser-selected folder main ui/ui.browser.titan + contributor enables HUD');
      check(detectReachedCuiHud(folderWithContributor, ['main.c']) === false,
        'P4C-7: unreached folder module does not enable HUD');
    }
    // Pre-lld wrong-digest rejection (`P4D-1`)
    const badSha = '0'.repeat(64);
    let rejectedSdk = false;
    try { verifyEmittedProviders([{ name: 'titan.a', archiveSha256: badSha }], toolchain.sdkArchiveSha256, manifest); }
    catch { rejectedSdk = true; }
    check(rejectedSdk, 'P4D-1: verifyEmittedProviders rejects mismatched titan.a digest before lld');
    if (manifest.providers?.cui) {
      let rejectedCui = false;
      try {
        verifyEmittedProviders([
          { name: 'cui.a', archiveSha256: badSha },
          { name: 'titan.a', archiveSha256: toolchain.sdkArchiveSha256 },
        ], toolchain.sdkArchiveSha256, manifest);
      } catch { rejectedCui = true; }
      check(rejectedCui, 'P4D-1: verifyEmittedProviders rejects mismatched cui.a digest before lld');
    }
    // StorageRelay protocol, P4C-2 in-flight ops bounds & canonical slicing, and P4C-8 genuine delayed-init reply
    const makeRelayHarness = (limits = undefined) => {
      const guestMsgs = [];
      const workerMsgs = [];
      const violations = [];
      let workerTerminated = false;
      let workerCreated = 0;
      const worker = {
        onmessage: null, onerror: null, onmessageerror: null,
        postMessage(msg) { workerMsgs.push(msg); },
        terminate() { workerTerminated = true; },
      };
      const guestPort = {
        onmessage: null, onmessageerror: null,
        postMessage(msg) { guestMsgs.push(msg); },
        close() {},
      };
      const relay = new StorageRelay({
        sqlite: { url: 'blob:host-sqlite', sha256: 'a'.repeat(64) },
        createWorker: () => { workerCreated++; return worker; },
        guestPort,
        onViolation: reason => violations.push(reason),
        ...(limits ? { limits } : {}),
      });
      return { relay, worker, guestPort, guestMsgs, workerMsgs, violations,
        get workerCreated() { return workerCreated; },
        get workerTerminated() { return workerTerminated; } };
    };
    const baseInit = (overrides = {}) => ({
      type: 'init', id: 1, root: 1, base: [], mounts: [], limit: 16 * 1024 * 1024, ...overrides,
    });
    // 1. Non-empty mounts rejected with SecurityError and 0 workers spawned
    {
      const h = makeRelayHarness();
      h.guestPort.onmessage({ data: baseInit({ mounts: [{ path: '/data', backend: 'opfs', directory: 'x' }] }) });
      check(h.relay.phase === 'IDLE' && h.workerCreated === 0 && h.violations.length > 0 &&
        h.guestMsgs.some(m => m.id === 1 && m.error?.name === 'SecurityError'),
      'R1/A3: non-empty mounts rejected with SecurityError and 0 workers spawned');
      h.relay.close();
    }
    // 2. Genuine delayed init reply arriving AFTER DISPOSING never revives READY (`P4C-8`)
    {
      const h = makeRelayHarness();
      h.guestPort.onmessage({ data: baseInit({ sqlite: { url: 'https://evil/x.wasm', sha256: 'f'.repeat(64) } }) });
      check(h.workerCreated === 1 && h.relay.phase === 'STARTING' &&
        h.workerMsgs[0]?.sqlite?.url === 'blob:host-sqlite' && h.workerMsgs[0]?.mounts?.length === 0 &&
        typeof h.workerMsgs[0]?.relayLimits?.maxDirEntries === 'number',
      'R1/A3: init overrides guest sqlite URL/digest, forces empty mounts, and injects host relayLimits');
      // Issue dispose WHILE init(1) is still in flight (no worker reply yet!)
      h.guestPort.onmessage({ data: { type: 'dispose', id: 2 } });
      check(h.relay.phase === 'DISPOSING', 'P4C-8: dispose while init is in flight enters DISPOSING');
      // Now deliver the delayed init(1) reply from the worker
      h.worker.onmessage({ data: { type: 'reply', id: 1, value: undefined } });
      check(h.relay.phase === 'DISPOSING', 'P4C-8: delayed init reply in DISPOSING NEVER returns relay to READY');
      // Second dispose and late init are both rejected while DISPOSING
      h.guestPort.onmessage({ data: { type: 'dispose', id: 3 } });
      h.guestPort.onmessage({ data: baseInit({ id: 4 }) });
      check(h.relay.phase === 'DISPOSING' && h.guestMsgs.some(m => m.id === 3 && m.error) && h.guestMsgs.some(m => m.id === 4 && m.error),
        'R1/A3: second dispose and late init rejected while DISPOSING');
      // Deliver dispose(2) reply -> acked and closed cleanly
      h.worker.onmessage({ data: { type: 'reply', id: 2, value: undefined } });
      check(h.relay.disposeAcknowledged === true && h.relay.phase === 'CLOSED' && h.workerTerminated === true,
        'P4C-8: dispose reply completes DISPOSING -> CLOSED and terminates worker cleanly');
    }
    // 3. P4C-2: Oversized backing ArrayBuffer canonicalization + delayed-ack in-flight ops batch/byte bounds
    {
      const h = makeRelayHarness({ maxInFlightOpsBatches: 2, maxInFlightOpsBytes: 4096 });
      h.guestPort.onmessage({ data: baseInit() });
      h.worker.onmessage({ data: { type: 'reply', id: 1, value: undefined } });
      check(h.relay.phase === 'READY', 'P4C-2: relay transitions to READY on init reply');
      const bigBuf = new ArrayBuffer(256 * 1024);
      const narrowWrite = new Uint8Array(bigBuf, 4096, 32);
      narrowWrite.fill(0x5a);
      h.guestPort.onmessage({ data: { type: 'ops', ops: [[1, 1, 'a.db', 10, 'file', null, 1], [5, 10, 0, narrowWrite]] } });
      const forwardedWrite = h.workerMsgs[1]?.ops?.[1]?.[3];
      check(forwardedWrite instanceof Uint8Array && forwardedWrite.byteLength === 32 && forwardedWrite.buffer.byteLength === 32,
        `P4C-2: OP_WRITE canonicalizes narrow view out of oversized backing ArrayBuffer (${forwardedWrite?.byteLength}/${forwardedWrite?.buffer?.byteLength})`);
      const bigSqlBuf = new ArrayBuffer(128 * 1024);
      const narrowSql = new Uint8Array(bigSqlBuf, 1024, 20);
      h.guestPort.onmessage({ data: { type: 'sql', id: 2, frame: narrowSql } });
      const forwardedSql = h.workerMsgs[2]?.frame;
      check(forwardedSql instanceof Uint8Array && forwardedSql.byteLength === 20 && forwardedSql.buffer.byteLength === 20,
        `P4C-2: sql frame canonicalizes narrow view out of oversized backing ArrayBuffer (${forwardedSql?.byteLength}/${forwardedSql?.buffer?.byteLength})`);
      h.worker.onmessage({ data: { type: 'reply', id: 2, value: { frame: new Uint8Array(16), deltas: [] } } });
      // Fill second in-flight ops slot (endSeq = 3), then release batch 1 (endSeq = 2) via ack
      h.guestPort.onmessage({ data: { type: 'ops', ops: [[7, 10, 2, 2]] } });
      check(h.relay.inFlightOpsBatches === 2, `P4C-2: 2 unacked ops batches tracked (got ${h.relay.inFlightOpsBatches})`);
      h.worker.onmessage({ data: { type: 'ack', seq: 2, unflushed: false } });
      check(h.relay.inFlightOpsBatches === 1, `P4C-2: ack(seq=2) releases batch 1 (remaining=${h.relay.inFlightOpsBatches})`);
      h.guestPort.onmessage({ data: { type: 'ops', ops: [[7, 10, 3, 3]] } });
      check(h.relay.inFlightOpsBatches === 2, 'P4C-2: freed slot accepts next ops batch');
      const countBeforeOverflow = h.workerMsgs.length;
      h.guestPort.onmessage({ data: { type: 'ops', ops: [[7, 10, 4, 4]] } });
      check(h.relay.phase === 'CLOSED' && h.workerMsgs.length === countBeforeOverflow && h.violations.length > 0,
        'P4C-2: exceeding maxInFlightOpsBatches before ack fails fatal without forwarding');
    }
    {
      const h = makeRelayHarness({ maxInFlightOpsBatches: 10, maxInFlightOpsBytes: 1024 });
      h.guestPort.onmessage({ data: baseInit() });
      h.worker.onmessage({ data: { type: 'reply', id: 1, value: undefined } });
      h.guestPort.onmessage({ data: { type: 'ops', ops: [[5, 10, 0, new Uint8Array(600)]] } });
      check(h.relay.phase === 'READY' && h.relay.inFlightOpsBytes >= 600,
        `P4C-2: first unacked ops batch accounted (${h.relay.inFlightOpsBytes} B)`);
      const countBeforeByteOverflow = h.workerMsgs.length;
      h.guestPort.onmessage({ data: { type: 'ops', ops: [[5, 10, 600, new Uint8Array(600)]] } });
      check(h.relay.phase === 'CLOSED' && h.workerMsgs.length === countBeforeByteOverflow && h.violations.length > 0,
        'P4C-2: exceeding maxInFlightOpsBytes before ack fails fatal without forwarding');
    }
    // 4. Duplicate in-flight RPC ID fails fatal
    {
      const h = makeRelayHarness();
      h.guestPort.onmessage({ data: baseInit() });
      h.worker.onmessage({ data: { type: 'reply', id: 1, value: undefined } });
      h.guestPort.onmessage({ data: { type: 'sync', id: 2 } });
      h.guestPort.onmessage({ data: { type: 'sync', id: 2 } });
      check(h.relay.phase === 'CLOSED' && h.guestMsgs.some(m => m.type === 'fatal') && h.violations.length > 0,
        'R1/A3: duplicate in-flight RPC ID fails fatal');
    }
    // 5. Oversize write extent (offset + len > MAX_EPHEMERAL_FILE_BYTES) rejected before forwarding
    {
      const h = makeRelayHarness();
      h.guestPort.onmessage({ data: baseInit() });
      h.worker.onmessage({ data: { type: 'reply', id: 1, value: undefined } });
      const beforeCount = h.workerMsgs.length;
      h.guestPort.onmessage({ data: { type: 'ops', ops: [[1, 1, 'big.db', 20, 'file', null, 1], [5, 20, MAX_EPHEMERAL_FILE_BYTES, new Uint8Array(64)]] } });
      check(h.relay.phase === 'CLOSED' && h.workerMsgs.length === beforeCount && h.violations.length > 0,
        'R1/A3: oversize ephemeral write extent rejected before forwarding');
    }
  }
}
if (!checkedNodeZeroCui) {
  const leaked = nodeAssetLookups.filter(name => isCuiAssetName(name) || isGpuAssetName(name));
  check(leaked.length === 0,
    `Node N0 (base): ${nonCuiSelected.length} non-CUI examples triggered 0 CUI/GPU asset lookups (${leaked.join(', ')})`);
}
if (!checkedNodeZeroGpu) {
  const leaked = nodeAssetLookups.filter(isGpuAssetName);
  check(leaked.length === 0,
    `Node N0 (cui-only): ${nonCuiSelected.length + cuiOnlySelected.length} non-GPU examples triggered 0 GPU asset lookups (${leaked.join(', ')})`);
}
for (const c of profileCompilers.values()) c.dispose();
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
import { AssetManager } from ${JSON.stringify(path.join(engineModule, 'assets.ts'))};
import { compilerSources, createEngine, decodeShare, encodeShare, exportBundle } from ${JSON.stringify(path.join(engineModule, 'index.ts'))};
import { loadAuthenticatedStorageAssets, StorageRelay } from ${JSON.stringify(path.join(engineModule, 'storage-relay.ts'))};
import { createEditor } from ${JSON.stringify(path.join(ROOT, 'src/playground/ui/editor.ts'))};
import { faultLocation, Terminal } from ${JSON.stringify(path.join(ROOT, 'src/playground/ui/output.ts'))};

const state = { engine: null, progress: [], revision: 0, builds: new Map(), handle: null, run: null, warming: 'idle',
  createdBlobs: [], revokedBlobs: new Set(), editor: null, terminal: null, cursor: null, traceProject: null };
const workerTel = {
  storageSpawns: 0, activeWorkers: 0, terminatedWorkers: 0,
  sqlReqs: 0, sqlReplies: 0, sqlErrors: 0, committedInserts: [], disposeAcks: 0, heldRpc: null,
};
let holdNextStorageRpcType = null;
let releaseHeldStorageRpcFn = null;
const utf8Dec = new TextDecoder();
function parseSqlReqFrame(frame) {
  if (!(frame instanceof Uint8Array) || frame.byteLength < 16) return null;
  const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const op = frame[0];
  const count = dv.getUint32(4, true);
  const handle = dv.getBigUint64(8, true).toString();
  let sqlText = '';
  const textArgs = [];
  if (op === 2 && frame.byteLength >= 20) {
    const len = dv.getUint32(16, true);
    if (20 + len <= frame.byteLength) sqlText = utf8Dec.decode(frame.subarray(20, 20 + len));
  } else if (op === 3) {
    let pos = 16;
    for (let i = 0; i < count && pos < frame.byteLength; i++) {
      const tag = frame[pos++];
      if (tag === 1 || tag === 2) pos += 8;
      else if (tag === 3 || tag === 4) {
        if (pos + 4 > frame.byteLength) break;
        const len = dv.getUint32(pos, true);
        pos += 4;
        if (pos + len > frame.byteLength) break;
        if (tag === 3) textArgs.push(utf8Dec.decode(frame.subarray(pos, pos + len)));
        pos += len;
      } else if (tag !== 5) break;
    }
  }
  return { op, handle, sqlText, textArgs };
}
const OrigWorker = window.Worker;
window.Worker = class extends OrigWorker {
  constructor(url, opts) {
    super(url, opts);
    if (opts?.name === 'titan-preview-storage' || opts?.name === 'titan-storage-relay') {
      workerTel.storageSpawns++;
      workerTel.activeWorkers++;
      let terminated = false;
      let heldQueue = null;
      const pending = new Map();
      const insertStmts = new Set();
      const origPost = this.postMessage.bind(this);
      const origTerm = this.terminate.bind(this);
      const dispatchMsg = (msg, rest) => {
        if (terminated) return;
        if (msg && typeof msg === 'object' && typeof msg.id === 'number') {
          if (msg.type === 'sql') {
            workerTel.sqlReqs++;
            pending.set(msg.id, { kind: 'sql', req: parseSqlReqFrame(msg.frame) });
          } else if (msg.type === 'dispose') {
            pending.set(msg.id, { kind: 'dispose' });
          }
        }
        return origPost(msg, ...rest);
      };
      this.postMessage = (msg, ...rest) => {
        if (terminated) return;
        if (heldQueue !== null) {
          heldQueue.push([msg, rest]);
          return;
        }
        if (holdNextStorageRpcType && msg && typeof msg === 'object' && msg.type === holdNextStorageRpcType) {
          holdNextStorageRpcType = null;
          workerTel.heldRpc = { type: msg.type, id: msg.id ?? null };
          heldQueue = [[msg, rest]];
          releaseHeldStorageRpcFn = () => {
            const items = heldQueue;
            heldQueue = null;
            releaseHeldStorageRpcFn = null;
            workerTel.heldRpc = null;
            if (!terminated && items) {
              for (const [m, r] of items) dispatchMsg(m, r);
            }
          };
          return;
        }
        return dispatchMsg(msg, rest);
      };
      this.terminate = () => {
        if (!terminated) {
          terminated = true;
          heldQueue = null;
          workerTel.activeWorkers = Math.max(0, workerTel.activeWorkers - 1);
          workerTel.terminatedWorkers++;
        }
        return origTerm();
      };
      this.addEventListener('message', ev => {
        const d = ev.data;
        if (d && d.type === 'reply' && typeof d.id === 'number') {
          const info = pending.get(d.id);
          pending.delete(d.id);
          if (!info) return;
          if (info.kind === 'sql') {
            const rf = !d.error && d.value && d.value.frame instanceof Uint8Array ? d.value.frame : null;
            if (!rf || rf.byteLength < 16 || rf[1] !== 0) {
              workerTel.sqlErrors++;
              return;
            }
            workerTel.sqlReplies++;
            const rdv = new DataView(rf.buffer, rf.byteOffset, rf.byteLength);
            const echoedOp = rf[0];
            const writing = rf[2];
            const rHandle = rdv.getBigUint64(8, true).toString();
            if (info.req?.op === 2 && echoedOp === 2 && /\\bINSERT\\s+INTO\\s+items\\b/i.test(info.req.sqlText)) {
              insertStmts.add(rHandle);
            } else if (info.req?.op === 3 && echoedOp === 3 && insertStmts.has(info.req.handle) && rf.byteLength === 24) {
              const changes = Number(rdv.getBigInt64(16, true));
              if (changes >= 1 && writing === 0) {
                workerTel.committedInserts.push({ changes, textArgs: info.req.textArgs });
              }
            } else if (info.req?.op === 7 && info.req.handle) {
              insertStmts.delete(info.req.handle);
            }
          } else if (info.kind === 'dispose' && !d.error) {
            workerTel.disposeAcks++;
          }
        }
      });
    }
  }
};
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
  assetEvents() {
    return state.progress.filter(event => event.event === 'asset').map(event => ({ path: event.path, cached: event.cached, loaded: event.loaded, total: event.total }));
  },
  clearAssetEvents() {
    state.progress = state.progress.filter(event => event.event !== 'asset');
  },
  workerTelemetry() {
    return { ...workerTel, committedInserts: workerTel.committedInserts.map(r => ({ changes: r.changes, textArgs: [...r.textArgs] })) };
  },
  resetWorkerTelemetry() {
    workerTel.storageSpawns = 0; workerTel.sqlReqs = 0; workerTel.sqlReplies = 0;
    workerTel.sqlErrors = 0; workerTel.committedInserts = []; workerTel.disposeAcks = 0;
    workerTel.heldRpc = null; holdNextStorageRpcType = null; releaseHeldStorageRpcFn = null;
  },
  holdNextStorageRpc(cmdType) {
    workerTel.heldRpc = null;
    holdNextStorageRpcType = cmdType;
    releaseHeldStorageRpcFn = null;
  },
  releaseHeldStorageRpc() {
    if (releaseHeldStorageRpcFn) releaseHeldStorageRpcFn();
  },
  async testRelayWorkerQuotas() {
    const manifestRes = await fetch('/play/playground-assets.json');
    const manifest = await manifestRes.json();
    const mgr = new AssetManager(manifest, import.meta.env.PUBLIC_PLAYGROUND_CDN_BASE, () => {});
    const auth = await loadAuthenticatedStorageAssets(mgr);
    const workerUrl = URL.createObjectURL(new Blob([auth.workerBytes], { type: 'text/javascript' }));
    const sqliteUrl = URL.createObjectURL(new Blob([auth.sqliteBytes], { type: 'application/wasm' }));
    const ch = new MessageChannel();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      URL.revokeObjectURL(workerUrl);
      URL.revokeObjectURL(sqliteUrl);
    };
    const relay = new StorageRelay({
      sqlite: { url: sqliteUrl, sha256: auth.sqliteSha256 },
      createWorker: () => new window.Worker(workerUrl, { type: 'module', name: 'titan-storage-relay' }),
      guestPort: ch.port1,
      onCleanup: cleanup,
      limits: { maxFileBytes: 48 * 1024, maxTotalBytes: 64 * 1024, maxNodes: 16, maxDirEntries: 10 },
    });
    const guest = ch.port2;
    const pending = new Map();
    let nextId = 1;
    let fatalMsg = null;
    guest.onmessage = ev => {
      const d = ev.data;
      if (d?.type === 'fatal') fatalMsg = d.message ?? 'fatal';
      if (d?.type === 'reply' && pending.has(d.id)) {
        const fn = pending.get(d.id);
        pending.delete(d.id);
        fn(d);
      }
    };
    const rpc = msg => new Promise(resolve => {
      const id = nextId++;
      pending.set(id, resolve);
      guest.postMessage({ ...msg, id });
    });
    const enc = new TextEncoder();
    const makeStrFrame = (op, handle, str) => {
      const sb = enc.encode(str);
      const f = new Uint8Array(20 + sb.length);
      const dv = new DataView(f.buffer);
      f[0] = op; f[1] = 1; dv.setBigUint64(8, handle, true); dv.setUint32(16, sb.length, true);
      f.set(sb, 20);
      return f;
    };
    const makeSimpleFrame = (op, handle) => {
      const f = new Uint8Array(16);
      const dv = new DataView(f.buffer);
      f[0] = op; f[1] = 1; dv.setBigUint64(8, handle, true);
      return f;
    };
    const execSql = async (connId, sql) => {
      const pr = await rpc({ type: 'sql', frame: makeStrFrame(2, connId, sql), cwd: '/', cap: 512 * 1024 * 1024 });
      if (pr.error || pr.value.frame[1] !== 0) return { stage: 'prepare', error: pr.error ?? null, frame: pr.value?.frame };
      const stmtId = new DataView(pr.value.frame.buffer, pr.value.frame.byteOffset, 16).getBigUint64(8, true);
      const ex = await rpc({ type: 'sql', frame: makeSimpleFrame(3, stmtId), cwd: '/', cap: 512 * 1024 * 1024 });
      await rpc({ type: 'sql', frame: makeSimpleFrame(7, stmtId), cwd: '/', cap: 512 * 1024 * 1024 });
      return { stage: 'execute', error: ex.error ?? null, frame: ex.value?.frame };
    };
    try {
      const initR = await rpc({ type: 'init', root: 1, base: [], mounts: [], limit: 512 * 1024 * 1024 });
      const openR = await rpc({ type: 'sql', frame: makeStrFrame(1, 0n, '/q.db'), cwd: '/', cap: 512 * 1024 * 1024 });
      const connId = new DataView(openR.value.frame.buffer, openR.value.frame.byteOffset, 16).getBigUint64(8, true);
      const createR = await execSql(connId, 'CREATE TABLE t(x BLOB)');
      const smallR = await execSql(connId, 'INSERT INTO t VALUES (zeroblob(1024))');
      const bigR = await execSql(connId, 'INSERT INTO t VALUES (zeroblob(80000))');
      const bigStatus = bigR.frame ? bigR.frame[1] : -1;
      const bigCode = bigR.frame && bigR.frame.byteLength >= 20 ? new DataView(bigR.frame.buffer, bigR.frame.byteOffset, 24).getInt32(16, true) : -1;
      // Verify database remains coherent after SQLITE_FULL rollback: count(*) must be 1
      const qPrep = await rpc({ type: 'sql', frame: makeStrFrame(2, connId, 'SELECT count(*) FROM t'), cwd: '/', cap: 512 * 1024 * 1024 });
      const qStmt = new DataView(qPrep.value.frame.buffer, qPrep.value.frame.byteOffset, 16).getBigUint64(8, true);
      const qRes = await rpc({ type: 'sql', frame: makeSimpleFrame(4, qStmt), cwd: '/', cap: 512 * 1024 * 1024 });
      await rpc({ type: 'sql', frame: makeSimpleFrame(7, qStmt), cwd: '/', cap: 512 * 1024 * 1024 });
      const qf = qRes.value.frame;
      const qStatus = qf[1];
      let countVal = -1;
      if (qStatus === 0) {
        const qdv = new DataView(qf.buffer, qf.byteOffset, qf.byteLength);
        let pos = 16;
        const ncols = qdv.getUint32(pos, true); pos += 4;
        for (let c = 0; c < ncols; c++) {
          const nl = qdv.getUint32(pos, true); pos += 4 + nl;
          const dl = qdv.getUint32(pos, true); pos += 4 + (dl === 0xffffffff ? 0 : dl);
        }
        const hasRow = qf[pos++];
        if (hasRow === 1 && qf[pos++] === 1) countVal = Number(qdv.getBigInt64(pos, true));
      }
      await rpc({ type: 'sql', frame: makeSimpleFrame(8, connId), cwd: '/', cap: 512 * 1024 * 1024 });
      // Now exercise OP_LINK exceeding maxDirEntries=10 -> sync reports ENOSPC failure
      const linkOps = [[1, 1, 'base.bin', 50, 'file', null, 1]];
      for (let i = 0; i < 15; i++) linkOps.push([2, 1, 'lnk_' + i, 50]);
      guest.postMessage({ type: 'ops', ops: linkOps });
      const syncAfterLinks = await rpc({ type: 'sync' });
      const dispR = await rpc({ type: 'dispose' });
      return {
        initOk: !initR.error,
        createOk: createR.frame?.[1] === 0,
        smallOk: smallR.frame?.[1] === 0,
        bigStatus, bigCode,
        coherentStatus: qStatus, coherentCount: countVal,
        dirLimitError: syncAfterLinks.error?.message ?? null,
        disposeOk: !dispR.error,
        fatalMsg,
      };
    } finally {
      relay.close();
      guest.close();
    }
  },
  async startInFlightAssetJoin(assetPath) {
    const manifestRes = await fetch('/play/playground-assets.json');
    const manifest = await manifestRes.json();
    const events = [];
    const mgr = new AssetManager(manifest, import.meta.env.PUBLIC_PLAYGROUND_CDN_BASE, ev => {
      if (ev.event === 'asset' && ev.path === assetPath) {
        events.push({ cached: ev.cached, loaded: ev.loaded, total: ev.total });
      }
    });
    const p1 = mgr.bytes(assetPath);
    const p2 = mgr.bytes(assetPath);
    window.__p4c9 = { mgr, events, p1, p2, assetPath };
    return { eventsWhileHeld: events.slice() };
  },
  peekInFlightAssetJoin() {
    return window.__p4c9 ? window.__p4c9.events.slice() : [];
  },
  async finishInFlightAssetJoin() {
    const ctx = window.__p4c9;
    const [b1, b2] = await Promise.all([ctx.p1, ctx.p2]);
    const eventsAfterLoad = ctx.events.slice();
    const beforeHit = ctx.events.length;
    const b3 = await ctx.mgr.bytes(ctx.assetPath);
    const hitEvents = ctx.events.slice(beforeHit);
    window.__p4c9 = null;
    return {
      sameLength: b1.length === b2.length && b2.length === b3.length && b1.length > 0,
      eventsAfterLoad,
      hitEvents,
    };
  },
  async clearCache() {
    await state.engine.request('clearCache', null, 0);
    state.builds.clear();
  },
  async cachedBuild(key, project) {
    const revision = ++state.revision;
    await state.engine.request('sync', { revision, files: titan(project.files) }, revision);
    const build = await state.engine.request('cachedBuild', null, revision);
    if (build) state.builds.set(key, build);
    return build ? {
      hit: true, ms: build.ms, providers: build.providers ?? [], cuiHud: Boolean(build.cuiHud),
      capabilities: build.image.capabilities,
    } : { hit: false };
  },
  async intelligence(files) {
    const revision = ++state.revision;
    await state.engine.request('sync', { revision, files: titan(files) }, revision);
    const diagnostics = await state.engine.request('check', null, revision);
    const emit = await state.engine.request('emit_c', null, revision);
    return { diagnostics: diagnostics.length, units: emit.units.length, providers: emit.providers ?? [] };
  },
  async checkHoverComplete(files, hoverAt, completeAt) {
    const revision = ++state.revision;
    await state.engine.request('sync', { revision, files: titan(files) }, revision);
    const diagnostics = await state.engine.request('check', null, revision);
    const hover = hoverAt ? await state.engine.request('hover', hoverAt, revision) : null;
    const complete = completeAt ? await state.engine.request('complete', completeAt, revision) : null;
    return { diagnostics, hover, completeLabels: (complete?.items ?? []).map(item => item.label) };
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
      if (mutateKind === 'tamper-worker' && rec?.build?.image?.companions?.['app.worker.mjs']) {
        rec.build.image.companions['app.worker.mjs'] = new TextEncoder().encode(
          'globalThis.__TAMPERED_COMPANION_RAN = true; throw new Error("TAMPERED_COMPANION_EXECUTED");',
        );
        await new Promise((resolve, reject) => {
          const req = store.put(rec);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
        });
        mutated++;
      } else if (rec?.build?.generatedBindings && (mutateKind === 'strip' || mutateKind === 'bad-import')) {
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
      providers: build.providers ?? [], cuiHud: Boolean(build.cuiHud), gpuWebgl: Boolean(build.gpuWebgl),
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
    const canonical = { v: 1, files: project.files, previewMode: project.previewMode };
    const fragment = await encodeShare(project);
    const decoded = await decodeShare(fragment);
    return {
      length: fragment.length,
      same: JSON.stringify(decoded) === JSON.stringify(canonical) && decoded.bundleStorage === undefined,
    };
  },
  async zip(key, project) {
    const built = state.builds.get(key);
    const blob = await exportBundle(project, built.image, built.generatedBindings ?? null, {
      providers: built.providers,
      cuiHud: built.cuiHud,
      gpuWebgl: built.gpuWebgl,
    });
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
async function stopAndAssertClosed(targetPage, label, graceLimit = 1000) {
  await targetPage.evaluate(() => window.harness.stop());
  const acked = await targetPage.waitForFunction(() => window.harness.state().closedAck === true, null, { timeout: graceLimit + 500, polling: 10 })
    .then(() => true, () => false);
  const st = await targetPage.evaluate(() => window.harness.state());
  check(acked && st.closedAckMs !== null && st.closedAckMs < graceLimit,
    `${label}: Stop receives preview 'closed' ACK before ${graceLimit} ms grace timeout (ack=${acked}, ms=${st.closedAckMs?.toFixed(1)})`);
  check(await targetPage.locator('#preview iframe').count() === 0, `${label}: Stop removes preview iframe`);
  return st;
}
function within(promise, ms, what) {
  const { promise: timeout, reject } = Promise.withResolvers();
  const timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
const projectOf = example => ({
  v: 1,
  files: { ...example.files },
  previewMode: example.previewMode,
  ...(example.bundleStorage ? { bundleStorage: { ...example.bundleStorage, args: [...example.bundleStorage.args] } } : {}),
});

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
    const isCuiZip = Object.keys(zip).some(entry => entry.startsWith('cui/') && entry.endsWith('.bindings.mjs'));
    if (isCuiZip && manifest.providers?.cui) {
      const noticesText = zip['NOTICES.txt'] ? text.decode(zip['NOTICES.txt']) : '';
      const baseNotices = text.decode(assetBytes('licenses/image-NOTICES.txt'));
      const cuiNotices = text.decode(assetBytes(manifest.providers.cui.noticesPath));
      check(noticesText.includes(baseNotices.trim()) && noticesText.includes(cuiNotices.trim()),
        `${name}: CUI bundle NOTICES.txt includes both image-NOTICES.txt and cui-NOTICES.txt`);
    } else {
      check(zip['NOTICES.txt'] && Buffer.from(zip['NOTICES.txt']).equals(Buffer.from(assetBytes('licenses/image-NOTICES.txt'))),
        `${name}: the bundle's NOTICES.txt is the release's verified image notices`);
    }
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
const browserNonCuiSelected = orderedSelected.filter(example => NON_CUI_SLUG_SET.has(example.slug));
let checkedBrowserZeroCui = false;
let checkedBrowserZeroGpu = false;
const isCuiAssetUrl = url => /providers\/cui\/|cui-NOTICES\.txt/.test(url);
const isGpuAssetUrl = url => /providers\/gpu\/|gpu-NOTICES\.txt/.test(url);

async function assertBrowserZeroProviders(label, checkCui, checkGpu) {
  const netLeaks = assetRequests.filter(url => (checkCui && isCuiAssetUrl(url)) || (checkGpu && isGpuAssetUrl(url)));
  const logicalLeaks = (await page.evaluate(() => window.harness.assetEvents()))
    .filter(ev =>
      (checkCui && (ev.path.startsWith('providers/cui/') || ev.path === 'licenses/cui-NOTICES.txt')) ||
      (checkGpu && (ev.path.startsWith('providers/gpu/') || ev.path === 'licenses/gpu-NOTICES.txt')));
  check(netLeaks.length === 0 && logicalLeaks.length === 0,
    `Gate N0 (${label}): 0 network (${netLeaks.length}) and 0 logical (${logicalLeaks.length}) forbidden provider fetches`);
}

if (!options.only && browserNonCuiSelected.length > 0) {
  // Stage A: check all 13 non-CUI examples with same-tab switches BEFORE any CUI/GPU example runs.
  for (const example of browserNonCuiSelected) {
    const intel = await page.evaluate(files => window.harness.intelligence(files), example.files);
    check(intel.diagnostics === 0 && intel.units > 0, `Gate N0 Stage A: ${example.slug} checks cleanly (${intel.diagnostics} diags)`);
  }
  await assertBrowserZeroProviders(`Stage A ${browserNonCuiSelected.length} non-CUI checks`, true, true);
}

for (const example of orderedSelected) {
  if (!checkedBrowserZeroCui && !NON_CUI_SLUG_SET.has(example.slug)) {
    checkedBrowserZeroCui = true;
    await assertBrowserZeroProviders(`Stage B ${browserNonCuiSelected.length} non-CUI builds/runs/ZIPs`, true, true);
    // Warm reload of a non-CUI example in the same browser context must still fetch 0 CUI/GPU bytes.
    if (browserNonCuiSelected.length > 0) {
      const warmTarget = browserNonCuiSelected[browserNonCuiSelected.length - 1];
      const warmCheckPage = await openHarness(context);
      await warmCheckPage.evaluate(() => window.harness.createEngine());
      const hit = await warmCheckPage.evaluate(([k, p]) => window.harness.cachedBuild(k, p),
        ['n0-warm', projectOf(warmTarget)]);
      const warmLogicalLeaks = (await warmCheckPage.evaluate(() => window.harness.assetEvents()))
        .filter(ev => ev.path.startsWith('providers/cui/') || ev.path === 'licenses/cui-NOTICES.txt' ||
          ev.path.startsWith('providers/gpu/') || ev.path === 'licenses/gpu-NOTICES.txt');
      check(hit.hit && hit.ms.compile === 0 && hit.ms.link === 0 && warmLogicalLeaks.length === 0,
        `Gate N0 warm reload: ${warmTarget.slug} hits IDB with 0 CUI/GPU lookups`);
      await warmCheckPage.evaluate(() => window.harness.dispose());
      await warmCheckPage.close();
      await assertBrowserZeroProviders('post warm non-CUI reload', true, true);
    }
  }
  if (!checkedBrowserZeroGpu && CUI_GPU_SLUG_SET.has(example.slug)) {
    checkedBrowserZeroGpu = true;
    await assertBrowserZeroProviders('post CUI-only builds/runs/ZIPs (0 GPU fetches)', false, true);
  }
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
  let todoEmptyPng = null;
  let todoSqlRepliesBefore = 0;
  if (slug === 'todo-cui') {
    await page.evaluate(() => window.harness.resetWorkerTelemetry());
  }
  await page.evaluate(([key, value]) => window.harness.run(key, value), [slug, project]);
  if (isPreview(example)) {
    const run = await waitForRun(page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
    check(run.errors.length === 0, `${slug}: preview starts without errors (${run.errors.join('; ')})`);
    if (slug === 'hello-cui') {
      check(run.bindings?.includes('cui (WebGL2 bindings)'),
        `P4C-10: hello-cui WebGL2-capable preview reports truthful bindings label (${JSON.stringify(run.bindings)})`);
    }
    if (slug === 'todo-cui') {
      const f = await previewFrame(page);
      todoEmptyPng = await waitForCanvasDrawn(f, 25_000);
      todoSqlRepliesBefore = (await page.evaluate(() => window.harness.workerTelemetry())).committedInserts.length;
    }
    try {
      await PREVIEW[slug](await previewFrame(page), slug, check);
    } catch (error) {
      check(false, `${slug}: interaction failed: ${error.message}`);
    }
    if (slug === 'todo-cui') {
      // Addendum A5 Oracle A + P4C-8: correlate actual SQLite INSERT EXECUTE reply frame
      // (status=0, writing=0, changes=1) for bound title 'Verify playground task' before stopping.
      const sqlAcked = await page.waitForFunction(
        before => {
          const t = window.harness.workerTelemetry();
          return t.committedInserts.length > before &&
            t.committedInserts.some(r => r.changes === 1 && r.textArgs.includes('Verify playground task'));
        },
        todoSqlRepliesBefore, { timeout: 8_000, polling: 50 },
      ).then(() => true, () => false);
      const telNow = await page.evaluate(() => window.harness.workerTelemetry());
      check(sqlAcked && telNow.sqlErrors === 0,
        `todo-cui Oracle A: SQLite INSERT frame committed 'Verify playground task' with status=0, writing=0, changes=1 (acked=${sqlAcked}, sqlErrors=${telNow.sqlErrors}, inserts=${JSON.stringify(telNow.committedInserts)})`);
    }
    const after = await page.evaluate(() => window.harness.state());
    check(after.errors.length === 0, `${slug}: no errors while interacting (${after.errors.join('; ')})`);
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
    const graceLimit = example.providers?.includes('cui') ? 1000 : 400;
    const acked = await page.waitForFunction(() => window.harness.state().closedAck === true, null, { timeout: graceLimit + 500, polling: 10 })
      .then(() => true, () => false);
    const stoppedState = await page.evaluate(() => window.harness.state());
    check(acked && stoppedState.closedAckMs !== null && stoppedState.closedAckMs < graceLimit,
      `${slug}: Stop receives preview 'closed' ACK before ${graceLimit} ms grace timeout (ack=${acked}, ms=${stoppedState.closedAckMs?.toFixed(1)})`);
    check(await page.locator('#preview iframe').count() === 0, `${slug}: Stop removes the preview frame`);
    // Addendum A5 Oracle A: restarting todo-cui in /play/ shows clean ephemeral state & 0 OPFS entries on /play/ origin.
    if (slug === 'todo-cui' && todoEmptyPng) {
      const telAfterStop = await page.evaluate(() => window.harness.workerTelemetry());
      check(telAfterStop.disposeAcks >= 1, `todo-cui Oracle A: graceful storage dispose ACK received (${telAfterStop.disposeAcks})`);
      const opfsCount = await page.evaluate(async () => {
        if (!navigator.storage?.getDirectory) return 0;
        const root = await navigator.storage.getDirectory();
        let n = 0;
        for await (const _ of root.keys()) n++;
        return n;
      });
      check(opfsCount === 0, `todo-cui Oracle A: /play/ origin has 0 OPFS entries (${opfsCount})`);
      await page.evaluate(([key, value]) => window.harness.run(key, value), [slug, project]);
      const run2 = await waitForRun(page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
      check(run2.errors.length === 0, `todo-cui Oracle A: restart succeeds (${run2.errors.join('; ')})`);
      const f2 = await previewFrame(page);
      const restartedPng = await waitForCanvasDrawn(f2, 25_000);
      const rowBand = { x0: 0, y0: 150, x1: todoEmptyPng.width, y1: Math.min(todoEmptyPng.height, 480) };
      const leakedPx = restartedPng ? pngDiff(todoEmptyPng, restartedPng, rowBand) : -1;
      check(restartedPng !== null && leakedPx < 40,
        `todo-cui Oracle A: ephemeral restart clears added task (${leakedPx} px diff vs initial empty state)`);
      await stopAndAssertClosed(page, 'todo-cui Oracle A restart', 1000);
    }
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
  if (example.providers?.includes('cui')) {
    check(['cui/cui.bindings.mjs', 'cui/cui-panel.bindings.mjs', 'cui/cui-webgl.bindings.mjs'].every(entry => entry in zip),
      `${slug}: CUI bundle includes cui{,-panel,-webgl}.bindings.mjs`);
    check(!('cui/cui-hud.bindings.mjs' in zip), `${slug}: non-HUD CUI bundle omits cui-hud.bindings.mjs`);
  }
  if (example.providers?.includes('gpu')) {
    check('gpu/gpu-webgl.bindings.mjs' in zip, `${slug}: GPU bundle includes gpu/gpu-webgl.bindings.mjs`);
    check(!('gpu/gpu-capture.bindings.mjs' in zip), `${slug}: GPU bundle NEVER ships gpu-capture.bindings.mjs`);
  } else {
    check(!('gpu/gpu-webgl.bindings.mjs' in zip), `${slug}: non-GPU bundle omits gpu/gpu-webgl.bindings.mjs`);
  }
  if (slug === 'todo-cui') {
    check('app.worker.mjs' in zip && 'app.sqlite3.wasm' in zip && '_headers' in zip,
      'todo-cui bundle includes SQLite companions and OPFS _headers');
    // Addendum A5 Oracle B: standalone ZIP OPFS persistence on Origin A + origin isolation on Origin B.
    const zipDir = path.join(scratch, 'zip', slug);
    const opfsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    };
    const serverA = await listen(staticServer([['/', zipDir, opfsHeaders]]));
    const serverB = await listen(staticServer([['/', zipDir, opfsHeaders]]));
    const workerTrackerScript = `(() => {
      const tel = { sqlReplies: 0, sqlErrors: 0, sqlPending: 0, committedInserts: [], disposeAcks: 0 };
      window.__zipWorkerTel = tel;
      const dec = new TextDecoder();
      function parseReq(frame) {
        if (!(frame instanceof Uint8Array) || frame.byteLength < 16) return null;
        const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
        const op = frame[0], count = dv.getUint32(4, true), handle = dv.getBigUint64(8, true).toString();
        let sqlText = '';
        const textArgs = [];
        if (op === 2 && frame.byteLength >= 20) {
          const len = dv.getUint32(16, true);
          if (20 + len <= frame.byteLength) sqlText = dec.decode(frame.subarray(20, 20 + len));
        } else if (op === 3) {
          let pos = 16;
          for (let i = 0; i < count && pos < frame.byteLength; i++) {
            const tag = frame[pos++];
            if (tag === 1 || tag === 2) pos += 8;
            else if (tag === 3 || tag === 4) {
              if (pos + 4 > frame.byteLength) break;
              const len = dv.getUint32(pos, true); pos += 4;
              if (pos + len > frame.byteLength) break;
              if (tag === 3) textArgs.push(dec.decode(frame.subarray(pos, pos + len)));
              pos += len;
            } else if (tag !== 5) break;
          }
        }
        return { op, handle, sqlText, textArgs };
      }
      const OrigW = window.Worker;
      window.Worker = class extends OrigW {
        constructor(url, opts) {
          super(url, opts);
          const kinds = new Map();
          const insertStmts = new Set();
          const origPost = this.postMessage.bind(this);
          this.postMessage = (msg, ...rest) => {
            if (msg && typeof msg === 'object' && typeof msg.id === 'number') {
              if (msg.type === 'sql') { tel.sqlPending++; kinds.set(msg.id, { kind: 'sql', req: parseReq(msg.frame) }); }
              else if (msg.type === 'dispose') kinds.set(msg.id, { kind: 'dispose' });
            }
            return origPost(msg, ...rest);
          };
          this.addEventListener('message', ev => {
            const d = ev.data;
            if (d && d.type === 'reply' && typeof d.id === 'number') {
              const info = kinds.get(d.id);
              kinds.delete(d.id);
              if (!info) return;
              if (info.kind === 'sql') {
                tel.sqlPending = Math.max(0, tel.sqlPending - 1);
                const rf = !d.error && d.value && d.value.frame instanceof Uint8Array ? d.value.frame : null;
                if (!rf || rf.byteLength < 16 || rf[1] !== 0) { tel.sqlErrors++; return; }
                tel.sqlReplies++;
                const rdv = new DataView(rf.buffer, rf.byteOffset, rf.byteLength);
                const rHandle = rdv.getBigUint64(8, true).toString();
                if (info.req?.op === 2 && rf[0] === 2 && /\\bINSERT\\s+INTO\\s+items\\b/i.test(info.req.sqlText)) {
                  insertStmts.add(rHandle);
                } else if (info.req?.op === 3 && rf[0] === 3 && insertStmts.has(info.req.handle) && rf.byteLength === 24) {
                  const changes = Number(rdv.getBigInt64(16, true));
                  if (changes >= 1 && rf[2] === 0) tel.committedInserts.push({ changes, textArgs: info.req.textArgs });
                } else if (info.req?.op === 7 && info.req.handle) {
                  insertStmts.delete(info.req.handle);
                }
              } else if (info.kind === 'dispose' && !d.error) {
                tel.disposeAcks++;
              }
            }
          });
        }
      };
    })();`;
    try {
      const pageA1 = await context.newPage();
      pageA1.on('pageerror', error => pageErrors.push(`todo-cui Oracle B A1: ${error}`));
      await pageA1.addInitScript(workerTrackerScript);
      await pageA1.goto(`${originOf(serverA)}/`);
      check(await pageA1.evaluate(() => window.crossOriginIsolated === true), 'todo-cui Oracle B: standalone ZIP is cross-origin isolated');
      const emptyA = await waitForCanvasDrawn(pageA1.mainFrame(), 25_000);
      await pageA1.waitForFunction(() => window.__zipWorkerTel.sqlReplies > 0 && window.__zipWorkerTel.sqlPending === 0, null, { timeout: 10_000 });
      const canvasA1 = pageA1.locator('canvas').first();
      await canvasA1.click({ position: { x: 200, y: 90 } });
      await pageA1.waitForTimeout(200);
      await pageA1.keyboard.insertText('Persisted 1');
      await pageA1.keyboard.press('Enter');
      const rowBand = emptyA ? { x0: 0, y0: 150, x1: emptyA.width, y1: Math.min(emptyA.height, 480) } : null;
      const committedA1 = await pageA1.waitForFunction(
        () => window.__zipWorkerTel.sqlPending === 0 &&
          window.__zipWorkerTel.committedInserts.some(r => r.changes === 1 && r.textArgs.includes('Persisted 1')),
        null, { timeout: 10_000 },
      ).then(() => true, () => false);
      const zipTelA1 = await pageA1.evaluate(() => window.__zipWorkerTel);
      const addedDiffA1 = emptyA ? await waitForCanvasDiff(pageA1.mainFrame(), emptyA, 150, 5_000, rowBand) : 0;
      const addedA = emptyA ? decodePng(await canvasA1.screenshot()) : null;
      check(committedA1 && zipTelA1.sqlErrors === 0 && addedDiffA1 > 150,
        `todo-cui Oracle B: Origin A committed "Persisted 1" to SQLite (committed=${committedA1}, sqlErrors=${zipTelA1.sqlErrors}, diff=${addedDiffA1} px)`);
      // Clean close via pagehide so durable OPFS handle flushes and acknowledges dispose.
      await pageA1.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      const disposedA1 = await pageA1.waitForFunction(() => window.__zipWorkerTel.disposeAcks > 0, null, { timeout: 5_000 })
        .then(() => true, () => false);
      check(disposedA1, 'todo-cui Oracle B: Origin A clean pagehide acknowledged storage dispose');
      await pageA1.close();
      await new Promise(r => setTimeout(r, 200));

      // Reopen on SAME Origin A: "Persisted 1" must still be present!
      const pageA2 = await context.newPage();
      pageA2.on('pageerror', error => pageErrors.push(`todo-cui Oracle B A2: ${error}`));
      await pageA2.addInitScript(workerTrackerScript);
      await pageA2.goto(`${originOf(serverA)}/`);
      const reloadedA = await waitForCanvasDrawn(pageA2.mainFrame(), 25_000);
      await pageA2.waitForFunction(() => window.__zipWorkerTel.sqlReplies > 0 && window.__zipWorkerTel.sqlPending === 0, null, { timeout: 10_000 });
      await pageA2.waitForTimeout(400);
      const reloadedShot = decodePng(await pageA2.locator('canvas').first().screenshot());
      const vsEmpty = emptyA && reloadedA ? pngDiff(emptyA, reloadedShot, rowBand) : 0;
      const vsAdded = addedA && reloadedA ? pngDiff(addedA, reloadedShot, rowBand) : 99999;
      check(vsEmpty > 150 && vsAdded < 120,
        `todo-cui Oracle B: Origin A reload persisted "Persisted 1" (vsEmpty=${vsEmpty} px, vsAdded=${vsAdded} px)`);
      await pageA2.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      const disposedA2 = await pageA2.waitForFunction(() => window.__zipWorkerTel.disposeAcks > 0, null, { timeout: 5_000 })
        .then(() => true, () => false);
      check(disposedA2, 'todo-cui Oracle B: Origin A reload clean pagehide acknowledged storage dispose');
      await pageA2.close();

      // Open on DIFFERENT Origin B: "Persisted 1" must be absent (origin isolation)!
      const pageB = await context.newPage();
      pageB.on('pageerror', error => pageErrors.push(`todo-cui Oracle B B: ${error}`));
      await pageB.addInitScript(workerTrackerScript);
      await pageB.goto(`${originOf(serverB)}/`);
      await waitForCanvasDrawn(pageB.mainFrame(), 25_000);
      await pageB.waitForFunction(() => window.__zipWorkerTel.sqlReplies > 0 && window.__zipWorkerTel.sqlPending === 0, null, { timeout: 10_000 });
      await pageB.waitForTimeout(400);
      const shotB = decodePng(await pageB.locator('canvas').first().screenshot());
      const diffB = emptyA ? pngDiff(emptyA, shotB, rowBand) : 99999;
      check(diffB < 40, `todo-cui Oracle B: second Origin B is isolated and empty (diff=${diffB} px)`);
      await pageB.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      await pageB.close();
    } finally {
      serverA.close();
      serverB.close();
    }
  } else if (slug === 'vfs-sqlite') {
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

// Gate N0 post-CUI return-to-base in the same tab (`P4C-8`): after CUI examples ran,
// switching back to a non-CUI project must compile, link, and run with 0 CUI network or logical lookups.
if (!options.only && browserNonCuiSelected.length > 0) {
  const returnBaseEx = browserNonCuiSelected[0];
  const returnBaseProj = projectOf(returnBaseEx);
  returnBaseProj.files['main.titan'] = '-- post-CUI return-to-base check\n' + returnBaseProj.files['main.titan'];
  const netStart = assetRequests.length;
  await page.evaluate(() => window.harness.clearAssetEvents());
  const retIntel = await page.evaluate(files => window.harness.intelligence(files), returnBaseProj.files);
  const retBuilt = await page.evaluate(([k, p]) => window.harness.build(k, p), ['n0-return-base', returnBaseProj]);
  await page.evaluate(([k, p]) => window.harness.run(k, p), ['n0-return-base', returnBaseProj]);
  const retRun = await waitForRun(page, () => window.harness.state().stopped);
  const retNetLeaks = assetRequests.slice(netStart).filter(url => isCuiAssetUrl(url) || isGpuAssetUrl(url));
  const retLogicalLeaks = (await page.evaluate(() => window.harness.assetEvents()))
    .filter(ev => ev.path.startsWith('providers/cui/') || ev.path === 'licenses/cui-NOTICES.txt' ||
      ev.path.startsWith('providers/gpu/') || ev.path === 'licenses/gpu-NOTICES.txt');
  check(retIntel.diagnostics === 0 && retBuilt.providers.length === 0 && retRun.errors.length === 0 &&
    retNetLeaks.length === 0 && retLogicalLeaks.length === 0,
  `Gate N0 (post-CUI/GPU return-to-base ${returnBaseEx.slug}): 0 extra providers, 0 network (${retNetLeaks.length}), 0 logical (${retLogicalLeaks.length}) CUI/GPU fetches`);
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
    // Gate R1: opaque preview SQLite now runs over the parent-origin host-owned ephemeral storage relay (`P4D-3`/`P4D-4`).
    const opaqueSql = { ...SQLITE_FIXTURE, previewMode: 'dom' };
    for (const n of [1, 2]) {
      await page.evaluate(([k, p]) => window.harness.run(k, p), ['cap-sqlite', opaqueSql]);
      const relRun = await waitForRun(page, () => window.harness.state().result !== null || window.harness.state().errors.length > 0);
      check(relRun.errors.length === 0 && relRun.result?.kind === 'returned' && /sqlite=titan:42/.test(relRun.stdout),
        `Gate R1: opaque preview SQLite relay run ${n} succeeds without cross-run leak (${relRun.errors.join('; ') || relRun.stdout.trim()})`);
      await stopAndAssertClosed(page, `Gate R1 opaque SQLite run ${n}`, 1000);
    }
    check(await page.locator('#preview iframe').count() === 0, 'Gate R1: opaque SQLite relay removes its frame after Stop');
    check((await waitForWorkers(n => n === baseWorkers)) === baseWorkers, 'Gate R1: opaque SQLite relay leaves 0 leaked parent workers');

    // Gate R1: tampered Build.image.companions['app.worker.mjs'] in IDB is NEVER executed on parent origin.
    {
      const tampered = await page.evaluate(() => window.harness.corruptStoredBuild('tamper-worker'));
      check(tampered > 0, `Gate R1: tampered ${tampered} stored SQLite build companion(s) in IDB`);
      await page.evaluate(() => window.harness.dispose());
      await page.evaluate(() => window.harness.createEngine());
      await page.evaluate(() => window.harness.startWarm());
      await page.evaluate(() => window.harness.warmDone());
      const hit = await page.evaluate(([k, p]) => window.harness.cachedBuild(k, p), ['cap-sqlite-tampered', SQLITE_FIXTURE]);
      check(hit.hit, 'Gate R1: reloaded engine hits tampered IDB build');
      await page.evaluate(([k, p]) => window.harness.run(k, p), ['cap-sqlite-tampered', opaqueSql]);
      const runT = await waitForRun(page, () => window.harness.state().result !== null || window.harness.state().errors.length > 0);
      const ranTampered = await page.evaluate(() => globalThis.__TAMPERED_COMPANION_RAN === true);
      check(!ranTampered && runT.errors.length === 0 && /sqlite=titan:42/.test(runT.stdout),
        `Gate R1: parent storage relay runs host-authenticated SDK worker and never executes IDB companion JS (ranTampered=${ranTampered}, out=${runT.stdout.trim()})`);
      await stopAndAssertClosed(page, 'Gate R1 tampered IDB companion run', 1000);
    }

    // Exported Download ZIP with companions (ephemeral, no bundleStorage profile -> omits _headers)
    const zipped = await page.evaluate(([k, p]) => window.harness.zip(k, p), ['cap-sqlite', SQLITE_FIXTURE]);
    const zip = await runBundle(context, 'cap-sqlite', zipped, async (standalone, expect) => {
      const br = await bundleConsoleRun(standalone);
      expect(returned(br) && /sqlite=titan:42/.test(br.stdout), `cap-sqlite bundle runs (${br.stdout.trim()})`);
    });
    check('app.worker.mjs' in zip && 'app.sqlite3.wasm' in zip, 'cap-sqlite ZIP includes app.worker.mjs and app.sqlite3.wasm');
    check(!('_headers' in zip), 'non-threaded cap-sqlite ZIP omits _headers');
  }

  // 3. Ordinary ephemeral titan.fs without SQLite works in opaque preview WITHOUT installing a storage relay worker (`A3`).
  {
    const built = await page.evaluate(([k, p]) => window.harness.build(k, p), ['cap-vfs', VFS_ONLY_FIXTURE]);
    check(built.capabilities?.storage === 'vfs' && built.companions.includes('app.worker.mjs') &&
      !built.companions.includes('app.sqlite3.wasm'), `browser vfs-only fixture companions (${built.companions.join(', ')})`);
    const spawnsBefore = (await page.evaluate(() => window.harness.workerTelemetry())).storageSpawns;
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['cap-vfs', VFS_ONLY_FIXTURE]);
    const run = await waitForRun(page, () => window.harness.state().result !== null || window.harness.state().errors.length > 0);
    const spawnsAfter = (await page.evaluate(() => window.harness.workerTelemetry())).storageSpawns;
    check(run.errors.length === 0 && run.result?.kind === 'returned' && /vfs-only=ok-vfs/.test(run.stdout),
      `ephemeral titan.fs works in opaque preview (${run.errors.join('; ') || run.stdout.trim()})`);
    check(spawnsAfter === spawnsBefore,
      `Gate R1/A3: vfs-only preview spawns 0 storage relay workers (${spawnsBefore} -> ${spawnsAfter})`);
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

  // Phase 4 Gates: P2 (browser shadow/sentinel/unused-cui), R1 (todo-cui rapid Stop/Run), C1 (ad-hoc/composition/HUD),
  // C2 (IDB-only warm hit per A4), and C3 (Canvas 2D SW fallback + 0 WebGL binding fetches).
  console.log('  [phase4-cui] Browser gates P2, R1-rapid, C1, C2, C3');
  {
    // Gate P2 (browser, AFTER CUI runs in same session): local cui.titan, sentinel cui.notes (A2), unused_cui.titan.
    const LOCAL_CUI_PROJECT = {
      v: 1, previewMode: 'console',
      files: {
        'cui.titan': 'function answer(): integer\n  return 42\nend\n',
        'main.titan': 'local io = import "io"\nlocal cui = import "cui"\nfunction main(_args: {string}): integer\n  io.print("local-cui=" .. cui.answer())\n  return 0\nend\n',
      },
    };
    const localBuilt = await page.evaluate(([k, p]) => window.harness.build(k, p), ['p2-local-cui', LOCAL_CUI_PROJECT]);
    check(localBuilt.diagnostics.length === 0 && localBuilt.providers.length === 0,
      `Gate P2: local cui.titan builds in base slot (${JSON.stringify(localBuilt.providers)})`);
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['p2-local-cui', LOCAL_CUI_PROJECT]);
    const localRun = await waitForRun(page, () => window.harness.state().stopped);
    check(localRun.errors.length === 0 && /local-cui=42/.test(localRun.stdout),
      `Gate P2: local cui.titan executes cleanly (${localRun.stdout.trim()})`);

    const SENTINEL_NOTES_PROJECT = {
      v: 1, previewMode: 'console',
      files: {
        'cui.notes': 'user notes file whose first component is cui\n',
        'main.titan': 'local io = import "io"\nfunction main(_args: {string}): integer\n  io.print("sentinel-ok")\n  return 0\nend\n',
      },
    };
    const sentinelBuilt = await page.evaluate(([k, p]) => window.harness.build(k, p), ['p2-sentinel', SENTINEL_NOTES_PROJECT]);
    check(sentinelBuilt.diagnostics.length === 0 && sentinelBuilt.providers.length === 0,
      `Gate P2/A2: project with cui.notes sentinel builds cleanly in base slot after prior CUI runs`);
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['p2-sentinel', SENTINEL_NOTES_PROJECT]);
    const sentinelRun = await waitForRun(page, () => window.harness.state().stopped);
    check(sentinelRun.errors.length === 0 && /sentinel-ok/.test(sentinelRun.stdout),
      `Gate P2/A2: project with cui.notes sentinel runs cleanly (${sentinelRun.stdout.trim()})`);

    const UNUSED_CUI_PROJECT = {
      v: 1, previewMode: 'console',
      files: {
        'unused_cui.titan': 'local controls = import "cui.controls"\nlocal cui = import "cui"\nfunction helper(ui: cui.Context)\n  controls.text(ui, "unused")\nend\n',
        'main.titan': 'local io = import "io"\nfunction main(_args: {string}): integer\n  io.print("unused-cui-ok")\n  return 0\nend\n',
      },
    };
    const unusedHoverAt = { path: 'unused_cui.titan', offset: UNUSED_CUI_PROJECT.files['unused_cui.titan'].indexOf('controls.text') + 10 };
    const unusedIntel = await page.evaluate(([f, h]) => window.harness.checkHoverComplete(f, h, null),
      [UNUSED_CUI_PROJECT.files, unusedHoverAt]);
    check(unusedIntel.diagnostics.length === 0 && unusedIntel.hover !== null,
      `Gate P2: unused_cui.titan gets live cui hover & 0 diagnostics`);
    const unusedBuilt = await page.evaluate(([k, p]) => window.harness.build(k, p), ['p2-unused', UNUSED_CUI_PROJECT]);
    check(unusedBuilt.providers.length === 0,
      `Gate P2: unused_cui.titan does not link cui.a (providers=${JSON.stringify(unusedBuilt.providers)})`);
    const unusedHit = await page.evaluate(([k, p]) => window.harness.cachedBuild(k, p), ['p2-unused', UNUSED_CUI_PROJECT]);
    check(unusedHit.hit && unusedHit.ms.compile === 0 && unusedHit.ms.link === 0,
      'Gate P2: unused_cui.titan hits warm cachedBuild cleanly');

    // Gate R1 (`P4C-8`): genuine in-flight init Stop, stalled in-flight sql Stop, and rapid Stop -> Run x3
    // with strict closedAck checks (never swallowing ack timeout) and live worker resource counters.
    const todoExample = examples.find(e => e.slug === 'todo-cui');
    if (todoExample) {
      const todoProj = projectOf(todoExample);
      await page.evaluate(([k, p]) => window.harness.build(k, p), ['r1-todo-rapid', todoProj]);
      // 1. Stop DURING genuine in-flight storage init (worker spawned + iframe mounted + init RPC held),
      // then release init so delayed init reply arrives in DISPOSING followed by clean dispose + closedAck!
      await page.evaluate(() => { window.harness.resetWorkerTelemetry(); window.harness.holdNextStorageRpc('init'); });
      await page.evaluate(([k, p]) => window.harness.run(k, p), ['r1-todo-rapid', todoProj]);
      const heldInit = await page.waitForFunction(
        () => {
          const t = window.harness.workerTelemetry();
          return t.heldRpc?.type === 'init' && t.activeWorkers === 1;
        },
        null, { timeout: 10_000, polling: 20 },
      ).then(() => true, () => false);
      const iframeDuringInit = await page.locator('#preview iframe').count();
      check(heldInit && iframeDuringInit === 1,
        `Gate R1/P4C-8: observed real in-flight storage init RPC with active worker and mounted iframe (held=${heldInit}, iframes=${iframeDuringInit})`);
      const stopDuringInitPromise = stopAndAssertClosed(page, 'Gate R1/P4C-8 in-flight init Stop', 1000);
      await page.waitForTimeout(40);
      await page.evaluate(() => window.harness.releaseHeldStorageRpc());
      await stopDuringInitPromise;
      const telAfterInitStop = await page.evaluate(() => window.harness.workerTelemetry());
      check(telAfterInitStop.activeWorkers === 0 && telAfterInitStop.terminatedWorkers >= 1,
        `Gate R1/P4C-8: in-flight init Stop terminated relay worker cleanly (active=${telAfterInitStop.activeWorkers}, terminated=${telAfterInitStop.terminatedWorkers})`);
      check((await waitForWorkers(n => n === baseWorkers)) === baseWorkers,
        'Gate R1/P4C-8: in-flight init Stop leaves 0 leaked browser workers');

      // 2. Stop DURING permanently stalled in-flight SQL RPC -> forced grace teardown frees all workers & frame
      await page.evaluate(() => window.harness.resetWorkerTelemetry());
      await page.evaluate(([k, p]) => window.harness.run(k, p), ['r1-todo-rapid', todoProj]);
      const runForSqlHold = await waitForRun(page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
      check(runForSqlHold.errors.length === 0, `Gate R1/P4C-8: todo-cui ready before stalled-sql Stop (${runForSqlHold.errors.join('; ')})`);
      const fSqlHold = await previewFrame(page);
      await waitForCanvasDrawn(fSqlHold, 25_000);
      await page.evaluate(() => window.harness.holdNextStorageRpc('sql'));
      await fSqlHold.locator('canvas').first().click({ position: { x: 200, y: 90 } });
      await page.waitForTimeout(150);
      await page.keyboard.insertText('Stalled SQL');
      await page.keyboard.press('Enter');
      const heldSql = await page.waitForFunction(
        () => window.harness.workerTelemetry().heldRpc?.type === 'sql',
        null, { timeout: 8_000, polling: 20 },
      ).then(() => true, () => false);
      check(heldSql, 'Gate R1/P4C-8: observed real in-flight SQL RPC held before Stop');
      // Stop WITHOUT releasing held SQL -> CLOSE_GRACE_MS forced teardown must terminate worker and remove frame
      await page.evaluate(() => window.harness.stop());
      const graceCleaned = await page.waitForFunction(
        () => window.harness.state().stopped === true &&
          window.harness.workerTelemetry().activeWorkers === 0 &&
          document.querySelectorAll('#preview iframe').length === 0,
        null, { timeout: 3_000, polling: 25 },
      ).then(() => true, () => false);
      const afterSqlStop = await page.evaluate(() => ({ st: window.harness.state(), tel: window.harness.workerTelemetry() }));
      check(graceCleaned && afterSqlStop.st.closedAck === false && afterSqlStop.tel.activeWorkers === 0,
        `Gate R1/P4C-8: stalled-SQL forced Stop tears down frame and worker after grace timeout (cleaned=${graceCleaned}, closedAck=${afterSqlStop.st.closedAck}, active=${afterSqlStop.tel.activeWorkers})`);
      check((await waitForWorkers(n => n === baseWorkers)) === baseWorkers,
        'Gate R1/P4C-8: stalled-SQL forced Stop leaves 0 leaked browser workers');

      // 3. Rapid Stop -> Run x3 with strict closedAck & disposeAck checks on every cycle
      await page.evaluate(() => window.harness.resetWorkerTelemetry());
      for (let cycle = 1; cycle <= 3; cycle++) {
        await page.evaluate(([k, p]) => window.harness.run(k, p), ['r1-todo-rapid', todoProj]);
        const r = await waitForRun(page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
        check(r.errors.length === 0, `Gate R1: rapid todo-cui cycle ${cycle} starts cleanly (${r.errors.join('; ')})`);
        await waitForCanvasDrawn(await previewFrame(page), 20_000);
        await stopAndAssertClosed(page, `Gate R1 rapid todo-cui cycle ${cycle}`, 1000);
      }
      const telAfterCycles = await page.evaluate(() => window.harness.workerTelemetry());
      check(telAfterCycles.activeWorkers === 0 && telAfterCycles.disposeAcks >= 3,
        `Gate R1: rapid Stop -> Run x3 recorded all 3 graceful dispose ACKs and 0 active workers (active=${telAfterCycles.activeWorkers}, disposeAcks=${telAfterCycles.disposeAcks})`);
      check((await waitForWorkers(n => n === baseWorkers)) === baseWorkers,
        'Gate R1: rapid Stop -> Run x3 on todo-cui leaves 0 leaked workers');
    }

    // Gate C1: ad-hoc import "cui" in console mode + hover/complete + composition + conflict + cui.web HUD
    const AD_HOC_CUI = {
      v: 1, previewMode: 'console',
      files: {
        'main.titan': `local cui = import "cui"
local app = import "cui.app"
local controls = import "cui.controls"

function main(_args: {string}): integer
  const w = app.create { title = "AdHoc", width = 480, height = 320 }
  defer w:close()
  w:run(function (ui: cui.Context)
    controls.heading(ui, "Ad-hoc CUI", 2)
    controls.button(ui, "OK")
  end)
  return 0
end
`,
      },
    };
    const adHocMain = AD_HOC_CUI.files['main.titan'];
    const adHocHover = { path: 'main.titan', offset: adHocMain.indexOf('app.create') + 5 };
    const adHocCompSrc = adHocMain.replace('controls.button(ui, "OK")', 'controls.\n    controls.button(ui, "OK")');
    const adHocCompAt = { path: 'main.titan', offset: adHocCompSrc.indexOf('controls.') + 'controls.'.length };
    const adHocIntel = await page.evaluate(([f, h]) => window.harness.checkHoverComplete(f, h, null),
      [AD_HOC_CUI.files, adHocHover]);
    const adHocComp = await page.evaluate(([f, c]) => window.harness.checkHoverComplete(f, null, c),
      [{ 'main.titan': adHocCompSrc }, adHocCompAt]);
    check(adHocIntel.diagnostics.length === 0 && adHocIntel.hover !== null && /create/.test(adHocIntel.hover.signature),
      `Gate C1: hover on app.create returns signature+docs (${adHocIntel.hover?.signature})`);
    check(adHocComp.completeLabels.includes('button') && adHocComp.completeLabels.includes('heading') && adHocComp.completeLabels.includes('switch'),
      `Gate C1: completion on controls. offers button/heading/switch (${adHocComp.completeLabels.slice(0, 12).join(', ')})`);
    const adHocBuilt = await page.evaluate(([k, p]) => window.harness.build(k, p), ['c1-adhoc', AD_HOC_CUI]);
    check(adHocBuilt.providers.includes('cui'), 'Gate C1: ad-hoc console-mode import "cui" links cui provider');
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['c1-adhoc', AD_HOC_CUI]);
    const adHocRun = await waitForRun(page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
    check(adHocRun.errors.length === 0, `Gate C1: ad-hoc console-mode CUI runs in preview frame (${adHocRun.errors.join('; ')})`);
    const adHocShot = await waitForCanvasDrawn(await previewFrame(page), 20_000);
    check(adHocShot !== null && pngColorCount(adHocShot) > 15, 'Gate C1: ad-hoc console-mode CUI renders canvas');
    await stopAndAssertClosed(page, 'Gate C1 ad-hoc CUI', 1000);

    // Gate C1: CUI + project .d.ts + custom bindings.js composition in preview & ZIP, plus reserved binding conflict rejection
    const CUI_COMPOSED = {
      v: 1, previewMode: 'cui',
      files: {
        'custom.d.ts': 'declare function tagValue(x: string): string;\n',
        'main.titan': `local io = import "io"
local cui = import "cui"
local app = import "cui.app"
local controls = import "cui.controls"
local custom = import "custom"

function main(_args: {string}): integer
  io.print("composed=" .. custom.tag_value("ok"))
  const w = app.create { title = "Composed", width = 480, height = 320 }
  defer w:close()
  w:run(function (ui: cui.Context)
    controls.heading(ui, "Composed CUI", 2)
  end)
  return 0
end
`,
        'bindings.js': 'export default function createBindings() { return { tagValue(x) { return "cui+" + x; } }; }\n',
      },
    };
    const compBuilt = await page.evaluate(([k, p]) => window.harness.build(k, p), ['c1-composed', CUI_COMPOSED]);
    check(compBuilt.providers.includes('cui') && compBuilt.hasGeneratedBindings,
      'Gate C1: CUI + .d.ts + bindings.js builds with both cui provider and generatedBindings');
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['c1-composed', CUI_COMPOSED]);
    const compRun = await waitForRun(page, () => window.harness.state().stdout.includes('composed=cui+ok') || window.harness.state().errors.length > 0);
    check(compRun.errors.length === 0 && compRun.stdout.includes('composed=cui+ok'),
      `Gate C1: CUI + .d.ts + bindings.js runs composed (${compRun.errors.join('; ') || compRun.stdout.trim()})`);
    const compShot = await waitForCanvasDrawn(await previewFrame(page), 20_000);
    check(compShot !== null, 'Gate C1: CUI + .d.ts + bindings.js renders canvas');
    await stopAndAssertClosed(page, 'Gate C1 composed CUI', 1000);
    const compZipB64 = await page.evaluate(([k, p]) => window.harness.zip(k, p), ['c1-composed', CUI_COMPOSED]);
    await runBundle(context, 'c1-composed', compZipB64, async (standalone, expect) => {
      const img = await waitForCanvasDrawn(standalone.mainFrame(), 20_000);
      expect(img !== null, 'Gate C1: CUI + .d.ts + bindings.js ZIP renders canvas');
    });
    // Duplicate/reserved binding conflict fails closed before create(...)
    const CUI_CONFLICT = {
      ...CUI_COMPOSED,
      files: {
        ...CUI_COMPOSED.files,
        'bindings.js': 'export default function createBindings() { return { __dts_cui_2epanel_root_canvas: null, tagValue(x) { return x; } }; }\n',
      },
    };
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['c1-composed', CUI_CONFLICT]);
    const confRun = await waitForRun(page, () => window.harness.state().stopped);
    check(confRun.errors.some(e => /duplicate|conflict|binding/i.test(e)),
      `Gate C1: conflicting custom binding fails closed before create (${confRun.errors.join('; ')})`);

    // Gate C1: cui.web HUD fixture (host.canvas + host.hudTarget + cui-hud.bindings.mjs) in preview & ZIP
    const CUI_HUD_PROJECT = {
      v: 1, previewMode: 'cui',
      files: {
        'main.titan': `local browser = import "browser"
local cui = import "cui"
local web = import "cui.web"
local layout = import "cui.layout"
local controls = import "cui.controls"
local io = import "io"

function main(_args: {string}): integer
  const target? = web.hud_target()
  if target == nil then raise "missing hud_target" end
  defer target:close()
  const gl = browser.binding("hudgl")
  defer gl:close()
  const clear_scene = browser.binding("clearScene")
  defer clear_scene:close()
  const hud = web.attach_hud(gl, cui.THEME_DARK, cui.ACCENT_VIOLET)
  defer hud:close()
  clear_scene:call()
  hud:begin_frame(340.0, 240.0, 1.0, 0.016)
  const ui = hud:ui()
  layout.column { ui = ui, pad = 16.0, gap = 8.0, bg = cui.COLOR_SURFACE, body = function ()
    controls.heading(ui, "Playground HUD", 2)
    controls.text(ui, "Shared WebGL2 overlay")
  end }
  hud:end_frame()
  hud:render(0, 160, 340, 240)
  io.print("hud=rendered objects=" .. hud:object_count())
  return 0
end
`,
        'bindings.js': `export default function createBindings(host) {
  if (!host.canvas || !host.hudTarget) throw new Error("missing host.canvas or host.hudTarget");
  host.canvas.width = 640;
  host.canvas.height = 400;
  const gl = host.canvas.getContext("webgl2", { antialias: true, alpha: true, preserveDrawingBuffer: true });
  if (!gl) throw new Error("WebGL2 unavailable for HUD");
  return {
    hudgl: gl,
    clearScene() {
      gl.viewport(0, 0, 640, 400);
      gl.clearColor(0.06, 0.1, 0.23, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    },
  };
}
`,
      },
    };
    const hudBuilt = await page.evaluate(([k, p]) => window.harness.build(k, p), ['c1-hud', CUI_HUD_PROJECT]);
    check(hudBuilt.providers.includes('cui') && hudBuilt.cuiHud === true,
      `Gate C1: cui.web fixture sets providers=['cui'] and cuiHud=true (${JSON.stringify(hudBuilt.providers)}, cuiHud=${hudBuilt.cuiHud})`);
    await page.evaluate(([k, p]) => window.harness.run(k, p), ['c1-hud', CUI_HUD_PROJECT]);
    const hudRun = await waitForRun(page, () => window.harness.state().result !== null || window.harness.state().errors.length > 0);
    check(hudRun.errors.length === 0 && hudRun.result?.kind === 'returned' && /hud=rendered objects=[1-9]/.test(hudRun.stdout),
      `Gate C1: cui.web HUD preview renders cleanly (${hudRun.errors.join('; ') || hudRun.stdout.trim()})`);
    await stopAndAssertClosed(page, 'Gate C1 cui.web HUD', 1000);
    const hudZipB64 = await page.evaluate(([k, p]) => window.harness.zip(k, p), ['c1-hud', CUI_HUD_PROJECT]);
    const hudZip = await runBundle(context, 'c1-hud', hudZipB64, async (standalone, expect) => {
      const br = await bundleConsoleRun(standalone);
      expect(returned(br) && /hud=rendered objects=[1-9]/.test(br.stdout),
        `Gate C1: cui.web HUD standalone ZIP runs (${br.stdout.trim()})`);
    });
    check('cui/cui-hud.bindings.mjs' in hudZip, 'Gate C1: cui.web HUD ZIP includes cui/cui-hud.bindings.mjs');

    // Gate C2 (Addendum A4): strict IDB-only warm hit in an isolated context with Cache Storage
    // deleted + compile/link/cui.a hard-blocked (isolated so main context's Cache Storage for
    // the offline second-visit Three test stays intact).
    const helloEx = examples.find(e => e.slug === 'hello-cui');
    if (helloEx && todoExample) {
      const helloProj = projectOf(helloEx);
      const todoProj = projectOf(todoExample);
      const c2Ctx = await newContext();
      const c2SeedPage = await openHarness(c2Ctx);
      await c2SeedPage.evaluate(() => window.harness.createEngine());
      // Seed both builds into this isolated context's IDB
      await c2SeedPage.evaluate(([k, p]) => window.harness.build(k, p), ['c2-seed-hello', helloProj]);
      await c2SeedPage.evaluate(([k, p]) => window.harness.build(k, p), ['c2-seed-todo', todoProj]);
      // Drop ALL Cache Storage buckets in c2Ctx
      await c2SeedPage.evaluate(async () => {
        for (const name of await caches.keys()) await caches.delete(name);
      });
      await c2SeedPage.evaluate(() => window.harness.dispose());
      await c2SeedPage.close();
      const blockedCompilePaths = new Set([
        ...TIER2_PATHS.map(p => physicalPath(rows.get(p))),
        ...(manifest.providers?.cui ? [physicalPath(rows.get(manifest.providers.cui.archivePath))] : []),
      ]);
      const c2Page = await openHarness(c2Ctx);
      const c2BlockedHits = [];
      const c2PermittedRuntimeHits = [];
      await c2Page.route(`${assetBase}${manifest.version}/**`, async route => {
        const rel = route.request().url().slice(`${assetBase}${manifest.version}/`.length);
        if (blockedCompilePaths.has(rel)) {
          c2BlockedHits.push(rel);
          await route.abort();
          return;
        }
        c2PermittedRuntimeHits.push(rel);
        await route.continue();
      });
      // Open Tier 1 only — do NOT call startWarm() (Addendum A4: eager warm disabled/deferred)
      await c2Page.evaluate(() => window.harness.createEngine());
      const c2HelloHit = await c2Page.evaluate(([k, p]) => window.harness.cachedBuild(k, p), ['c2-hello', helloProj]);
      const c2TodoHit = await c2Page.evaluate(([k, p]) => window.harness.cachedBuild(k, p), ['c2-todo', todoProj]);
      check(c2HelloHit.hit && c2HelloHit.ms.check === 0 && c2HelloHit.ms.compile === 0 && c2HelloHit.ms.link === 0,
        `Gate C2/A4: hello-cui hits IDB with 0 ms compile/link (${JSON.stringify(c2HelloHit)})`);
      check(c2TodoHit.hit && c2TodoHit.ms.check === 0 && c2TodoHit.ms.compile === 0 && c2TodoHit.ms.link === 0,
        `Gate C2/A4: todo-cui hits IDB with 0 ms compile/link (${JSON.stringify(c2TodoHit)})`);
      // Run & ZIP both from IDB with compile/link/cui.a blocked
      await c2Page.evaluate(([k, p]) => window.harness.run(k, p), ['c2-hello', helloProj]);
      const c2HRun = await waitForRun(c2Page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
      check(c2HRun.errors.length === 0 && (await waitForCanvasDrawn(await previewFrame(c2Page), 20_000)) !== null,
        `Gate C2/A4: hello-cui runs from IDB with compile/link/cui.a blocked (${c2HRun.errors.join('; ')})`);
      await stopAndAssertClosed(c2Page, 'Gate C2/A4 hello-cui', 1000);
      const c2HZip = await c2Page.evaluate(([k, p]) => window.harness.zip(k, p), ['c2-hello', helloProj]);
      check(c2HZip.length > 1000, 'Gate C2/A4: hello-cui ZIP exports from IDB with compile/link/cui.a blocked');

      await c2Page.evaluate(([k, p]) => window.harness.run(k, p), ['c2-todo', todoProj]);
      const c2TRun = await waitForRun(c2Page, () => window.harness.state().ready || window.harness.state().errors.length > 0);
      check(c2TRun.errors.length === 0 && (await waitForCanvasDrawn(await previewFrame(c2Page), 20_000)) !== null,
        `Gate C2/A4: todo-cui runs from IDB with compile/link/cui.a blocked (${c2TRun.errors.join('; ')})`);
      await stopAndAssertClosed(c2Page, 'Gate C2/A4 todo-cui', 1000);
      const c2TZip = await c2Page.evaluate(([k, p]) => window.harness.zip(k, p), ['c2-todo', todoProj]);
      check(c2TZip.length > 1000, 'Gate C2/A4: todo-cui ZIP exports from IDB with compile/link/cui.a blocked');

      const allowedLogicalC2 = [
        'titanc.mjs', 'titanc.wasm', 'stdlib_catalog.bin', 'analysis-target', 'absent-modules',
        'providers/cui/cui.bindings.mjs', 'providers/cui/cui-panel.bindings.mjs', 'providers/cui/cui-webgl.bindings.mjs',
        'licenses/image-NOTICES.txt', 'licenses/cui-NOTICES.txt',
        STORAGE_WORKER_ASSET, 'titan-storage-worker.mjs', STORAGE_SQLITE_ASSET,
      ];
      const allowedC2 = new Set(allowedLogicalC2.filter(p => rows.has(p)).map(p => physicalPath(rows.get(p))));
      const unexpectedC2 = c2PermittedRuntimeHits.filter(rel => !allowedC2.has(rel));
      check(c2BlockedHits.length === 0 && unexpectedC2.length === 0,
        `Gate C2/A4: 0 compile/link/cui.a requests (${c2BlockedHits.join(', ')}) and only expected runtime/export assets (${unexpectedC2.join(', ')})`);

      // Clear cache, unblock compile/link assets, verify genuine cold miss rebuild
      await c2Page.evaluate(() => window.harness.clearCache());
      await c2Page.unroute(`${assetBase}${manifest.version}/**`);
      const miss = await c2Page.evaluate(([k, p]) => window.harness.cachedBuild(k, p), ['c2-miss', helloProj]);
      check(!miss.hit, 'Gate C2/A4: clearCache evicts persisted IDB builds');
      const rebuilt = await c2Page.evaluate(([k, p]) => window.harness.build(k, p), ['c2-cold', helloProj]);
      check(rebuilt.ms.compile > 0 || rebuilt.ms.link > 0,
        `Gate C2/A4: post-clearCache build performs genuine cold miss rebuild (compile=${rebuilt.ms.compile.toFixed(0)}ms, link=${rebuilt.ms.link.toFixed(0)}ms)`);
      await c2Page.evaluate(() => window.harness.dispose());
      await c2Page.close();
      await c2Ctx.close();
    }

    // Gate C3 (P4D-9): Canvas 2D software fallback with WebGL2 disabled -> 0 fetches of cui-webgl.bindings.mjs
    {
      const swCtx = await newContext();
      const swPage = await swCtx.newPage();
      swPage.on('pageerror', error => pageErrors.push(`Gate C3: ${error}`));
      await swPage.addInitScript(() => {
        const origGetContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, ...args) {
          if (type === 'webgl2') return null;
          return origGetContext.call(this, type, ...args);
        };
        try { delete globalThis.WebGL2RenderingContext; } catch {
          Object.defineProperty(globalThis, 'WebGL2RenderingContext', { value: undefined, configurable: true });
        }
      });
      const swRequests = [];
      swPage.on('request', req => swRequests.push(req.url()));
      await swPage.goto(`${siteOrigin}/play/`);
      await swPage.waitForFunction(() => window.harnessReady === true);
      await swPage.evaluate(() => window.harness.createEngine());
      const SW_PROBE = {
        v: 1, previewMode: 'cui',
        files: {
          'main.titan': `local io = import "io"
local cui = import "cui"
local app = import "cui.app"
local controls = import "cui.controls"

function main(_args: {string}): integer
  const w = app.create { title = "SW", width = 480, height = 320 }
  defer w:close()
  io.print("backend=" .. w:backend() .. " sw=" .. (w:is_software() and "true" or "false"))
  w:run(function (ui: cui.Context)
    controls.heading(ui, "Canvas 2D Fallback", 2)
    controls.text(ui, "Software renderer active")
  end)
  return 0
end
`,
        },
      };
      await swPage.evaluate(([k, p]) => window.harness.build(k, p), ['c3-sw', SW_PROBE]);
      await swPage.evaluate(([k, p]) => window.harness.run(k, p), ['c3-sw', SW_PROBE]);
      const swRun = await waitForRun(swPage, () => window.harness.state().stdout.includes('backend=') || window.harness.state().stopped || window.harness.state().errors.length > 0);
      const swShot = await waitForCanvasDrawn(await previewFrame(swPage), 20_000);
      const swAssetEvents = await swPage.evaluate(() => window.harness.assetEvents());
      const webglNet = swRequests.filter(u => u.includes('cui-webgl.bindings.mjs'));
      const webglLogical = swAssetEvents.filter(e => e.path.includes('cui-webgl.bindings.mjs'));
      check(swRun.errors.length === 0 && /backend=canvas2d sw=true/.test(swRun.stdout),
        `Gate C3: WebGL2-absent browser selects canvas2d software renderer (${swRun.errors.join('; ') || swRun.stdout.trim()})`);
      check(swRun.bindings?.includes('cui (Canvas 2D)'),
        `Gate C3: bindings strip reports cui (Canvas 2D) (${JSON.stringify(swRun.bindings)})`);
      check(webglNet.length === 0 && webglLogical.length === 0,
        `Gate C3: 0 network (${webglNet.length}) and 0 logical (${webglLogical.length}) fetches of cui-webgl.bindings.mjs`);
      check(swShot !== null && pngColorCount(swShot) > 15, 'Gate C3: Canvas 2D fallback draws non-trivial frame');
      // Gate C3 Escape/IME matrix: clicking canvas focuses IME textarea; Escape inside focused CUI is consumed
      // (no stop-request); unhandled Escape outside textarea emits stop-request; explicit Stop tears down cleanly.
      const swFrame = await previewFrame(swPage);
      await swFrame.locator('canvas').first().click({ position: { x: 100, y: 100 } });
      await swPage.waitForTimeout(150);
      const swFocusedTa = await swFrame.evaluate(() => document.activeElement?.tagName === 'TEXTAREA');
      check(swFocusedTa, 'Gate C3: clicking CUI canvas focuses hidden IME textarea without #stage focus theft');
      await swPage.keyboard.press('Escape');
      await swPage.waitForTimeout(200);
      const afterConsumedEsc = await swPage.evaluate(() => window.harness.state());
      check(!afterConsumedEsc.events.includes('stop-request') && !afterConsumedEsc.stopped,
        `Gate C3: Escape while CUI IME textarea is focused is consumed without stop-request (${JSON.stringify(afterConsumedEsc.events)})`);
      await swFrame.locator('#stage').focus();
      await swPage.keyboard.press('Escape');
      const gotStopReq = await swPage.waitForFunction(
        () => window.harness.state().events.includes('stop-request'), null, { timeout: 2_000, polling: 50 },
      ).then(() => true, () => false);
      check(gotStopReq, 'Gate C3: unconsumed Escape in preview frame emits stop-request');
      await stopAndAssertClosed(swPage, 'Gate C3 Canvas 2D fallback', 1000);
      await swPage.evaluate(() => window.harness.dispose());
      await swPage.close();
      await swCtx.close();
    }

    // Gate P2 (browser): corrupt cached cui.a in Cache Storage fails closed pre-lld, evicts only cui.a, and retry succeeds
    if (manifest.providers?.cui && helloEx) {
      const evCtx = await newContext();
      const evPage = await openHarness(evCtx);
      const cuiArchiveUrl = `${assetBase}${manifest.version}/${physicalPath(rows.get(manifest.providers.cui.archivePath))}`;
      let corruptOnce = true;
      await evPage.route(cuiArchiveUrl, async route => {
        if (corruptOnce) {
          corruptOnce = false;
          const real = fs.readFileSync(path.join(versionDir, physicalPath(rows.get(manifest.providers.cui.archivePath))));
          // Produce a valid gzip payload of the EXACT decoded byte length with 1 flipped byte so AssetManager accepts gzip/size and Toolchain digest check rejects it!
          const raw = new Uint8Array(assetBytes(manifest.providers.cui.archivePath));
          const bad = raw.slice();
          bad[0] ^= 0xff;
          const badGz = zlib.gzipSync(bad);
          // Only use corrupted gzip if wire size matches; else pass real and corrupt decoded Cache Storage entry directly below.
          if (badGz.length === real.length) {
            await route.fulfill({ status: 200, body: badGz, contentType: 'application/gzip' });
            return;
          }
        }
        await route.continue();
      });
      await evPage.evaluate(() => window.harness.createEngine());
      await evPage.evaluate(() => window.harness.startWarm());
      await evPage.evaluate(() => window.harness.warmDone());
      // Seed a corrupted decoded cui.a directly into Cache Storage with exact manifest byte length (`P4D-5`)
      const expectedCuiBytes = rows.get(manifest.providers.cui.archivePath).bytes;
      await evPage.evaluate(async ([url, len]) => {
        const keys = await caches.keys();
        const bucket = keys.find(k => k.startsWith('titan-playground-v2-'));
        if (!bucket) return;
        const cache = await caches.open(bucket);
        const zeros = new Uint8Array(len);
        await cache.put(url, new Response(zeros, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }));
      }, [`${assetBase}${manifest.version}/${manifest.providers.cui.archivePath}`, expectedCuiBytes]);
      const helloProj = projectOf(helloEx);
      const failBuild = await evPage.evaluate(([k, p]) => window.harness.tryBuild(k, p), ['p2-corrupt-cui', helloProj]);
      check(!failBuild.ok && /digest mismatch|cui\.a/i.test(failBuild.message ?? ''),
        `Gate P2/P4D-5: corrupt cached cui.a fails closed pre-lld (${failBuild.message})`);
      const retryBuild = await evPage.evaluate(([k, p]) => window.harness.tryBuild(k, p), ['p2-retry-cui', helloProj]);
      check(retryBuild.ok, `Gate P2/P4D-5: targeted eviction allows immediate retry to succeed (${retryBuild.message ?? 'ok'})`);
      await evPage.evaluate(() => window.harness.dispose());
      await evPage.close();
      await evCtx.close();
    }

    // Gate P4C-1 + P4C-2 (browser): real adapted titan-storage-relay-worker.mjs enforces pre-allocation
    // SQLITE_FULL + post-rollback coherence + OP_LINK maxDirEntries under tight relayLimits.
    {
      const qRes = await page.evaluate(() => window.harness.testRelayWorkerQuotas());
      check(qRes.initOk && qRes.createOk && qRes.smallOk &&
        qRes.bigStatus === 1 && qRes.bigCode === 13 &&
        qRes.coherentStatus === 0 && qRes.coherentCount === 1 &&
        typeof qRes.dirLimitError === 'string' && qRes.dirLimitError.length > 0,
      `Gate P4C-1/P4C-2: adapted relay worker enforces pre-allocation SQLITE_FULL (status=${qRes.bigStatus}, code=${qRes.bigCode}), stays coherent (count=${qRes.coherentCount}), and rejects excess OP_LINK (${qRes.dirLimitError})`);
      check((await waitForWorkers(n => n === baseWorkers)) === baseWorkers,
        'Gate P4C-1/P4C-2: relay worker quota probe leaves 0 leaked workers');
    }

    // Gate P4C-4 (browser): stale build(R) during delayed cui.a.gz fetch superseded by sync(R+1) rejects
    // stale and never commits/repopulates, and clearCache invalidates persisted IDB entries.
    if (manifest.providers?.cui && helloEx) {
      const p4Ctx = await newContext();
      const p4Page = await openHarness(p4Ctx);
      const cuiUrl = `${assetBase}${manifest.version}/${physicalPath(rows.get(manifest.providers.cui.archivePath))}`;
      let hitCuiResolve;
      const hitCui = new Promise(r => { hitCuiResolve = r; });
      let releaseCui;
      const holdCui = new Promise(r => { releaseCui = r; });
      await p4Page.route(cuiUrl, async route => {
        hitCuiResolve();
        await holdCui;
        await route.continue();
      });
      await p4Page.evaluate(() => window.harness.createEngine());
      await p4Page.evaluate(() => window.harness.startWarm());
      await p4Page.evaluate(() => window.harness.warmDone());
      const helloProj = projectOf(helloEx);
      const nextBaseFiles = { 'main.titan': 'local io = import "io"\nfunction main(_a: {string}): integer\n  io.print("p4c4=ok")\n  return 0\nend\n' };
      await p4Page.evaluate(f1 => window.harness.staleBuildPreflight(f1), helloProj.files);
      await within(hitCui, 20_000, 'cui.a.gz fetch during build(R)');
      const finishPromise = p4Page.evaluate(f2 => window.harness.staleBuildFinish(f2), nextBaseFiles);
      await p4Page.waitForTimeout(100);
      releaseCui();
      const p4Res = await within(finishPromise, 20_000, 'stale build(R) cancellation across cui.a overlap');
      const builtNext = await p4Page.evaluate(([k, p]) => window.harness.build(k, p),
        ['p4c4-next', { v: 1, previewMode: 'console', files: nextBaseFiles }]);
      check(p4Res.diags === 0 && p4Res.buildRes.ok === false && p4Res.buildRes.code === 'stale' && builtNext.providers.length === 0,
        `Gate P4C-4: superseded build(R) during delayed cui.a rejects stale without polluting R+1 (${JSON.stringify(p4Res)}, nextProviders=${JSON.stringify(builtNext.providers)})`);
      await p4Page.evaluate(() => window.harness.dispose());
      await p4Page.close();
      await p4Ctx.close();
    }

    // Gate P4C-7 (browser): flat ui.titan + unused ui/tools.titan importing cui.web does NOT set cuiHud,
    // whereas real folder module ui/ui.titan + contributor ui/tools.titan DOES set cuiHud.
    {
      const FLAT_NO_HUD = {
        v: 1, previewMode: 'cui',
        files: {
          'main.titan': 'local cui = import "cui"\nlocal ui = import "ui"\nfunction main(_a: {string}): integer\n  const c = cui.Context.offscreen(64, 64)\n  defer c:close()\n  return ui.v() - 1\nend\n',
          'ui.titan': 'function v(): integer return 1 end\n',
          'ui/tools.titan': 'local web = import "cui.web"\nfunction unused(): boolean\n  const t? = web.hud_target()\n  return t ~= nil\nend\n',
        },
      };
      const flatBuilt = await page.evaluate(([k, p]) => window.harness.build(k, p), ['p4c7-flat', FLAT_NO_HUD]);
      check(flatBuilt.providers.includes('cui') && flatBuilt.cuiHud === false,
        `Gate P4C-7 (browser): flat ui.titan with unused nested ui/tools.titan keeps cuiHud=false (providers=${JSON.stringify(flatBuilt.providers)}, cuiHud=${flatBuilt.cuiHud})`);
      const FOLDER_HUD = {
        v: 1, previewMode: 'cui',
        files: {
          'main.titan': 'local cui = import "cui"\nlocal ui = import "ui"\nfunction main(_a: {string}): integer\n  const c = cui.Context.offscreen(64, 64)\n  defer c:close()\n  return ui.v() - 1\nend\n',
          'ui/ui.titan': 'function v(): integer return 1 end\n',
          'ui/tools.titan': 'local web = import "cui.web"\nlocal function touch(): boolean\n  const t? = web.hud_target()\n  return t ~= nil\nend\n',
        },
      };
      const folderBuilt = await page.evaluate(([k, p]) => window.harness.build(k, p), ['p4c7-folder', FOLDER_HUD]);
      check(folderBuilt.providers.includes('cui') && folderBuilt.cuiHud === true,
        `Gate P4C-7 (browser): real folder module ui/ui.titan + contributor ui/tools.titan sets cuiHud=true (providers=${JSON.stringify(folderBuilt.providers)}, cuiHud=${folderBuilt.cuiHud})`);
    }

    // Gate P4C-9 (browser): joining an in-flight delayed asset fetch NEVER reports cached:true, loaded:total before completion.
    if (manifest.providers?.cui) {
      const p9Ctx = await newContext();
      const p9Page = await openHarness(p9Ctx);
      const noticesPath = manifest.providers.cui.noticesPath;
      const noticesUrl = `${assetBase}${manifest.version}/${physicalPath(rows.get(noticesPath))}`;
      let hitNoticesResolve;
      const hitNotices = new Promise(r => { hitNoticesResolve = r; });
      let releaseNotices;
      const holdNotices = new Promise(r => { releaseNotices = r; });
      await p9Page.route(noticesUrl, async route => {
        hitNoticesResolve();
        await holdNotices;
        await route.continue();
      });
      await p9Page.evaluate(p => window.harness.startInFlightAssetJoin(p), noticesPath);
      await within(hitNotices, 10_000, 'delayed asset fetch hit');
      await p9Page.waitForTimeout(100);
      const eventsWhileHeld = await p9Page.evaluate(() => window.harness.peekInFlightAssetJoin());
      const falseEarly = eventsWhileHeld.filter(e => e.cached === true || (e.total > 0 && e.loaded >= e.total));
      check(falseEarly.length === 0,
        `Gate P4C-9: joining an in-flight delayed fetch reports 0 premature cached/complete events (${JSON.stringify(eventsWhileHeld)})`);
      releaseNotices();
      const finished = await p9Page.evaluate(() => window.harness.finishInFlightAssetJoin());
      const finalEv = finished.eventsAfterLoad[finished.eventsAfterLoad.length - 1];
      check(finished.sameLength && finalEv && finalEv.cached === false && finalEv.loaded === finalEv.total &&
        finished.hitEvents.some(e => e.cached === true && e.loaded === e.total),
      `Gate P4C-9: delayed join finishes with truthful non-cached completion and post-settlement lookup reports cached:true (${JSON.stringify({ finalEv, hitEvents: finished.hitEvents })})`);
      await p9Page.close();
      await p9Ctx.close();
    }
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
