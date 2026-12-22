// Trusted bootstrap of the opaque preview frame (`sandbox="allow-scripts"`
// srcdoc), run as a classic script inside an IIFE after describe.js; never
// interpolated with project text. The parent hands over one private
// MessagePort; the project's `bindings.js`, the image module, the Wasm and
// trace bytes, and the verified Three graph arrive on it as data and are
// imported from this frame's own blob URLs. `error` messages are terminal
// (the parent then tears the run down); uncaught errors in the program's own
// JavaScript are forwarded as console errors and leave the preview running.
/* global describe, resolveHostBindings */

// Capture authentic browser primitives before any project module evaluates.
const NativeBlob = globalThis.Blob;
const NativeWorker = globalThis.Worker;
const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
const nativeRevokeObjectURL = URL.revokeObjectURL.bind(URL);
const nativeObjectKeys = Object.keys;

const stage = document.getElementById('stage');
let port = null;
let storagePort = null;
let storageToken = null;
let run = 0;
let instance = null;
let controller = null;
let closing = false;
const urls = [];

function send(message, transfer = []) {
  port?.postMessage({ run, ...message }, transfer);
}

function blob(data, type) {
  const url = nativeCreateObjectURL(new NativeBlob([data], { type }));
  urls.push(url);
  return url;
}

for (const level of ['log', 'info', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...values) => {
    original(...values);
    send({ type: 'console', level, text: describe(values) });
  };
}
addEventListener('error', event => send({ type: 'console', level: 'error',
  text: `Uncaught ${describe([event.error ?? event.message])}` }));
addEventListener('unhandledrejection', event =>
  send({ type: 'console', level: 'error', text: `Unhandled rejection: ${describe([event.reason])}` }));
addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.defaultPrevented) send({ type: 'stop-request' });
});

function installStorageWorkerShim(relayPort, token) {
  let activeToken = token;
  function ScopedWorker(url, options) {
    if (activeToken !== null && String(url) === activeToken) {
      activeToken = null;
      const proxy = {
        onmessage: null,
        onerror: null,
        postMessage(data, transfer) {
          relayPort.postMessage(data, transfer ?? []);
        },
        terminate() {
          try { relayPort.postMessage({ type: 'terminate' }); } catch { /* ignore */ }
          try { relayPort.close(); } catch { /* ignore */ }
        },
      };
      relayPort.onmessage = ev => {
        if (typeof proxy.onmessage === 'function') proxy.onmessage({ data: ev.data });
      };
      relayPort.onmessageerror = () => {
        if (typeof proxy.onerror === 'function') proxy.onerror({ message: 'storage relay message error' });
      };
      return proxy;
    }
    return new NativeWorker(url, options);
  }
  if (typeof NativeWorker === 'function') ScopedWorker.prototype = NativeWorker.prototype;
  Object.defineProperty(globalThis, 'Worker', { value: ScopedWorker, writable: false, configurable: false });
}

addEventListener('message', function accept(event) {
  const data = event.data;
  if (port || event.source !== parent || data?.type !== 'titan-playground:port' || !event.ports[0] ||
      !Number.isSafeInteger(data.run)) return;
  removeEventListener('message', accept);
  port = event.ports[0];
  run = data.run;
  if (event.ports[1] && typeof data.storageToken === 'string' && data.storageToken.length > 0) {
    storagePort = event.ports[1];
    storageToken = data.storageToken;
    installStorageWorkerShim(storagePort, storageToken);
  }
  port.onmessage = message => {
    if (message.data?.type === 'start') start(message.data);
    else if (message.data?.type === 'style') applyStyle(message.data.style);
    else if (message.data?.type === 'close') close();
  };
});
parent.postMessage({ type: 'titan-playground:ready' }, '*');

function titanFailure(error) {
  if (!(error instanceof Error) || !(error.bytes instanceof Uint8Array)) return null;
  return { type: 'result', kind: 'failed', status: typeof error.status === 'number' ? error.status : 1,
    bytes: error.bytes, trace: error.trace instanceof Uint8Array ? error.trace : new Uint8Array(0) };
}

// The parent's inherited presentation (color, background, font, color
// scheme): applied at start and again whenever the page's theme changes.
function applyStyle(style) {
  for (const [name, value] of Object.entries(style)) document.documentElement.style.setProperty(name, value);
}

async function start(message) {
  if (controller) return;
  controller = new AbortController();
  applyStyle(message.style);
  const isCui = Boolean(message.cuiBindings);
  const canvas = document.createElement('canvas');
  let textarea = null;
  let hudTarget = null;
  if (isCui) {
    document.documentElement.classList.add('pg-cui');
    document.body.classList.add('pg-cui');
    stage.append(canvas);
    textarea = document.createElement('textarea');
    textarea.className = 'pg-cui-ime';
    textarea.setAttribute('aria-hidden', 'true');
    textarea.autocomplete = 'off';
    textarea.autocapitalize = 'off';
    textarea.spellcheck = false;
    stage.append(textarea);
    if (message.cuiBindings.hud) {
      hudTarget = document.createElement('div');
      hudTarget.id = 'hud-target';
      hudTarget.tabIndex = 0;
      hudTarget.setAttribute('aria-label', 'HUD controls');
      stage.append(hudTarget);
    }
  } else {
    canvas.width = 640;
    canvas.height = 400;
    if (message.mode === 'canvas2d' || message.mode === 'three') stage.append(canvas);
    stage.addEventListener('pointerdown', () => stage.focus({ preventScroll: true }));
  }
  const host = {
    root: stage,
    canvas,
    ...(textarea ? { textarea } : {}),
    ...(hudTarget ? { hudTarget } : {}),
    signal: controller.signal,
  };

  // Bare `three` resolves to frame-local copies of the verified vendored pair;
  // the module's only relative specifier is the core module (the packer checks
  // this), so point it at the core's blob URL. A classic bootstrap may still
  // add the import map here, because no module has loaded in this frame yet.
  if (message.three) {
    const core = blob(message.three.core, 'text/javascript');
    const module = blob(message.three.module.replaceAll("'./three.core.js'", JSON.stringify(core)), 'text/javascript');
    const map = document.createElement('script');
    map.type = 'importmap';
    map.textContent = JSON.stringify({ imports: { three: module } });
    document.head.append(map);
  }

  // Import the trusted image module BEFORE evaluating generated or custom
  // project bindings so `titan-browser.mjs` captures the authentic native
  // `globalThis.Blob` before any project JS executes (W3P-1).
  const wasm = blob(message.wasm, 'application/wasm');
  const trace = blob(message.trace, 'application/octet-stream');
  let create;
  try {
    const imageMod = await import(blob(message.mjs, 'text/javascript'));
    create = imageMod.default;
    if (typeof create !== 'function') {
      send({ type: 'error', message: 'image module did not export default create()' });
      return;
    }
  } catch (error) {
    send({ type: 'error', message: `image module: ${describe([error])}` });
    return;
  }

  const providerMods = [];
  let hasWebglMod = false;
  let hasHudMod = false;
  let hasGpuWebglMod = false;
  if (isCui) {
    try {
      providerMods.push(await import(blob(message.cuiBindings.base, 'text/javascript')));
      providerMods.push(await import(blob(message.cuiBindings.panel, 'text/javascript')));
      if (typeof message.cuiBindings.webgl === 'string' && typeof WebGL2RenderingContext === 'function') {
        providerMods.push(await import(blob(message.cuiBindings.webgl, 'text/javascript')));
        hasWebglMod = true;
      }
      if (typeof message.cuiBindings.hud === 'string') {
        providerMods.push(await import(blob(message.cuiBindings.hud, 'text/javascript')));
        hasHudMod = true;
      }
    } catch (error) {
      send({ type: 'error', message: `CUI bindings: ${describe([error])}` });
      return;
    }
  }
  if (message.gpuBindings && typeof message.gpuBindings.webgl === 'string' &&
      typeof WebGL2RenderingContext === 'function') {
    try {
      providerMods.push(await import(blob(message.gpuBindings.webgl, 'text/javascript')));
      hasGpuWebglMod = true;
    } catch (error) {
      send({ type: 'error', message: `GPU bindings: ${describe([error])}` });
      return;
    }
  }
  let genMod = null;
  if (typeof message.generatedBindings === 'string') {
    try {
      genMod = await import(blob(message.generatedBindings, 'text/javascript'));
    } catch (error) {
      send({ type: 'error', message: `generated bindings: ${describe([error])}` });
      return;
    }
  }
  let customMod = null;
  if (typeof message.bindings === 'string') {
    try {
      customMod = await import(blob(message.bindings, 'text/javascript'));
    } catch (error) {
      send({ type: 'error', message: `bindings.js: ${describe([error])}` });
      return;
    }
  }
  let bindings = {};
  let reflection;
  try {
    const providerRoots = isCui ? { canvas, textarea, ...(hudTarget ? { hudtarget: hudTarget } : {}) } : {};
    const resolved = resolveHostBindings(genMod, customMod, host, providerMods, providerRoots);
    bindings = resolved.bindings;
    reflection = resolved.reflection;
    const customKeys = nativeObjectKeys(bindings).filter(name => !name.startsWith('__dts_'));
    const labels = [];
    if (isCui) {
      labels.push(hasWebglMod ? 'cui (WebGL2 bindings)' : 'cui (Canvas 2D)');
      if (hasHudMod) labels.push('cui-hud');
    }
    if (hasGpuWebglMod) labels.push('gpu (WebGL2 bindings)');
    labels.push(...customKeys);
    if (labels.length === 0 && resolved.hasGenerated) labels.push('generated (.d.ts)');
    if (labels.length > 0) send({ type: 'bindings', names: labels });
  } catch (error) {
    send({ type: 'error', message: describe([error]) });
    return;
  }

  let stdin = message.stdin ?? null;
  if (closing) return;
  try {
    instance = create({
      bindings,
      ...(reflection !== undefined ? { reflection } : {}),
      directBlobBorrow: true,
      requireTrace: true,
      env: message.env,
      locateFile: name => {
        if (name.endsWith('.wasm.trace.gz')) return trace;
        if (storageToken !== null && name.endsWith('.worker.mjs')) return storageToken;
        if (storageToken !== null && name.endsWith('.sqlite3.wasm')) return `${storageToken}#sqlite`;
        return wasm;
      },
      stdout: bytes => send({ type: 'stream', channel: 'stdout', bytes }),
      stderr: bytes => send({ type: 'stream', channel: 'stderr', bytes }),
      ...(message.stdin ? { stdin: () => { const chunk = stdin; stdin = null; return chunk; } } : {}),
      onNotificationError: ({ kind, error }) => send({ type: 'console', level: 'error', text: `${kind}: ${describe([error])}` }),
      onEngineFailure: ({ kind, cause }) => send({ type: 'error', message: `engine ${kind}: ${describe([cause])}` }),
    });
    await instance.initialize();
    if (closing) return;
    send({ type: 'ready' });
    const result = await instance.run([]);
    if (!closing) {
      send({ type: 'result', kind: result.kind, status: result.status,
        bytes: result.bytes ?? new Uint8Array(0), trace: result.trace ?? new Uint8Array(0) });
    }
  } catch (error) {
    if (!closing) {
      send(titanFailure(error) ?? { type: 'error', message: describe([error]) });
    }
  }
}

// Graceful close: JS teardown first (host.signal), then the instance's own
// disposal (finalizers, pinned callables, output flush), then the blob URLs.
async function close() {
  closing = true;
  controller?.abort();
  let disposeError = null;
  try {
    await instance?.dispose();
  } catch (error) {
    disposeError = error;
  }
  for (const url of urls) nativeRevokeObjectURL(url);
  if (disposeError !== null) {
    send({ type: 'error', message: `dispose: ${describe([disposeError])}` });
  } else {
    send({ type: 'closed' });
  }
  port.close();
}
