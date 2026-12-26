// The persistent compiler Worker. It owns titanc.wasm, the offline LLVM+LLD
// reactor worker, Binaryen and the object cache; it never runs a program, so
// Stop never touches it. Compiler jobs run one at a time under a priority +
// superseding scheduler: `init`/`sync`/`clearCache` stay ordered ahead of
// project work, `build`/`emit`/`generate_dts` and then `inspect_tir` preempt
// background `check`/`hover`/`complete`, and at most one pending `inspect_tir`,
// `complete`, `hover`, and `check` stay queued.

import type { Files, Op, Operations, ProfileKey, Progress, ProviderId, Reply, Request, Snapshot, TirInspection } from '../types.ts';
import { AssetManager, validateManifestStructure } from './assets.ts';
import { clearBuildStore, openBuildStore } from './build-cache.ts';
import { analysisProfile, buildProfile, detectProviderConflicts } from './providers.ts';
import {
  Builder, compilerSources, DiagnosticsError, loadProviderCatalog, loadTier1Assets, openCompiler, Toolchain,
  type Compiler, type ProviderCatalogInput, type Tier1Assets,
} from './toolchain.ts';

// The dedicated Worker scope; the site type-checks against the DOM library only.
declare const self: {
  postMessage(message: Reply | Progress): void;
  onmessage: ((event: MessageEvent<Request>) => void) | null;
};

let assets: AssetManager | null = null;
let builder: Builder | null = null;
let tier1Assets: Promise<Tier1Assets> | null = null;
const compilers: Partial<Record<ProfileKey, Promise<Compiler>>> = {};
const providerCatalogs: Partial<Record<ProviderId, Promise<ProviderCatalogInput>>> = {};
let toolchain: Promise<Toolchain> | null = null;
let snapshot: Snapshot = { revision: 0, files: {} };
let clearEpoch = 0;

const PROJECT_OPS: ReadonlySet<Op> = new Set<Op>([
  'check', 'hover', 'complete', 'emit', 'generate_dts', 'inspect_tir', 'cachedBuild', 'build',
]);
class StaleError extends Error {}

function progress(event: Progress): void {
  self.postMessage(event);
}

function requireAssets(): AssetManager {
  if (!assets) throw new Error('the compiler Worker has not been initialized');
  return assets;
}

/** Tier 1 bytes (`titanc.wasm` as `Uint8Array`, never `WebAssembly.Module`, per A2). */
function getTier1Assets(): Promise<Tier1Assets> {
  if (!tier1Assets) {
    const epoch = clearEpoch;
    const pending = loadTier1Assets(requireAssets()).then(value => {
      if (clearEpoch !== epoch) throw new StaleError();
      return value;
    });
    tier1Assets = pending;
    pending.catch(() => { if (tier1Assets === pending) tier1Assets = null; });
  }
  return tier1Assets;
}

/** Returns the authenticated semantic catalog for an extra provider, memoized per clear epoch. */
function getProviderCatalog(id: ProviderId): Promise<ProviderCatalogInput> {
  let cached = providerCatalogs[id];
  if (!cached) {
    const source = requireAssets();
    const epoch = clearEpoch;
    const pending = loadProviderCatalog(source, id).then(value => {
      if (clearEpoch !== epoch) throw new StaleError();
      return value;
    });
    providerCatalogs[id] = pending;
    pending.catch(() => { if (providerCatalogs[id] === pending) delete providerCatalogs[id]; });
    cached = pending;
  }
  return cached;
}

const PROFILE_PROVIDERS: Readonly<Record<ProfileKey, readonly ProviderId[]>> = {
  base: [],
  cui: ['cui'],
  gpu: ['gpu'],
  'cui+gpu': ['cui', 'gpu'],
};

/** Opens (or reuses) the compiler slot for `profile`, lazily authenticating only its required catalogs. */
function compilerForProfile(profile: ProfileKey): Promise<Compiler> {
  let cached = compilers[profile];
  if (!cached) {
    const source = requireAssets();
    const epoch = clearEpoch;
    const ids = PROFILE_PROVIDERS[profile];
    const pending = Promise.all([
      getTier1Assets(),
      ...ids.map(id => getProviderCatalog(id)),
    ]).then(([t1, ...catalogs]) =>
      openCompiler(source, { tier1: t1, ...(catalogs.length > 0 ? { providers: catalogs } : {}) }),
    ).then(compiler => {
      if (clearEpoch !== epoch) {
        try { compiler.dispose(); } catch { /* ignore */ }
        throw new StaleError();
      }
      return compiler;
    });
    compilers[profile] = pending;
    pending.catch(() => { if (compilers[profile] === pending) delete compilers[profile]; });
    cached = pending;
  }
  return cached;
}

function requireBuilder(): Builder {
  if (!builder) throw new Error('the compiler Worker has not been initialized');
  return builder;
}

/** Tier 2: offline LLVM+LLD reactor worker, Binaryen, and browser SDK archives. */
let toolchainReady = false;
function loadToolchain(): Promise<Toolchain> {
  if (!toolchain) {
    const epoch = clearEpoch;
    const pending = Toolchain.open(requireAssets()).then(
      tools => {
        if (clearEpoch !== epoch) {
          tools.dispose();
          throw new StaleError();
        }
        toolchainReady = true;
        return tools;
      },
      error => {
        if (toolchain === pending) {
          toolchain = null;
          toolchainReady = false;
        }
        throw error;
      },
    );
    toolchain = pending;
  }
  return toolchain;
}

async function init({ manifest, base }: Operations['init'][0]): Promise<null> {
  validateManifestStructure(manifest);
  if (assets && assets.version !== manifest.version) throw new Error('the compiler Worker serves another version');
  if (!assets) {
    assets = new AssetManager(manifest, base, progress);
    builder = new Builder(compilerForProfile, assets.scope, openBuildStore(assets.scope), manifest);
  }
  return null;
}

function cancelAllBuildPreflights(): void {
  for (const [id, preflight] of buildPreflights) {
    buildPreflights.delete(id);
    preflight.cancel();
  }
}

async function perform(request: Request): Promise<unknown> {
  if (PROJECT_OPS.has(request.op) && request.revision !== snapshot.revision) throw new StaleError();
  const rawFiles: Files = snapshot.files;
  const files: Files = compilerSources(rawFiles);
  switch (request.op) {
    case 'init':
      return init(request.args);
    case 'sync':
      if (request.args.revision < snapshot.revision) throw new StaleError();
      snapshot = { revision: request.args.revision, files: { ...request.args.files } };
      return null;
    case 'warm':
      await compilerForProfile('base');
      if (request.args.tier === 2) await loadToolchain();
      return null;
    case 'check': {
      const conflicts = detectProviderConflicts(rawFiles, 'all');
      if (conflicts.length > 0) return conflicts;
      return (await compilerForProfile(analysisProfile(rawFiles))).check(files);
    }
    case 'hover':
      return (await compilerForProfile(analysisProfile(rawFiles))).hover(files, request.args);
    case 'complete':
      return (await compilerForProfile(analysisProfile(rawFiles))).complete(files, request.args);
    case 'emit':
      return requireBuilder().emit(rawFiles);
    case 'generate_dts':
      return (await compilerForProfile(analysisProfile(rawFiles))).generate_dts(files);
    case 'inspect_tir': {
      const conflicts = detectProviderConflicts(rawFiles, 'all');
      if (conflicts.length > 0) throw new DiagnosticsError(conflicts);
      // The profile of `check`, so an unchanged project reuses its checked snapshot.
      const compiler = await compilerForProfile(analysisProfile(rawFiles));
      const { moduleName, optimize = true } = request.args;
      if (compiler.inspect_tir_opt) {
        return { ...(await compiler.inspect_tir_opt(files, moduleName, optimize)), can_optimize: true } satisfies TirInspection;
      }
      if (!compiler.inspect_tir) throw new Error('This toolchain cannot show TIR; it needs Titan 0.7.2 or later.');
      const result = await compiler.inspect_tir(files, moduleName);
      return { ...result, optimized: false, opt_ms: 0, opt_stats: [], can_optimize: false } satisfies TirInspection;
    }
    case 'cachedBuild': {
      const startEpoch = clearEpoch;
      return requireBuilder().cachedBuild(rawFiles, {
        isCancelled: () => clearEpoch !== startEpoch || request.revision !== latestSyncRevision,
        onCancelled: () => new StaleError(),
      });
    }
    case 'build': {
      const startEpoch = clearEpoch;
      const isCancelled = () => clearEpoch !== startEpoch || request.revision !== latestSyncRevision;
      const activeBuilder = requireBuilder();
      const cached = await activeBuilder.cachedBuild(rawFiles, { isCancelled, onCancelled: () => new StaleError() });
      if (cached) return cached;
      const conflicts = detectProviderConflicts(rawFiles, 'reached');
      if (conflicts.length > 0) throw new DiagnosticsError(conflicts);
      const tools = await loadToolchain();
      if (isCancelled()) throw new StaleError();
      const { id, revision } = request;
      return activeBuilder.build(
        rawFiles,
        tools,
        (stage, state, ms) => progress({ event: 'stage', id, revision, stage, state, ms }),
        {
          isCancelled,
          onCancelled: () => new StaleError(),
        },
      );
    }
    case 'stdlib': {
      const bytes = await requireAssets().bytes('stdlib-sources.json');
      return JSON.parse(new TextDecoder().decode(bytes)) as Files;
    }
    case 'clearCache': {
      // `clearEpoch++` and `cancelAllBuildPreflights()` already ran synchronously on receipt
      // in `self.onmessage`; incrementing a second time here would spuriously stale pipelined
      // post-clear `cachedBuild`/`build` requests (`#455`).
      for (const key of ['cui', 'gpu', 'cui+gpu'] as const) {
        const old = compilers[key];
        delete compilers[key];
        if (old) old.then(c => { void c.dispose().catch(() => {}); }, () => {});
      }
      for (const id of ['cui', 'gpu'] as const) delete providerCatalogs[id];
      if (toolchain) {
        const oldTools = toolchain;
        toolchain = null;
        oldTools.then(t => { try { t.dispose(); } catch { /* ignore */ } }, () => {});
      }
      toolchainReady = false;
      tier1Assets = null;
      await requireAssets().clear();
      await clearBuildStore();
      builder?.clearObjects();
      return null;
    }
  }
}

// Priority + superseding compiler lane: one titanc/toolchain job runs at a
// time, while downloads proceed concurrently. Control ops (`init`, `sync`,
// `clearCache`) stay strictly FIFO; explicit user ops (`build`, `emit`,
// `generate_dts`, then `inspect_tir`) preempt background `complete` / `hover` /
// `check`; and at most one queued `inspect_tir`, `complete`, `hover`, and
// `check` wait at once so rapid typing or hovering can never pile up ahead of Run.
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
let pendingInspect: QueuedJob | null = null;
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
  if (pendingInspect && pendingInspect.request.revision < minRevision) {
    pendingInspect.reject(new StaleError());
    pendingInspect = null;
  }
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
  return explicitQueue.length > 0 || pendingInspect !== null || pendingComplete !== null || pendingHover !== null ||
    pendingCheck !== null;
}

function nextJob(): QueuedJob | null {
  if (controlQueue.length > 0) return controlQueue.shift() ?? null;
  if (buildQueue.length > 0) return buildQueue.shift() ?? null;
  if (hasCurrentBuildReservation()) return null;
  if (explicitQueue.length > 0) return explicitQueue.shift() ?? null;
  if (pendingInspect) {
    const job = pendingInspect;
    pendingInspect = null;
    return job;
  }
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
  bucket: 'control' | 'build' | 'explicit' | 'inspect' | 'complete' | 'hover' | 'check',
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const job: QueuedJob = { request, resolve, reject };
    if (bucket === 'control') {
      if (request.op === 'sync') dropSupersededForRevision(request.args.revision);
      controlQueue.push(job);
    } else if (bucket === 'build') {
      buildQueue.push(job);
    } else if (bucket === 'explicit') {
      if (request.op === 'generate_dts' || request.op === 'emit') {
        for (let i = explicitQueue.length - 1; i >= 0; i--) {
          if (explicitQueue[i].request.op === request.op) {
            const [old] = explicitQueue.splice(i, 1);
            old.reject(new StaleError());
          }
        }
      }
      explicitQueue.push(job);
    } else if (bucket === 'inspect') {
      if (pendingInspect) pendingInspect.reject(new StaleError());
      pendingInspect = job;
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
    } else if (request.op === 'clearCache') {
      clearEpoch++;
      cancelAllBuildPreflights();
    }
    const p = enqueue(request, 'control');
    controlChain = p.then(() => {}, () => {});
    respond(request, p);
  } else if (request.op === 'warm' || request.op === 'stdlib') {
    // Downloads and stdlib reads wait on `init` plus already-queued controls (e.g. `clearCache`),
    // never behind check/hover/complete/build (`#455`).
    const waitControls = controlChain;
    respond(request, initGate.promise.then(() => waitControls).then(() => perform(request)));
  } else if (request.op === 'cachedBuild') {
    if (request.revision < latestSyncRevision) {
      respond(request, Promise.reject(new StaleError()));
      return;
    }
    const startEpoch = clearEpoch;
    // Fast non-blocking IDB/memory lookup after queued controls (never waits for Tier 2 or CUI catalog).
    respond(request, controlChain.then(async () => {
      const isCancelled = () => clearEpoch !== startEpoch || request.revision !== latestSyncRevision;
      if (isCancelled() || request.revision !== snapshot.revision) throw new StaleError();
      return requireBuilder().cachedBuild(snapshot.files, { isCancelled, onCancelled: () => new StaleError() });
    }));
  } else if (request.op === 'build') {
    if (request.revision < latestSyncRevision) {
      respond(request, Promise.reject(new StaleError()));
      return;
    }
    // Revision- and clearEpoch-tagged preflight: check cachedBuild BEFORE opening
    // the CUI compiler or Tier 2 toolchain, release the lane during cold fetches,
    // and cancel immediately on newer sync or clearCache (`PG-6`, `P4D-5`, `P4C-4`).
    const waitControls = controlChain;
    const startEpoch = clearEpoch;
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
    const isStale = () => preflight.cancelled || clearEpoch !== startEpoch || request.revision !== latestSyncRevision;
    const outcome = raceCancel(waitControls).then(async () => {
      if (isStale() || request.revision !== snapshot.revision) throw new StaleError();
      const activeBuilder = requireBuilder();
      const hit = await raceCancel(activeBuilder.cachedBuild(snapshot.files, {
        isCancelled: isStale,
        onCancelled: () => new StaleError(),
      }));
      if (isStale() || request.revision !== snapshot.revision) throw new StaleError();
      if (!hit) {
        const conflicts = detectProviderConflicts(snapshot.files, 'reached');
        if (conflicts.length === 0) {
          const profile = buildProfile(snapshot.files);
          if (!toolchainReady || (profile !== 'base' && !compilers[profile])) {
            preflight.holdingLane = false;
            schedulePump();
          }
          const fetches: Promise<unknown>[] = [loadToolchain()];
          if (profile !== 'base') fetches.push(compilerForProfile(profile));
          await raceCancel(Promise.all(fetches));
          if (isStale() || request.revision !== snapshot.revision) throw new StaleError();
        }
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
  } else if (request.op === 'emit' || request.op === 'generate_dts') {
    respond(request, enqueue(request, 'explicit'));
  } else if (request.op === 'inspect_tir') {
    respond(request, enqueue(request, 'inspect'));
  } else if (request.op === 'complete') {
    respond(request, enqueue(request, 'complete'));
  } else if (request.op === 'hover') {
    respond(request, enqueue(request, 'hover'));
  } else {
    respond(request, enqueue(request, 'check'));
  }
};
