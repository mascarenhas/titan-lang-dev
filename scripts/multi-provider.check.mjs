#!/usr/bin/env node
/**
 * Unit + real-compiler verification for multi-provider (`base`, `cui`, `gpu`, `cui+gpu`)
 * closure, local shadowing, B6.4 conflict diagnostics, grant minimality, bundle export,
 * and lock/digest fail-closed authentication (`Design R2 §8`, `Binding Addendum B6.4`).
 *
 * Modes:
 *   node scripts/multi-provider.check.mjs
 *     Runs pure engine unit tests (< 1 s, zero Wasm, zero network).
 *   node scripts/multi-provider.check.mjs --assets <staged-dir>
 *     Also exercises real `titanc.wasm`, `Builder`, `Toolchain`, and `buildBundle`
 *     over a packed validation bundle containing `titan` + `cui` + `gpu`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import zlib from "node:zlib";
import { unzipSync } from "fflate";

// Handle Vite `?raw` imports inside `bundle.ts` when running directly under Node 26+.
registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith("?raw")) return nextLoad(url, context);
    const source = fs.readFileSync(new URL(url.slice(0, -"?raw".length)), "utf8");
    return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(source)};` };
  },
});

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { manifestCacheScope, validateManifestStructure } = await import(
  pathToFileURL(path.join(ROOT, "src/playground/engine/assets.ts")).href
);
const { buildBundle } = await import(
  pathToFileURL(path.join(ROOT, "src/playground/engine/bundle.ts")).href
);
const { isValidBuildProviders } = await import(
  pathToFileURL(path.join(ROOT, "src/playground/engine/paths.ts")).href
);
const {
  analysisProfile, buildProfile, detectLocalCuiShadow, detectLocalGpuShadow,
  detectLocalProviderShadow, detectProviderConflicts, detectReachedCuiHud, detectReachedGpuWebgl,
} = await import(pathToFileURL(path.join(ROOT, "src/playground/engine/providers.ts")).href);
const {
  Builder, DiagnosticsError, loadProviderCatalog, loadTier1Assets, openCompiler,
  Toolchain, ToolchainError, verifyEmittedProviders,
} = await import(pathToFileURL(path.join(ROOT, "src/playground/engine/toolchain.ts")).href);
const { values: options } = parseArgs({
  options: {
    assets: { type: "string" },
  },
});

const results = [];
async function check(name, fn) {
  await fn();
  results.push(name);
  console.log(`ok - ${name}`);
}
function makeTestManifest({ includeGpu = true, includeCapture = false, extraGpuBindingKey = null } = {}) {
  const rows = [
    { path: "licenses/cui-NOTICES.txt", tier: 2, bytes: 4, mime: "text/plain; charset=utf-8", encoding: "identity", wireBytes: 4 },
    { path: "providers/cui/cui-hud.bindings.mjs", tier: 2, bytes: 10, mime: "text/javascript", encoding: "identity", wireBytes: 10 },
    { path: "providers/cui/cui-panel.bindings.mjs", tier: 2, bytes: 10, mime: "text/javascript", encoding: "identity", wireBytes: 10 },
    { path: "providers/cui/cui-webgl.bindings.mjs", tier: 2, bytes: 10, mime: "text/javascript", encoding: "identity", wireBytes: 10 },
    { path: "providers/cui/cui.a", tier: 2, bytes: 20, mime: "application/octet-stream", encoding: "gzip", wireBytes: 15 },
    { path: "providers/cui/cui.bindings.mjs", tier: 2, bytes: 10, mime: "text/javascript", encoding: "identity", wireBytes: 10 },
    { path: "providers/cui/cui.lock.json", tier: 1, bytes: 50, mime: "application/json", encoding: "identity", wireBytes: 50 },
    { path: "providers/cui/cui_catalog.bin", tier: 1, bytes: 20, mime: "application/octet-stream", encoding: "gzip", wireBytes: 15 },
    { path: "titan.a", tier: 2, bytes: 30, mime: "application/octet-stream", encoding: "gzip", wireBytes: 20 },
  ];
  const providers = {
    cui: {
      id: "cui",
      repo: "mascarenhas/titan-cui",
      revision: "a".repeat(40),
      version: "0.3.0",
      archiveName: "cui.a",
      lockPath: "providers/cui/cui.lock.json",
      catalogPath: "providers/cui/cui_catalog.bin",
      archivePath: "providers/cui/cui.a",
      archiveSha256: "1".repeat(64),
      catalogSha256: "2".repeat(64),
      bindings: {
        base: "providers/cui/cui.bindings.mjs",
        panel: "providers/cui/cui-panel.bindings.mjs",
        webgl: "providers/cui/cui-webgl.bindings.mjs",
        hud: "providers/cui/cui-hud.bindings.mjs",
      },
      noticesPath: "licenses/cui-NOTICES.txt",
    },
  };
  if (includeGpu) {
    rows.push(
      { path: "licenses/gpu-NOTICES.txt", tier: 2, bytes: 4, mime: "text/plain; charset=utf-8", encoding: "identity", wireBytes: 4 },
      { path: "providers/gpu/gpu-webgl.bindings.mjs", tier: 2, bytes: 10, mime: "text/javascript", encoding: "identity", wireBytes: 10 },
      { path: "providers/gpu/gpu.a", tier: 2, bytes: 20, mime: "application/octet-stream", encoding: "gzip", wireBytes: 15 },
      { path: "providers/gpu/gpu.lock.json", tier: 1, bytes: 50, mime: "application/json", encoding: "identity", wireBytes: 50 },
      { path: "providers/gpu/gpu_catalog.bin", tier: 1, bytes: 20, mime: "application/octet-stream", encoding: "gzip", wireBytes: 15 },
    );
    providers.gpu = {
      id: "gpu",
      repo: "mascarenhas/titan-gpu",
      revision: "b".repeat(40),
      version: "0.1.0",
      archiveName: "gpu.a",
      lockPath: "providers/gpu/gpu.lock.json",
      catalogPath: "providers/gpu/gpu_catalog.bin",
      archivePath: "providers/gpu/gpu.a",
      archiveSha256: "3".repeat(64),
      catalogSha256: "4".repeat(64),
      bindings: {
        webgl: "providers/gpu/gpu-webgl.bindings.mjs",
        ...(extraGpuBindingKey ? { [extraGpuBindingKey]: "providers/gpu/gpu-capture.bindings.mjs" } : {}),
      },
      noticesPath: "licenses/gpu-NOTICES.txt",
    };
  }
  if (includeCapture) {
    rows.push({
      path: "providers/gpu/gpu-capture.bindings.mjs",
      tier: 2, bytes: 10, mime: "text/javascript", encoding: "identity", wireBytes: 10,
    });
  }
  rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    schema: 3,
    version: "0.7.0-1",
    titanRevision: "1a13fd4b00000000000000000000000000000000",
    profile: "validation",
    sdkArchiveSha256: "9".repeat(64),
    sdkAbsentSha256: "8".repeat(64),
    sdkTargetAbiKey: "7".repeat(64),
    providers,
    assets: rows,
  };
}

// ---------------------------------------------------------------------------
// Phase 1: Pure unit tests (profiles, shadows, conflicts, grants, manifests, ZIP)

await check("profiles: base, cui, gpu-only, gpu.math-only, gpu.cui, reordered cui+gpu", () => {
  assert.equal(analysisProfile({ "main.titan": 'local io = import "io"\n' }), "base");
  assert.equal(analysisProfile({ "main.titan": 'local cui = import "cui"\n' }), "cui");
  assert.equal(analysisProfile({ "main.titan": 'local gm = import "gpu.math"\n' }), "gpu");
  assert.equal(analysisProfile({ "main.titan": 'local g = import "gpu"\n' }), "gpu");
  assert.equal(analysisProfile({ "main.titan": 'local gc = import "gpu.cui"\n' }), "cui+gpu");
  const cuiFirst = { "main.titan": 'local c = import "cui"\nlocal g = import "gpu"\n' };
  const gpuFirst = { "main.titan": 'local g = import "gpu"\nlocal c = import "cui"\n' };
  assert.equal(analysisProfile(cuiFirst), "cui+gpu");
  assert.equal(analysisProfile(gpuFirst), "cui+gpu");
  assert.equal(buildProfile(cuiFirst), "cui+gpu");
  assert.equal(buildProfile(gpuFirst), "cui+gpu");
  // Native-only variant importing gpu stays base on browser.
  assert.equal(analysisProfile({
    "main.titan": 'local io = import "io"\n',
    "only.native.titan": 'local g = import "gpu.cui"\n',
  }), "base");
  // Comments, strings, foreign import, and .titan suffix stay base.
  assert.equal(analysisProfile({
    "main.titan": '-- local a = import "gpu"\nforeign import "gpu/gl.h"\nlocal s = \'import "gpu.cui"\'\nlocal m = import "gpu.titan"\n',
  }), "base");
});

await check("buildProfile isolates unreached files from main closure", () => {
  const files = {
    "main.titan": 'local gm = import "gpu.math"\nfunction main(_a: {string}): integer return 0 end\n',
    "unused.titan": 'local gc = import "gpu.cui"\nfunction x(): integer return 1 end\n',
  };
  assert.equal(analysisProfile(files), "cui+gpu");
  assert.equal(buildProfile(files), "gpu");
});

await check("B6.4 shadowing: local gpu shadow, local cui shadow + gpu-only, sentinels", () => {
  assert.equal(detectLocalGpuShadow({ "main.titan": "", "gpu.titan": "" }), true);
  assert.equal(detectLocalGpuShadow({ "main.titan": "", "gpu/foo.titan": "" }), true);
  assert.equal(detectLocalGpuShadow({ "main.titan": "", "gpu.notes": "sentinel" }), true);
  assert.equal(detectLocalGpuShadow({ "main.titan": "", "gpu_util.titan": "" }), false);
  assert.equal(detectLocalProviderShadow({ "main.titan": "", "cui.notes": "" }, "cui"), "cui.notes");
  assert.equal(detectLocalCuiShadow({ "main.titan": "", "cui/foo.titan": "" }), true);

  // Local gpu shadow + non-shadowed cui opens ONLY cui.
  const gpuShadowCui = {
    "main.titan": 'local cui = import "cui"\nlocal g = import "gpu"\n',
    "gpu.titan": "function ok(): integer return 1 end\n",
  };
  assert.equal(analysisProfile(gpuShadowCui), "cui");
  assert.equal(buildProfile(gpuShadowCui), "cui");
  assert.deepEqual(detectProviderConflicts(gpuShadowCui, "all"), []);

  // Local gpu shadow + gpu-only stays base.
  const gpuShadowOnly = {
    "main.titan": 'local g = import "gpu"\n',
    "gpu.titan": "function ok(): integer return 1 end\n",
  };
  assert.equal(analysisProfile(gpuShadowOnly), "base");
  assert.equal(buildProfile(gpuShadowOnly), "base");

  // Local cui shadow + non-shadowed gpu (no gpu.cui) opens ONLY gpu and emits 0 conflicts.
  const cuiShadowGpuOnly = {
    "main.titan": 'local c = import "cui"\nlocal g = import "gpu"\n',
    "cui.titan": "function ok(): integer return 1 end\n",
  };
  assert.equal(analysisProfile(cuiShadowGpuOnly), "gpu");
  assert.equal(buildProfile(cuiShadowGpuOnly), "gpu");
  assert.deepEqual(detectProviderConflicts(cuiShadowGpuOnly, "all"), []);
});

await check("B6.4 conflict diagnostic: local cui shadow + import \"gpu.cui\"", () => {
  const conflictFiles = {
    "main.titan": 'local gc = import "gpu.cui"\nfunction main(_a: {string}): integer return 0 end\n',
    "cui.titan": "function custom(): integer return 7 end\n",
  };
  const diags = detectProviderConflicts(conflictFiles, "all");
  assert.equal(diags.length, 1);
  assert.equal(diags[0].severity, "error");
  assert.match(diags[0].message, /cannot import "gpu\.cui".*cui\.titan.*shadows the "cui" provider/);
  assert.equal(diags[0].at?.path, "main.titan");
  assert.ok(diags[0].at && diags[0].at.to > diags[0].at.from);
  assert.equal(conflictFiles["main.titan"].slice(diags[0].at.from, diags[0].at.to), 'import "gpu.cui"');

  // Sentinel cui.notes also triggers the conflict.
  const sentinelConflict = {
    "main.titan": 'local gc = import "gpu.cui"\n',
    "cui.notes": "draft notes",
  };
  const sDiags = detectProviderConflicts(sentinelConflict, "reached");
  assert.equal(sDiags.length, 1);
  assert.match(sDiags[0].message, /cui\.notes/);

  // Unreached file importing gpu.cui triggers in 'all' (check), not 'reached' (build).
  const unreachedConflict = {
    "main.titan": 'local gm = import "gpu.math"\nfunction main(_a: {string}): integer return 0 end\n',
    "cui.titan": "function custom(): integer return 1 end\n",
    "dead.titan": 'local gc = import "gpu.cui"\n',
  };
  assert.equal(detectProviderConflicts(unreachedConflict, "all").length, 1);
  assert.equal(detectProviderConflicts(unreachedConflict, "reached").length, 0);
});

await check("B6.4 closure-exact WebGL2 grant detection: gpu.math gets 0 WebGL2 grants; gpu & gpu.cui get WebGL2", () => {
  assert.equal(detectReachedGpuWebgl({
    "main.titan": 'local gm = import "gpu.math"\n',
  }, ["main"]), false);
  assert.equal(detectReachedGpuWebgl({
    "main.titan": 'local gm = import "gpu.math"\n',
    "unused.titan": 'local g = import "gpu"\n',
  }, ["main"]), false);
  assert.equal(detectReachedGpuWebgl({
    "main.titan": 'local g = import "gpu"\n',
  }, ["main"]), true);
  assert.equal(detectReachedGpuWebgl({
    "main.titan": 'local gc = import "gpu.cui"\n',
  }, ["main"]), true);
  // Folder module contributor importing gpu.cui triggers gpuWebgl when folder module is reached.
  assert.equal(detectReachedGpuWebgl({
    "main.titan": 'local ui = import "ui"\n',
    "ui/ui.titan": "function init(): integer return 0 end\n",
    "ui/viewport.titan": 'local gc = import "gpu.cui"\n',
  }, ["main", "ui"]), true);
  assert.equal(detectReachedCuiHud({
    "main.titan": 'local gc = import "gpu.cui"\n',
  }, ["main"]), false);
});

await check("manifest validation, cache scope, provider list, and gpu-capture prohibition", () => {
  assert.equal(isValidBuildProviders(undefined), true);
  assert.equal(isValidBuildProviders([]), true);
  assert.equal(isValidBuildProviders(["cui"]), true);
  assert.equal(isValidBuildProviders(["gpu"]), true);
  assert.equal(isValidBuildProviders(["gpu", "cui"]), true);
  assert.equal(isValidBuildProviders(["gpu", "gpu"]), false);
  assert.equal(isValidBuildProviders(["unknown"]), false);

  const valid = makeTestManifest({ includeGpu: true });
  validateManifestStructure(valid);
  const cuiOnly = makeTestManifest({ includeGpu: false });
  validateManifestStructure(cuiOnly);
  assert.notEqual(manifestCacheScope(valid), manifestCacheScope(cuiOnly));

  assert.throws(
    () => validateManifestStructure(makeTestManifest({ includeGpu: true, includeCapture: true })),
    /gpu-capture\.bindings\.mjs/,
  );
  assert.throws(
    () => validateManifestStructure(makeTestManifest({ includeGpu: true, extraGpuBindingKey: "capture" })),
    /unexpected binding key/,
  );
});

await check("verifyEmittedProviders accepts [gpu.a, cui.a, titan.a] and rejects stale/forged digests", () => {
  const manifest = makeTestManifest({ includeGpu: true });
  const sdkSha = manifest.sdkArchiveSha256;
  const plan = verifyEmittedProviders([
    { name: "gpu.a", archiveSha256: manifest.providers.gpu.archiveSha256 },
    { name: "cui.a", archiveSha256: manifest.providers.cui.archiveSha256 },
    { name: "titan.a", archiveSha256: sdkSha },
  ], sdkSha, manifest);
  assert.deepEqual(plan.orderedNames, ["gpu.a", "cui.a", "titan.a"]);
  assert.deepEqual(plan.extraIds, ["gpu", "cui"]);

  assert.throws(
    () => verifyEmittedProviders([
      { name: "gpu.a", archiveSha256: "f".repeat(64) },
      { name: "titan.a", archiveSha256: sdkSha },
    ], sdkSha, manifest),
    ToolchainError,
  );
});

await check("bundle export grants gpu-webgl ONLY when gpuWebgl=true, includes notices for gpu.a, never gpu-capture", async () => {
  const utf8 = new TextEncoder();
  const dummyImage = {
    mjs: "export default function create() {}\n",
    wasm: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
    trace: new Uint8Array([1, 2, 3]),
    map: "{}",
    companions: {},
    capabilities: { storage: null, process: false, threads: false },
  };
  let gpuBindingsCalls = 0;
  let gpuNoticesCalls = 0;
  let cuiBindingsCalls = 0;
  const sources = {
    three: async () => ({ module: utf8.encode(""), core: utf8.encode(""), license: utf8.encode("") }),
    notices: async () => utf8.encode("TITAN-NOTICE\n"),
    fixture: async () => new Uint8Array(0),
    cuiBindings: async () => {
      cuiBindingsCalls++;
      return {
        base: utf8.encode("export {};\n"),
        panel: utf8.encode("export {};\n"),
        webgl: utf8.encode("export {};\n"),
      };
    },
    cuiNotices: async () => utf8.encode("CUI-NOTICE\n"),
    gpuBindings: async () => {
      gpuBindingsCalls++;
      return { webgl: utf8.encode("export const gpuWebgl = true;\n") };
    },
    gpuNotices: async () => {
      gpuNoticesCalls++;
      return utf8.encode("GPU-NOTICE\n");
    },
  };

  // 1. gpu.math-only (`providers: ['gpu']`, `gpuWebgl: false`): includes GPU notices, ZERO gpu-webgl.bindings.mjs!
  const mathZipBlob = await buildBundle(
    { v: 1, previewMode: "console", files: { "main.titan": 'local gm = import "gpu.math"\n' } },
    dummyImage, sources, null, { providers: ["gpu"], gpuWebgl: false },
  );
  const mathZip = unzipSync(new Uint8Array(await mathZipBlob.arrayBuffer()));
  assert.equal(gpuBindingsCalls, 0);
  assert.equal(cuiBindingsCalls, 0);
  assert.equal(gpuNoticesCalls, 1);
  assert.equal("gpu/gpu-webgl.bindings.mjs" in mathZip, false);
  assert.equal("gpu/gpu-capture.bindings.mjs" in mathZip, false);
  assert.equal("cui/cui.bindings.mjs" in mathZip, false);
  assert.match(new TextDecoder().decode(mathZip["NOTICES.txt"]), /GPU-NOTICE/);
  assert.doesNotMatch(new TextDecoder().decode(mathZip["index.html"]), /gpu-webgl\.bindings\.mjs/);

  // 2. cui+gpu (`providers: ['gpu', 'cui']`, `gpuWebgl: true`): includes both CUI and gpu-webgl, never gpu-capture.
  const comboZipBlob = await buildBundle(
    { v: 1, previewMode: "cui", files: { "main.titan": 'local gc = import "gpu.cui"\n' } },
    dummyImage, sources, null, { providers: ["gpu", "cui"], gpuWebgl: true },
  );
  const comboZip = unzipSync(new Uint8Array(await comboZipBlob.arrayBuffer()));
  assert.equal(gpuBindingsCalls, 1);
  assert.equal(cuiBindingsCalls, 1);
  assert.equal("gpu/gpu-webgl.bindings.mjs" in comboZip, true);
  assert.equal("gpu/gpu-capture.bindings.mjs" in comboZip, false);
  assert.equal("cui/cui.bindings.mjs" in comboZip, true);
  assert.equal("cui/cui-panel.bindings.mjs" in comboZip, true);
  assert.equal("cui/cui-webgl.bindings.mjs" in comboZip, true);
  const comboHtml = new TextDecoder().decode(comboZip["index.html"]);
  assert.match(comboHtml, /cui\/cui-webgl\.bindings\.mjs/);
  assert.match(comboHtml, /gpu\/gpu-webgl\.bindings\.mjs/);
  assert.match(new TextDecoder().decode(comboZip["NOTICES.txt"]), /CUI-NOTICE[\s\S]*GPU-NOTICE/);
});

// ---------------------------------------------------------------------------
// Phase 2 (optional): Real packed validation bundle (`titanc.wasm` + `Toolchain`)

if (options.assets) {
  const staged = path.resolve(options.assets);
  const manifest = JSON.parse(fs.readFileSync(path.join(staged, "playground-assets.json"), "utf8"));
  validateManifestStructure(manifest);
  const versionDir = path.join(staged, manifest.version);
  const rows = new Map(manifest.assets.map((row) => [row.path, row]));
  const decodedCache = new Map();
  const lookups = [];
  const readAsset = (name) => {
    lookups.push(name);
    if (!decodedCache.has(name)) {
      const row = rows.get(name);
      if (!row) throw new Error(`missing asset ${name}`);
      const phys = row.encoding === "gzip" ? `${row.path}.gz` : row.path;
      const wire = new Uint8Array(fs.readFileSync(path.join(versionDir, phys)));
      const raw = row.encoding === "gzip" ? new Uint8Array(zlib.gunzipSync(wire)) : wire;
      decodedCache.set(name, raw);
    }
    return decodedCache.get(name);
  };
  const assetSource = {
    version: manifest.version,
    manifest,
    bytes: async (name) => readAsset(name),
    wasmModule: async (name) => WebAssembly.compile(readAsset(name)),
    importModule: async (name) => import(pathToFileURL(path.join(versionDir, name)).href),
  };

  const tier1 = await loadTier1Assets(assetSource);
  const toolchain = await Toolchain.open(assetSource);
  const catalogs = new Map();
  const getCatalog = async (id) => {
    if (!catalogs.has(id)) catalogs.set(id, await loadProviderCatalog(assetSource, id));
    return catalogs.get(id);
  };
  const openCompilers = new Map();
  const PROFILE_IDS = { base: [], cui: ["cui"], gpu: ["gpu"], "cui+gpu": ["cui", "gpu"] };
  const compilerFor = async (profile) => {
    if (!openCompilers.has(profile)) {
      const provs = await Promise.all(PROFILE_IDS[profile].map((id) => getCatalog(id)));
      openCompilers.set(profile, await openCompiler(assetSource, { tier1, ...(provs.length ? { providers: provs } : {}) }));
    }
    return openCompilers.get(profile);
  };
  const builder = new Builder(compilerFor, manifestCacheScope(manifest), null, manifest);

  try {
    await check("real bundle: base project builds with 0 cui/gpu lookups", async () => {
      lookups.length = 0;
      const built = await builder.build({
        "main.titan": 'function main(_a: {string}): integer return 0 end\n',
      }, toolchain);
      assert.equal(built.providers, undefined);
      assert.equal(built.gpuWebgl, undefined);
      assert.deepEqual(lookups.filter((p) => p.startsWith("providers/")), []);
    });

    await check("real bundle: gpu.math-only links ONLY gpu.a (0 cui lookups) and gpuWebgl is unset", async () => {
      lookups.length = 0;
      const built = await builder.build({
        "main.titan": 'local gmath = import "gpu.math"\nfunction main(_a: {string}): integer\n  const v = gmath.vec3(1.0, 2.0, 3.0)\n  if v.x > 0.5 then return 0 end\n  return 1\nend\n',
      }, toolchain);
      assert.deepEqual(built.providers, ["gpu"]);
      assert.equal(built.gpuWebgl, undefined);
      assert.deepEqual(lookups.filter((p) => p.startsWith("providers/cui/")), []);
    });

    await check("real bundle: gpu-only (with gpu + gpu.math + gpu.mesh + gpu.batch) links ONLY gpu.a and sets gpuWebgl=true", async () => {
      lookups.length = 0;
      const built = await builder.build({
        "main.titan": `local gpu = import "gpu"
local gmath = import "gpu.math"
local mesh = import "gpu.mesh"
function main(_a: {string}): integer
  const s = mesh.uv_sphere(1.0, 8, 4)
  const v = gmath.vec3(1.0, 0.0, 0.0)
  const h = gpu.host_context()
  h:retire()
  if s.index_count > 0 and v.x > 0.5 then return 0 end
  return 1
end
`,
      }, toolchain);
      assert.deepEqual(built.providers, ["gpu"]);
      assert.equal(built.gpuWebgl, true);
      assert.deepEqual(lookups.filter((p) => p.startsWith("providers/cui/")), []);
    });

    await check("real bundle: local cui shadow + gpu-only opens ONLY gpu catalog (0 cui lookups, no shadow crash)", async () => {
      lookups.length = 0;
      // Project contains local cui.titan & cui.notes sentinel; main imports gpu.math (not cui).
      // Because analysisProfile/buildProfile opens ONLY `gpu` (never `cui`), playground.lua accepts
      // the local cui files cleanly and builds with providers=["gpu"] and 0 cui fetches.
      const shadowFiles = {
        "main.titan": 'local gmath = import "gpu.math"\nfunction main(_a: {string}): integer\n  const v = gmath.vec3(1.0, 2.0, 3.0)\n  if v.y > 1.0 then return 0 end\n  return 1\nend\n',
        "cui.titan": "function magic(): integer return 42 end\n",
        "cui.notes": "local notes sentinel",
      };
      const gpuCompiler = await compilerFor(analysisProfile(shadowFiles));
      const diags = await gpuCompiler.check({
        "main.titan": shadowFiles["main.titan"],
        "cui.titan": shadowFiles["cui.titan"],
        "cui.notes": "",
      });
      assert.equal(diags.filter((d) => d.severity === "error").length, 0);
      const built = await builder.build(shadowFiles, toolchain);
      assert.deepEqual(built.providers, ["gpu"]);
      assert.equal(built.gpuWebgl, undefined);
      assert.deepEqual(lookups.filter((p) => p.startsWith("providers/cui/")), []);

      // When main ALSO imports the local cui.titan alongside gpu.a, Titan 0.7.0's finalize check
      // cleanly reports a DiagnosticsError (since gpu.a carries gpu.cui's dynamic binding to cui.a)
      // without ever loading the cui provider or crashing on package shadow.
      lookups.length = 0;
      await assert.rejects(
        () => builder.build({
          "main.titan": 'local c = import "cui"\nlocal gmath = import "gpu.math"\nfunction main(_a: {string}): integer\n  const v = gmath.vec3(1.0, 2.0, 3.0)\n  if c.magic() == 42 and v.y > 1.0 then return 0 end\n  return 1\nend\n',
          "cui.titan": "function magic(): integer return 42 end\n",
        }, toolchain),
        (err) => err instanceof DiagnosticsError &&
          err.diagnostics.some((d) => /producer-chosen dynamic identity/.test(d.message)),
      );
      assert.deepEqual(lookups.filter((p) => p.startsWith("providers/cui/")), []);
    });
    await check("real bundle: local cui shadow + import \"gpu.cui\" fails closed with clear B6.4 DiagnosticsError", async () => {
      await assert.rejects(
        () => builder.build({
          "main.titan": 'local gc = import "gpu.cui"\nfunction main(_a: {string}): integer return 0 end\n',
          "cui.titan": "function custom(): integer return 1 end\n",
        }, toolchain),
        (err) => err instanceof DiagnosticsError &&
          err.diagnostics.length === 1 &&
          /cannot import "gpu\.cui".*cui\.titan/.test(err.diagnostics[0].message),
      );
    });

    await check("real bundle: local gpu shadow + cui compiles and links ONLY cui.a (0 gpu lookups)", async () => {
      lookups.length = 0;
      const built = await builder.build({
        "main.titan": 'local cui = import "cui"\nlocal g = import "gpu"\nfunction main(_a: {string}): integer\n  const _c = cui.rgb(0x112233)\n  if g.answer() == 9 then return 0 end\n  return 1\nend\n',
        "gpu.titan": "function answer(): integer return 9 end\n",
      }, toolchain);
      assert.deepEqual(built.providers, ["cui"]);
      assert.equal(built.gpuWebgl, undefined);
      assert.deepEqual(lookups.filter((p) => p.startsWith("providers/gpu/")), []);
    });

    await check("real bundle: import \"gpu.cui\" alone AND reordered cui/gpu imports link [gpu, cui] + gpuWebgl=true", async () => {
      const onlyGpuCui = await builder.build({
        "main.titan": 'local gc = import "gpu.cui"\nfunction main(_a: {string}): integer\n  local h: gc.Host? = nil\n  if h == nil then return 0 end\n  return 1\nend\n',
      }, toolchain);
      assert.deepEqual(onlyGpuCui.providers, ["gpu", "cui"]);
      assert.equal(onlyGpuCui.gpuWebgl, true);

      const cuiBeforeGpu = await builder.build({
        "main.titan": 'local cui = import "cui"\nlocal g = import "gpu"\nfunction main(_a: {string}): integer\n  const _c = cui.rgb(0x010203)\n  const h = g.host_context()\n  h:retire()\n  return 0\nend\n',
      }, toolchain);
      const gpuBeforeCui = await builder.build({
        "main.titan": 'local g = import "gpu"\nlocal cui = import "cui"\nfunction main(_a: {string}): integer\n  const _c = cui.rgb(0x010203)\n  const h = g.host_context()\n  h:retire()\n  return 0\nend\n',
      }, toolchain);
      assert.deepEqual(cuiBeforeGpu.providers, ["gpu", "cui"]);
      assert.deepEqual(gpuBeforeCui.providers, ["gpu", "cui"]);
      assert.equal(cuiBeforeGpu.gpuWebgl, true);
      assert.equal(gpuBeforeCui.gpuWebgl, true);
    });

    await check("real bundle: stale/tampered gpu.lock.json fails closed independently of cui.lock.json", async () => {
      const staleGpuLock = JSON.parse(new TextDecoder().decode(readAsset("providers/gpu/gpu.lock.json")));
      staleGpuLock.lock.archive_sha256 = "0".repeat(64);
      const staleBytes = new TextEncoder().encode(JSON.stringify(staleGpuLock));
      const evicted = [];
      const tamperedSource = {
        ...assetSource,
        bytes: async (name) => (name === "providers/gpu/gpu.lock.json" ? staleBytes : readAsset(name)),
        evict: async (name) => { evicted.push(name); },
      };
      // CUI catalog still authenticates cleanly; stale GPU lock fails closed and evicts ONLY gpu.lock.json.
      const okCui = await loadProviderCatalog(tamperedSource, "cui");
      assert.equal(okCui.lock.name, "cui.a");
      await assert.rejects(() => loadProviderCatalog(tamperedSource, "gpu"), ToolchainError);
      assert.deepEqual(evicted, ["providers/gpu/gpu.lock.json"]);

      // Also test stale abi_key accepted by openCompiler shape check but rejected inside titanc.wasm.
      const wrongAbiLock = JSON.parse(new TextDecoder().decode(readAsset("providers/gpu/gpu.lock.json")));
      wrongAbiLock.lock.abi_key = "0".repeat(64);
      await assert.rejects(
        () => openCompiler(assetSource, {
          tier1,
          providers: [{ lock: wrongAbiLock.lock, catalog: readAsset("providers/gpu/gpu_catalog.bin") }],
        }),
        /abi_key|does not match/i,
      );
    });
  } finally {
    for (const c of openCompilers.values()) c.dispose();
  }
}

console.log(`multi-provider.check: ${results.length} checks passed`);
