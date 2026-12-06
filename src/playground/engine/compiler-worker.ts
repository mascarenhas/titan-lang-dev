// The persistent compiler Worker. It owns titanc.wasm, the YoWASP toolchain,
// Binaryen and the object cache; it never runs a program, so Stop never
// touches it. Compiler jobs run one at a time under a priority + superseding
// scheduler: `init`/`sync`/`clearCache` stay ordered ahead of project work,
// `build`/`emit_c`/`generate_dts` preempt background `check`/`hover`/`complete`,
// and at most one pending `complete`, `hover`, and `check` stay queued.

import type { Files, Op, Operations, Progress, Reply, Request, Snapshot } from '../types.ts';
import { AssetManager, validateManifestStructure } from './assets.ts';
import { clearBuildStore, openBuildStore } from './build-cache.ts';
import { compileBatchInWorkers } from './cc-pool.ts';
import { Builder, compilerSources, DiagnosticsError, openCompiler, Toolchain, type Compiler } from './toolchain.ts';

// The dedicated Worker scope; the site type-checks against the DOM library only.
declare const self: {
  postMessage(message: Reply | Progress): void;
  onmessage: ((event: MessageEvent<Request>) => void) | null;
};

interface Tier1 {
  compiler: Compiler;
  builder: Builder;
}

let assets: AssetManager | null = null;
let tier1: Promise<Tier1> | null = null;
let toolchain: Promise<Toolchain> | null = null;
let snapshot: Snapshot = { revision: 0, files: {} };

const PROJECT_OPS: ReadonlySet<Op> = new Set<Op>(['check', 'hover', 'complete', 'emit_c', 'generate_dts', 'build']);

class StaleError extends Error {}

function progress(event: Progress): void {
  self.postMessage(event);
}

function requireAssets(): AssetManager {
  if (!assets) throw new Error('the compiler Worker has not been initialized');
  return assets;
}

/** Tier 1: titanc.wasm and its catalog. A failed load is retried next time. */
function loadTier1(): Promise<Tier1> {
  if (!tier1) {
    const source = requireAssets();
    tier1 = openCompiler(source).then(compiler => ({
      compiler,
      builder: new Builder(compiler, source.version, openBuildStore(source.version)),
    }));
    tier1.catch(() => { tier1 = null; });
  }
  return tier1;
}

/** Tier 2: YoWASP Clang/LLD, Binaryen, the SDK archives and headers. */
let toolchainReady = false;
function loadToolchain(): Promise<Toolchain> {
  if (!toolchain) {
    toolchain = Toolchain.open(requireAssets(), { compileBatch: compileBatchInWorkers }).then(
      tools => {
        toolchainReady = true;
        return tools;
      },
      error => {
        toolchain = null;
        toolchainReady = false;
        throw error;
      },
    );
  }
  return toolchain;
}

async function init({ manifest, base }: Operations['init'][0]): Promise<null> {
  validateManifestStructure(manifest);
  if (assets && assets.version !== manifest.version) throw new Error('the compiler Worker serves another version');
  assets ??= new AssetManager(manifest, base, progress);
  return null;
}

async function perform(request: Request): Promise<unknown> {
  if (PROJECT_OPS.has(request.op) && request.revision !== snapshot.revision) throw new StaleError();
  const files: Files = compilerSources(snapshot.files);
  switch (request.op) {
    case 'init':
      return init(request.args);
    case 'sync':
      if (request.args.revision < snapshot.revision) throw new StaleError();
      snapshot = { revision: request.args.revision, files: { ...request.args.files } };
      return null;
    case 'warm':
      await loadTier1();
      if (request.args.tier === 2) await loadToolchain();
      return null;
    case 'check':
      return (await loadTier1()).compiler.check(files);
    case 'hover':
      return (await loadTier1()).compiler.hover(files, request.args);
    case 'complete':
      return (await loadTier1()).compiler.complete(files, request.args);
    case 'emit_c':
      return (await loadTier1()).builder.emit(files);
    case 'generate_dts':
      return (await loadTier1()).compiler.generate_dts(files);
    case 'build': {
      const { builder } = await loadTier1();
      const cached = await builder.cachedBuild(files);
      if (cached) return cached;
      const tools = await loadToolchain();
      const { id, revision } = request;
      return builder.build(files, tools, (stage, state, ms) => progress({ event: 'stage', id, revision, stage, state, ms }));
    }
    case 'stdlib': {
      const bytes = await requireAssets().bytes('stdlib-sources.json');
      return JSON.parse(new TextDecoder().decode(bytes)) as Files;
    }
    case 'clearCache':
      await requireAssets().clear();
      await clearBuildStore();
      if (tier1) await tier1.then(t => t.builder.clearObjects(), () => {});
      return null;
  }
}

// Priority + superseding compiler lane: one titanc/toolchain job runs at a
// time, while downloads proceed concurrently. Control ops (`init`, `sync`,
// `clearCache`) stay strictly FIFO; explicit user ops (`build`, `emit_c`,
// `generate_dts`) preempt background `complete` / `hover` / `check`; and at
// most one queued `complete`, `hover`, and `check` wait at once so rapid
// typing or hovering can never pile up ahead of Run.
interface QueuedJob {
  request: Request;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

interface BuildPreflight {
  revision: number;
  holdingLane: boolean;
  cancelled: boolean;
  cancel(): void;
}

const controlQueue: QueuedJob[] = [];
const buildQueue: QueuedJob[] = [];
const explicitQueue: QueuedJob[] = [];
const buildPreflights = new Map<number, BuildPreflight>();
let pendingComplete: QueuedJob | null = null;
let pendingHover: QueuedJob | null = null;
let pendingCheck: QueuedJob | null = null;
let laneBusy = false;
let pumpScheduled = false;
const pumpChannel = new MessageChannel();
pumpChannel.port1.onmessage = () => {
  pumpScheduled = false;
  pump();
};

let initResolved = false;
const initGate = Promise.withResolvers<void>();
initGate.promise.catch(() => {});
let controlChain: Promise<void> = Promise.resolve();
let latestSyncRevision = 0;

function hasCurrentBuildReservation(): boolean {
  for (const preflight of buildPreflights.values()) {
    if (preflight.holdingLane && !preflight.cancelled && preflight.revision === latestSyncRevision) {
      return true;
    }
  }
  return false;
}
function dropSupersededForRevision(minRevision: number): void {
  if (pendingComplete && pendingComplete.request.revision < minRevision) {
    pendingComplete.reject(new StaleError());
    pendingComplete = null;
  }
  if (pendingHover && pendingHover.request.revision < minRevision) {
    pendingHover.reject(new StaleError());
    pendingHover = null;
  }
  if (pendingCheck && pendingCheck.request.revision < minRevision) {
    pendingCheck.reject(new StaleError());
    pendingCheck = null;
  }
  for (const [id, preflight] of buildPreflights) {
    if (preflight.revision < minRevision) {
      buildPreflights.delete(id);
      preflight.cancel();
    }
  }
  for (const queue of [buildQueue, explicitQueue]) {
    for (let i = queue.length - 1; i >= 0; i--) {
      const job = queue[i];
      if (PROJECT_OPS.has(job.request.op) && job.request.revision < minRevision) {
        queue.splice(i, 1);
        job.reject(new StaleError());
      }
    }
  }
}

function hasQueuedWork(): boolean {
  if (controlQueue.length > 0 || buildQueue.length > 0) return true;
  if (hasCurrentBuildReservation()) return false;
  return explicitQueue.length > 0 || pendingComplete !== null || pendingHover !== null || pendingCheck !== null;
}

function nextJob(): QueuedJob | null {
  if (controlQueue.length > 0) return controlQueue.shift() ?? null;
  if (buildQueue.length > 0) return buildQueue.shift() ?? null;
  if (hasCurrentBuildReservation()) return null;
  if (explicitQueue.length > 0) return explicitQueue.shift() ?? null;
  if (pendingComplete) {
    const job = pendingComplete;
    pendingComplete = null;
    return job;
  }
  if (pendingHover) {
    const job = pendingHover;
    pendingHover = null;
    return job;
  }
  if (pendingCheck) {
    const job = pendingCheck;
    pendingCheck = null;
    return job;
  }
  return null;
}
function schedulePump(): void {
  if (laneBusy || pumpScheduled || !hasQueuedWork()) return;
  pumpScheduled = true;
  // Yield one macrotask so already-buffered `onmessage` bursts drain into the
  // priority/superseding slots before synchronous Wasm work blocks the worker.
  pumpChannel.port2.postMessage(null);
}

function pump(): void {
  if (laneBusy) return;
  const job = nextJob();
  if (!job) return;
  laneBusy = true;
  perform(job.request).then(
    value => {
      if (job.request.op === 'init' && !initResolved) {
        initResolved = true;
        initGate.resolve();
      }
      job.resolve(value);
    },
    error => {
      if (job.request.op === 'init' && !initResolved) {
        initResolved = true;
        initGate.reject(error);
      }
      job.reject(error);
    },
  ).finally(() => {
    laneBusy = false;
    schedulePump();
  });
}

function enqueue(
  request: Request,
  bucket: 'control' | 'build' | 'explicit' | 'complete' | 'hover' | 'check',
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const job: QueuedJob = { request, resolve, reject };
    if (bucket === 'control') {
      if (request.op === 'sync') dropSupersededForRevision(request.args.revision);
      controlQueue.push(job);
    } else if (bucket === 'build') {
      buildQueue.push(job);
    } else if (bucket === 'explicit') {
      if (request.op === 'generate_dts' || request.op === 'emit_c') {
        for (let i = explicitQueue.length - 1; i >= 0; i--) {
          if (explicitQueue[i].request.op === request.op) {
            const [old] = explicitQueue.splice(i, 1);
            old.reject(new StaleError());
          }
        }
      }
      explicitQueue.push(job);
    } else if (bucket === 'complete') {
      if (pendingComplete) pendingComplete.resolve(null);
      pendingComplete = job;
    } else if (bucket === 'hover') {
      if (pendingHover) pendingHover.resolve(null);
      pendingHover = job;
    } else {
      if (pendingCheck) pendingCheck.reject(new StaleError());
      pendingCheck = job;
    }
    schedulePump();
  });
}

function respond(request: Request, outcome: Promise<unknown>): void {
  const { id, revision, op } = request;
  outcome.then(value => {
    // The value matches `op` by construction of `perform`'s cases.
    self.postMessage({ id, revision, op, ok: true, value } as Reply);
  }, error => {
    if (error instanceof StaleError) {
      self.postMessage({ id, revision, op, ok: false, code: 'stale', message: `revision ${revision} is no longer current` });
    } else if (error instanceof DiagnosticsError) {
      self.postMessage({ id, revision, op, ok: false, code: 'diagnostics', message: error.message, diagnostics: error.diagnostics });
    } else {
      self.postMessage({ id, revision, op, ok: false, code: 'toolchain', message: error instanceof Error ? error.message : String(error) });
    }
  });
}

self.onmessage = (event: MessageEvent<Request>) => {
  const request = event.data;
  if (request.op === 'init' || request.op === 'sync' || request.op === 'clearCache') {
    if (request.op === 'sync' && request.args.revision > latestSyncRevision) {
      latestSyncRevision = request.args.revision;
    }
    const p = enqueue(request, 'control');
    controlChain = p.then(() => {}, () => {});
    respond(request, p);
  } else if (request.op === 'warm' || request.op === 'stdlib') {
    // Downloads and stdlib reads wait only on `init`, never behind check/hover/build.
    respond(request, initGate.promise.then(() => perform(request)));
  } else if (request.op === 'build') {
    if (request.revision < latestSyncRevision) {
      respond(request, Promise.reject(new StaleError()));
      return;
    }
    // Revision-tagged preflight: hold the CPU lane ONLY during fast local cache
    // checks for the current revision, release immediately during cold Tier 2
    // network fetches, and reject/release obsolete builds immediately on sync (`PG-6`).
    const waitControls = controlChain;
    const cancelGate = Promise.withResolvers<never>();
    cancelGate.promise.catch(() => {});
    const preflight: BuildPreflight = {
      revision: request.revision,
      holdingLane: true,
      cancelled: false,
      cancel() {
        if (this.cancelled) return;
        this.cancelled = true;
        this.holdingLane = false;
        cancelGate.reject(new StaleError());
      },
    };
    buildPreflights.set(request.id, preflight);
    const raceCancel = <T>(p: Promise<T>): Promise<T> => Promise.race([p, cancelGate.promise]);
    const outcome = raceCancel(waitControls).then(async () => {
      if (preflight.cancelled || request.revision !== snapshot.revision) throw new StaleError();
      const { builder } = await raceCancel(loadTier1());
      if (preflight.cancelled || request.revision !== snapshot.revision) throw new StaleError();
      const hit = await raceCancel(builder.cachedBuild(compilerSources(snapshot.files)));
      if (preflight.cancelled || request.revision !== snapshot.revision) throw new StaleError();
      if (!hit) {
        if (!toolchainReady) {
          preflight.holdingLane = false;
          schedulePump();
        }
        await raceCancel(loadToolchain());
        if (preflight.cancelled || request.revision !== snapshot.revision) throw new StaleError();
      }
      buildPreflights.delete(request.id);
      preflight.holdingLane = false;
      return enqueue(request, 'build');
    }).catch(error => {
      buildPreflights.delete(request.id);
      preflight.holdingLane = false;
      schedulePump();
      throw error;
    });
    respond(request, outcome);
  } else if (request.op === 'emit_c' || request.op === 'generate_dts') {
    respond(request, enqueue(request, 'explicit'));
  } else if (request.op === 'complete') {
    respond(request, enqueue(request, 'complete'));
  } else if (request.op === 'hover') {
    respond(request, enqueue(request, 'hover'));
  } else {
    respond(request, enqueue(request, 'check'));
  }
};
