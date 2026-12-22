// Client-side "Download" bundle: the exact image the playground built, a small
// host page with the same binding contract as the preview frame, the editable
// `bindings.js` with the vendored Three graph it may import, the notices of
// everything the image redistributes, any `/play/data/` fixture the sources
// name, and the project's source snapshot under `project/`.

import { zipSync, type Zippable } from 'fflate';
import type { GeneratedBindings, Image, Project, ProviderId } from '../types.ts';
import bindingsContractSource from './bindings-contract.js?raw';
import {
  hasDtsFiles, isPreviewMode, isValidBuildProviders, isValidBundleStorage, isValidGeneratedBindings, projectProblem,
} from './paths.ts';
import virtualProcessSource from './virtual-process.js?raw';
import virtualProcessPolicySource from './virtual-process-policy.js?raw';

export interface BundleCuiBindings {
  base: Uint8Array;
  panel: Uint8Array;
  webgl: Uint8Array;
  hud?: Uint8Array;
}

export interface BundleGpuBindings {
  webgl: Uint8Array;
}

export interface BundleSources {
  /** Verified vendored Three files; every project with bindings.js ships them. */
  three(): Promise<{ module: Uint8Array; core: Uint8Array; license: Uint8Array }>;
  /** Verified notices for the Titan runtime, standard library and C libraries in every image. */
  notices(): Promise<Uint8Array>;
  /** A same-site `/play/data/<name>` fixture. */
  fixture(name: string): Promise<Uint8Array>;
  /** Verified CUI provider generated bindings; fetched lazily ONLY when the build links `cui.a`. */
  cuiBindings?(options: { includeHud: boolean }): Promise<BundleCuiBindings>;
  /** Verified CUI third-party notices; fetched lazily ONLY when the build links `cui.a`. */
  cuiNotices?(): Promise<Uint8Array>;
  /** Verified GPU WebGL2 bindings; fetched lazily ONLY when the build reaches `gpu` / `gpu.cui`. */
  gpuBindings?(): Promise<BundleGpuBindings>;
  /** Verified GPU third-party notices; fetched lazily ONLY when the build links `gpu.a`. */
  gpuNotices?(): Promise<Uint8Array>;
}

export interface BundleOptions {
  providers?: readonly ProviderId[];
  cuiHud?: boolean;
  gpuWebgl?: boolean;
}
const FIXTURE = /["']\/play\/data\/([A-Za-z0-9._-]+)["']/g;
const ZIP_TIME = new Date('2026-01-01T00:00:00Z');
const ISOLATION_HEADERS = '/*\n  Cross-Origin-Opener-Policy: same-origin\n  Cross-Origin-Embedder-Policy: require-corp\n';
function hostPage(
  project: Project,
  hasCustomBindings: boolean,
  hasGeneratedBindings: boolean,
  needsThree: boolean,
  hasProcess: boolean,
  hasCui: boolean,
  hasCuiHud: boolean,
  hasGpuWebgl: boolean,
  useBundleStorage: boolean,
): string {
  const importMap = needsThree ?
    '\n<script type="importmap">{"imports":{"three":"./vendor/three.module.js"}}</script>' : '';
  const processImport = hasProcess ? '\nimport { createProcessRegistry } from "./virtual-process-policy.js";' : '';
  const processSetup = hasProcess ? `\nconst processes = createProcessRegistry({
  moduleUrl: new URL("./virtual-process.js", import.meta.url).href,
  createWorker: () => new Worker(new URL("./app.mjs#titan-os-process", import.meta.url), { type: "module" }),
});` : '';
  const processOption = hasProcess ? '\n    processes,' : '';
  const vfsOption = useBundleStorage && project.bundleStorage
    ? `\n    vfs: { mounts: { ${JSON.stringify(project.bundleStorage.mountPath)}: { backend: "opfs", directory: ${JSON.stringify(project.bundleStorage.directory)} } } },`
    : '';
  const runArgs = useBundleStorage && project.bundleStorage ? JSON.stringify(project.bundleStorage.args) : '[]';
  const isInteractive = hasCui || project.previewMode !== 'console' || hasCustomBindings;
  const hasProviderBindings = hasCui || hasGpuWebgl;
  const needsBindingsHelper = hasProviderBindings || hasCustomBindings || hasGeneratedBindings;
  const helperScript = needsBindingsHelper
    ? `\n${bindingsContractSource.replace(/^export function resolveHostBindings/m, 'function resolveHostBindings').trim()}\n`
    : '';
  const genLoad = hasGeneratedBindings ? 'await import("./generated.bindings.mjs")' : 'null';
  const customLoad = hasCustomBindings ? 'await import("./bindings.js")' : 'null';
  const providerLoadLines: string[] = [];
  if (hasProviderBindings) {
    providerLoadLines.push('const providerMods = [];');
    if (hasCui) {
      providerLoadLines.push('providerMods.push(await import("./cui/cui.bindings.mjs"));');
      providerLoadLines.push('providerMods.push(await import("./cui/cui-panel.bindings.mjs"));');
      providerLoadLines.push('if (typeof globalThis.WebGL2RenderingContext === "function") {');
      providerLoadLines.push('  providerMods.push(await import("./cui/cui-webgl.bindings.mjs"));');
      providerLoadLines.push('}');
      if (hasCuiHud) providerLoadLines.push('providerMods.push(await import("./cui/cui-hud.bindings.mjs"));');
    }
    if (hasGpuWebgl) {
      providerLoadLines.push('if (typeof globalThis.WebGL2RenderingContext === "function") {');
      providerLoadLines.push('  providerMods.push(await import("./gpu/gpu-webgl.bindings.mjs"));');
      providerLoadLines.push('}');
    }
    providerLoadLines.push(
      hasCui
        ? `const providerRoots = { canvas, textarea${hasCuiHud ? ', hudtarget: hudTarget' : ''} };`
        : 'const providerRoots = {};',
    );
  }
  const providerLoadSetup = providerLoadLines.join('\n  ');
  const bindingsSetup = needsBindingsHelper
    ? `${providerLoadSetup}${providerLoadSetup ? '\n  ' : ''}const { bindings, reflection } = resolveHostBindings(${genLoad}, ${customLoad}, host${hasProviderBindings ? ', providerMods, providerRoots' : ''});`
    : `const bindings = {};\n  const reflection = undefined;`;
  const cuiStyles = hasCui ? `\nhtml, body { height: 100%; overflow: hidden; }
#stage { position: relative; width: 100%; height: 100%; padding: 0; gap: 0; overflow: hidden; }
#stage > canvas { display: block; width: 100%; height: 100%; aspect-ratio: auto; touch-action: none; }
.pg-cui-ime { position: absolute; left: 0; top: 0; width: 1px; height: 1px; opacity: 0; border: 0; padding: 0; margin: 0; resize: none; pointer-events: none; overflow: hidden; }
#hud-target { position: absolute; left: 0; top: 0; width: 320px; height: 100%; z-index: 1; outline: none; touch-action: none; }
#output:empty { display: none; }` : '';
  const stageSetup = hasCui ? `stage.append(canvas);
const textarea = document.createElement("textarea");
textarea.className = "pg-cui-ime";
textarea.setAttribute("aria-hidden", "true");
textarea.autocomplete = "off";
textarea.autocapitalize = "off";
textarea.spellcheck = false;
stage.append(textarea);${hasCuiHud ? `
const hudTarget = document.createElement("div");
hudTarget.id = "hud-target";
hudTarget.tabIndex = 0;
hudTarget.setAttribute("aria-label", "HUD controls");
stage.append(hudTarget);` : ''}
const controller = new AbortController();
const host = { root: stage, canvas, textarea${hasCuiHud ? ', hudTarget' : ''}, signal: controller.signal };` : `canvas.width = 640;
canvas.height = 400;
if (mode === "canvas2d" || mode === "three") stage.append(canvas);
stage.addEventListener("pointerdown", () => stage.focus({ preventScroll: true }));
const controller = new AbortController();
const host = { root: stage, canvas, signal: controller.signal };`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Titan program</title>${importMap}
<style>
body { margin: 0; font: 15px/1.5 system-ui, sans-serif; color-scheme: light dark; }
#stage { display: flex; flex-direction: column; gap: 0.75rem; padding: 0.75rem; outline: none; }
#stage > canvas { display: block; width: 100%; height: auto; aspect-ratio: 16 / 10; touch-action: none; }
#output { margin: 0; padding: 0.75rem; white-space: pre-wrap; }${cuiStyles}
</style>
</head>
<body>
<main id="stage" tabindex="0" aria-label="Program"></main>
<pre id="output" aria-live="polite"></pre>
<script type="module">
// Serve this folder over HTTP (browsers refuse ES modules from file:// URLs).
import create from "./app.mjs";${processImport}

const mode = ${JSON.stringify(hasCui ? 'cui' : project.previewMode)};
const stage = document.getElementById("stage");
const output = document.getElementById("output");
const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
const show = channel => chunk => { output.textContent += decoders[channel].decode(chunk, { stream: true }); };
const canvas = document.createElement("canvas");
${stageSetup}${helperScript}${processSetup}
let instance = null;
let closed = false;
const shutdown = () => {
  if (closed) return;
  closed = true;
  controller.abort();
  return instance ? instance.dispose() : undefined;
};
${isInteractive ? 'window.addEventListener("pagehide", () => { void shutdown(); });' : ''}
try {
  ${bindingsSetup}
  instance = create({
    bindings,
    ...(reflection !== undefined ? { reflection } : {}),
    directBlobBorrow: true,${processOption}${vfsOption}
    requireTrace: true,
    env: { PLAYGROUND_ORIGIN: location.origin },
    stdout: show("stdout"),
    stderr: show("stderr"),
  });
  const result = await instance.run(${runArgs});
  output.textContent += \`(\${result.kind}, status \${result.status})\\n\`;
${isInteractive ? '  if (result.kind !== "returned") await shutdown();' : ''}
} catch (error) {
  output.textContent += \`\${error}\\n\`;
  ${isInteractive ? 'await shutdown();' : ''}
}${isInteractive ? '' : ' finally {\n  await shutdown();\n}'}
</script>
</body>
</html>
`;
}

export async function buildBundle(
  project: Project,
  image: Image,
  sources: BundleSources,
  generatedBindings: GeneratedBindings | null = null,
  options: BundleOptions = {},
): Promise<Blob> {
  const problem = projectProblem(project.files) ??
    (isPreviewMode(project.previewMode) ? null : 'The project names an unknown preview mode.');
  if (problem) throw new Error(problem);
  if (options.providers !== undefined && !isValidBuildProviders([...options.providers])) {
    throw new Error('The build providers list is invalid.');
  }
  if (project.bundleStorage !== undefined && !isValidBundleStorage(project.bundleStorage)) {
    throw new Error('The project bundleStorage profile is invalid.');
  }
  const utf8 = new TextEncoder();
  const bindings = project.files['bindings.js'];
  const hasCustomBindings = bindings !== undefined;
  const requiresDts = hasDtsFiles(project.files);
  if (!isValidGeneratedBindings(generatedBindings, requiresDts)) {
    throw new Error('The build generatedBindings payload does not match the project .d.ts files.');
  }
  const hasGeneratedBindings = Boolean(generatedBindings?.combined);
  const hasCui = options.providers?.includes('cui') === true;
  const hasCuiHud = hasCui && options.cuiHud === true;
  const hasGpu = options.providers?.includes('gpu') === true;
  const hasGpuWebgl = hasGpu && options.gpuWebgl === true;
  const useBundleStorage = Boolean(project.bundleStorage) && image.capabilities?.storage === 'sql';
  const needsThree = hasCustomBindings || (generatedBindings?.imports.includes('three') ?? false);
  const hasProcess = image.capabilities?.process === true;

  const appendNotice = (base: Uint8Array, extra: Uint8Array): Uint8Array => {
    const combined = new Uint8Array(base.length + 1 + extra.length);
    combined.set(base, 0);
    combined[base.length] = 10;
    combined.set(extra, base.length + 1);
    return combined;
  };

  let noticesBytes = await sources.notices();
  let cuiBindings: BundleCuiBindings | null = null;
  if (hasCui) {
    if (!sources.cuiBindings || !sources.cuiNotices) {
      throw new Error('CUI bundle export requires cuiBindings and cuiNotices sources.');
    }
    const [loadedCui, cuiNotices] = await Promise.all([
      sources.cuiBindings({ includeHud: hasCuiHud }),
      sources.cuiNotices(),
    ]);
    cuiBindings = loadedCui;
    noticesBytes = appendNotice(noticesBytes, cuiNotices);
  }
  let gpuBindings: BundleGpuBindings | null = null;
  if (hasGpu) {
    if (!sources.gpuNotices) {
      throw new Error('GPU bundle export requires gpuNotices source.');
    }
    if (hasGpuWebgl && !sources.gpuBindings) {
      throw new Error('GPU bundle export requires gpuBindings source.');
    }
    const [loadedGpu, gpuNotices] = await Promise.all([
      hasGpuWebgl ? sources.gpuBindings!() : Promise.resolve(null),
      sources.gpuNotices(),
    ]);
    gpuBindings = loadedGpu;
    noticesBytes = appendNotice(noticesBytes, gpuNotices);
  }

  const files: Zippable = {
    'index.html': utf8.encode(hostPage(
      project, hasCustomBindings, hasGeneratedBindings, needsThree, hasProcess, hasCui, hasCuiHud, hasGpuWebgl, useBundleStorage,
    )),
    'app.mjs': utf8.encode(image.mjs),
    // Already compressed or high-entropy payloads are stored.
    'app.wasm': [image.wasm, { level: 0 }],
    'app.wasm.trace.gz': [image.trace, { level: 0 }],
    'app.wasm.map': utf8.encode(image.map),
    'NOTICES.txt': noticesBytes,
  };
  for (const [name, bytes] of Object.entries(image.companions ?? {})) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`unexpected companion filename ${JSON.stringify(name)}`);
    files[name] = name.endsWith('.wasm') ? [bytes, { level: 0 }] : bytes;
  }
  if (hasCui && cuiBindings) {
    const cuiDir: Zippable = {
      'cui.bindings.mjs': cuiBindings.base,
      'cui-panel.bindings.mjs': cuiBindings.panel,
      'cui-webgl.bindings.mjs': cuiBindings.webgl,
    };
    if (hasCuiHud && cuiBindings.hud) cuiDir['cui-hud.bindings.mjs'] = cuiBindings.hud;
    files.cui = cuiDir;
  }
  if (hasGpuWebgl && gpuBindings) {
    files.gpu = {
      'gpu-webgl.bindings.mjs': gpuBindings.webgl,
    };
  }
  if (hasProcess) {
    files['virtual-process-policy.js'] = utf8.encode(virtualProcessPolicySource);
    files['virtual-process.js'] = utf8.encode(virtualProcessSource);
  }
  if (image.capabilities?.threads === true || useBundleStorage) {
    files['_headers'] = utf8.encode(ISOLATION_HEADERS);
  }
  if (hasGeneratedBindings && generatedBindings) {
    files['generated.bindings.mjs'] = utf8.encode(generatedBindings.combined);
  }
  if (bindings !== undefined) {
    files['bindings.js'] = utf8.encode(bindings);
  }
  if (needsThree) {
    const three = await sources.three();
    files.vendor = { 'three.module.js': three.module, 'three.core.js': three.core, 'three.LICENSE.txt': three.license };
  }
  const fixtures = new Set<string>();
  for (const [path, text] of Object.entries(project.files)) {
    if (path.endsWith('.titan')) for (const match of text.matchAll(FIXTURE)) fixtures.add(match[1]);
  }
  if (fixtures.size > 0) {
    const data: Zippable = {};
    for (const name of [...fixtures].sort()) data[name] = await sources.fixture(name);
    files.play = { data };
  }
  const projectFiles: Zippable = {};
  for (const [path, text] of Object.entries(project.files)) projectFiles[path] = utf8.encode(text);
  files.project = projectFiles;
  const zip = zipSync(files, { level: 6, mtime: ZIP_TIME });
  return new Blob([zip as Uint8Array<ArrayBuffer>], { type: 'application/zip' });
}
