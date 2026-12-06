// Client-side "Download" bundle: the exact image the playground built, a small
// host page with the same binding contract as the preview frame, the editable
// `bindings.js` with the vendored Three graph it may import, the notices of
// everything the image redistributes, any `/play/data/` fixture the sources
// name, and the project's source snapshot under `project/`.

import { zipSync, type Zippable } from 'fflate';
import type { GeneratedBindings, Image, Project } from '../types.ts';
import bindingsContractSource from './bindings-contract.js?raw';
import { hasDtsFiles, isValidGeneratedBindings, projectProblem } from './paths.ts';
import virtualProcessSource from './virtual-process.js?raw';
import virtualProcessPolicySource from './virtual-process-policy.js?raw';
export interface BundleSources {
  /** Verified vendored Three files; every project with bindings.js ships them. */
  three(): Promise<{ module: Uint8Array; core: Uint8Array; license: Uint8Array }>;
  /** Verified notices for the Titan runtime, standard library and C libraries in every image. */
  notices(): Promise<Uint8Array>;
  /** A same-site `/play/data/<name>` fixture. */
  fixture(name: string): Promise<Uint8Array>;
}

const FIXTURE = /["']\/play\/data\/([A-Za-z0-9._-]+)["']/g;
const ZIP_TIME = new Date('2026-01-01T00:00:00Z');
const PREVIEW_MODES = ['console', 'canvas2d', 'dom', 'three'];
const THREAD_HEADERS = '/*\n  Cross-Origin-Opener-Policy: same-origin\n  Cross-Origin-Embedder-Policy: require-corp\n';

function hostPage(
  project: Project,
  hasCustomBindings: boolean,
  hasGeneratedBindings: boolean,
  needsThree: boolean,
  hasProcess: boolean,
): string {
  const importMap = needsThree ?
    '\n<script type="importmap">{"imports":{"three":"./vendor/three.module.js"}}</script>' : '';
  const processImport = hasProcess ? '\nimport { createProcessRegistry } from "./virtual-process-policy.js";' : '';
  const processSetup = hasProcess ? `\nconst processes = createProcessRegistry({
  moduleUrl: new URL("./virtual-process.js", import.meta.url).href,
  createWorker: () => new Worker(new URL("./app.mjs#titan-os-process", import.meta.url), { type: "module" }),
});` : '';
  const processOption = hasProcess ? '\n  processes,' : '';
  const isInteractive = project.previewMode !== 'console' || hasCustomBindings;
  const needsBindingsHelper = hasCustomBindings || hasGeneratedBindings;
  const helperScript = needsBindingsHelper
    ? `\n${bindingsContractSource.replace(/^export function resolveHostBindings/m, 'function resolveHostBindings').trim()}\n`
    : '';
  const genLoad = hasGeneratedBindings ? 'await import("./generated.bindings.mjs")' : 'null';
  const customLoad = hasCustomBindings ? 'await import("./bindings.js")' : 'null';
  const bindingsSetup = needsBindingsHelper
    ? `const { bindings, reflection } = resolveHostBindings(${genLoad}, ${customLoad}, host);`
    : `const bindings = {};\nconst reflection = undefined;`;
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
#output { margin: 0; padding: 0.75rem; white-space: pre-wrap; }
</style>
</head>
<body>
<main id="stage" tabindex="0" aria-label="Program"></main>
<pre id="output" aria-live="polite"></pre>
<script type="module">
// Serve this folder over HTTP (browsers refuse ES modules from file:// URLs).
import create from "./app.mjs";${processImport}

const mode = ${JSON.stringify(project.previewMode)};
const stage = document.getElementById("stage");
const output = document.getElementById("output");
const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
const show = channel => chunk => { output.textContent += decoders[channel].decode(chunk, { stream: true }); };
const canvas = document.createElement("canvas");
canvas.width = 640;
canvas.height = 400;
if (mode === "canvas2d" || mode === "three") stage.append(canvas);
stage.addEventListener("pointerdown", () => stage.focus({ preventScroll: true }));
const controller = new AbortController();
const host = { root: stage, canvas, signal: controller.signal };${helperScript}${processSetup}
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
    directBlobBorrow: true,${processOption}
    requireTrace: true,
    env: { PLAYGROUND_ORIGIN: location.origin },
    stdout: show("stdout"),
    stderr: show("stderr"),
  });
  const result = await instance.run([]);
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
): Promise<Blob> {
  const problem = projectProblem(project.files) ??
    (PREVIEW_MODES.includes(project.previewMode) ? null : 'The project names an unknown preview mode.');
  if (problem) throw new Error(problem);
  const utf8 = new TextEncoder();
  const bindings = project.files['bindings.js'];
  const hasCustomBindings = bindings !== undefined;
  const requiresDts = hasDtsFiles(project.files);
  if (!isValidGeneratedBindings(generatedBindings, requiresDts)) {
    throw new Error('The build generatedBindings payload does not match the project .d.ts files.');
  }
  const hasGeneratedBindings = Boolean(generatedBindings?.combined);
  const needsThree = hasCustomBindings || (generatedBindings?.imports.includes('three') ?? false);
  const hasProcess = image.capabilities?.process === true;
  const files: Zippable = {
    'index.html': utf8.encode(hostPage(project, hasCustomBindings, hasGeneratedBindings, needsThree, hasProcess)),
    'app.mjs': utf8.encode(image.mjs),
    // Already compressed or high-entropy payloads are stored.
    'app.wasm': [image.wasm, { level: 0 }],
    'app.wasm.trace': [image.trace, { level: 0 }],
    'app.wasm.map': utf8.encode(image.map),
    'NOTICES.txt': await sources.notices(),
  };
  for (const [name, bytes] of Object.entries(image.companions ?? {})) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`unexpected companion filename ${JSON.stringify(name)}`);
    files[name] = name.endsWith('.wasm') ? [bytes, { level: 0 }] : bytes;
  }
  if (hasProcess) {
    files['virtual-process-policy.js'] = utf8.encode(virtualProcessPolicySource);
    files['virtual-process.js'] = utf8.encode(virtualProcessSource);
  }
  if (image.capabilities?.threads === true) {
    files['_headers'] = utf8.encode(THREAD_HEADERS);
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
