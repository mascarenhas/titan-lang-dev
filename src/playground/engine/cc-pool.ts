// Bounded browser sub-worker pool for parallel Clang TU compilation.
// Spawns ephemeral dedicated module workers for one multi-unit batch, feeds
// units largest-first (LPT), terminates each worker as soon as the queue
// empties, and guarantees every worker terminates before returning.

import type { Files } from '../types.ts';
import type { CcWorkerIn, CcWorkerOut } from './cc-worker.ts';
import { ToolchainError, type CompileWorkerBundle } from './toolchain.ts';

const MIN_PARALLEL_UNIT_BYTES = 32 * 1024;

function workerCap(): number {
  if (typeof Worker === 'undefined') return 1;
  const cores = typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
    ? navigator.hardwareConcurrency
    : 2;
  // Each active Clang Wasm instance temporarily uses ~120-200 MiB linear memory.
  // Cap at 2 on low-memory devices (<= 4 GiB) and 4 on desktop workstations.
  const nav: object | undefined = typeof navigator === 'object' && navigator !== null ? navigator : undefined;
  const deviceMemory = nav && 'deviceMemory' in nav && typeof nav.deviceMemory === 'number'
    ? nav.deviceMemory
    : undefined;
  const memCap = deviceMemory !== undefined && deviceMemory <= 4 ? 2 : 4;
  return Math.max(1, Math.min(cores, memCap));
}

function stopWorker(worker: Worker): void {
  worker.onmessage = null;
  worker.onerror = null;
  worker.onmessageerror = null;
  worker.terminate();
}

/** Compiles `keys` (expected largest-first) across bounded ephemeral sub-workers. */
export function compileBatchInWorkers(
  bundle: CompileWorkerBundle,
  files: Files,
  keys: readonly string[],
): Promise<Map<string, Uint8Array>> {
  const bigCount = keys.filter(key => (files[key]?.length ?? 0) >= MIN_PARALLEL_UNIT_BYTES).length;
  const count = Math.min(workerCap(), bigCount);
  if (count < 2) return Promise.reject(new Error('parallel compilation unavailable'));

  const pending = [...keys];
  const results = new Map<string, Uint8Array>();
  const workers = new Set<Worker>();
  let nextId = 0;
  let settled = false;

  return new Promise<Map<string, Uint8Array>>((resolve, reject) => {
    const cleanup = () => {
      for (const worker of workers) stopWorker(worker);
      workers.clear();
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const dispatch = (worker: Worker) => {
      const key = pending.shift();
      if (key === undefined) {
        stopWorker(worker);
        workers.delete(worker);
        if (results.size === keys.length && !settled) {
          settled = true;
          cleanup();
          resolve(results);
        }
        return;
      }
      const job: CcWorkerIn = { type: 'compile', id: ++nextId, key };
      worker.postMessage(job);
    };

    const init: CcWorkerIn = {
      type: 'init',
      recipe: bundle.recipe,
      llvmModules: bundle.llvmModules,
      llvmMjs: bundle.llvmMjs,
      resourceArchive: bundle.resourceArchive,
      headersTar: bundle.headersTar,
      files,
    };

    try {
      for (let i = 0; i < count; i++) {
        const worker = new Worker(new URL('./cc-worker.ts', import.meta.url), {
          type: 'module',
          name: `titan-cc-${i}`,
        });
        workers.add(worker);
        worker.onmessage = (event: MessageEvent<CcWorkerOut>) => {
          if (settled) return;
          const message = event.data;
          if (message.type === 'ok') {
            results.set(message.key, message.object);
            dispatch(worker);
          } else {
            fail(message.toolchain ? new ToolchainError(message.message) : new Error(message.message));
          }
        };
        worker.onerror = event => fail(new Error(event.message || 'compile sub-worker failed'));
        worker.onmessageerror = () => fail(new Error('compile sub-worker sent an unreadable message'));
        worker.postMessage(init);
        dispatch(worker);
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
