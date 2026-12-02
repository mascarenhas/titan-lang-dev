// Ephemeral compilation sub-worker spawned by `cc-pool.ts` during multi-unit
// builds. Receives already-compiled YoWASP Wasm modules and the emitted C
// files once, compiles assigned units in parallel with sibling workers, and
// transfers each `.o` buffer back with zero copy.

import type { Files } from '../types.ts';
import { tarTree, type Tree } from './tar.ts';
import {
  compileUnitArgv, filesTree, mountTree, runLlvmTool, ToolchainError,
  type Llvm, type Recipe,
} from './toolchain.ts';

export type CcWorkerIn =
  | {
      type: 'init';
      recipe: Recipe;
      llvmModules: Record<string, WebAssembly.Module>;
      llvmMjs: Uint8Array;
      resourceArchive: Uint8Array;
      headersTar: Uint8Array;
      files: Files;
    }
  | { type: 'compile'; id: number; key: string };

export type CcWorkerOut =
  | { type: 'ok'; id: number; key: string; object: Uint8Array }
  | { type: 'error'; id: number | null; toolchain: boolean; message: string };

// The dedicated Worker scope; the site type-checks against the DOM library only.
declare const self: {
  postMessage(message: CcWorkerOut, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<CcWorkerIn>) => void) | null;
};

interface WorkerState {
  llvm: Llvm;
  recipe: Recipe;
  headersMount: Record<string, unknown>;
  work: Tree;
}

let state: WorkerState | null = null;
let failed = false;
let queue: Promise<void> = Promise.resolve();

async function handle(message: CcWorkerIn): Promise<void> {
  if (failed) return;
  if (message.type === 'init') {
    const url = URL.createObjectURL(new Blob([message.llvmMjs as Uint8Array<ArrayBuffer>], { type: 'text/javascript' }));
    let exportsObj: Record<string, unknown>;
    try {
      // `llvm.mjs` is a runtime-loaded blob URL from the verified CDN asset bundle.
      exportsObj = await import(/* @vite-ignore */ url) as Record<string, unknown>;
    } finally {
      URL.revokeObjectURL(url);
    }
    const { runLLVM, provideResources } = exportsObj;
    if (typeof runLLVM !== 'function' || typeof provideResources !== 'function') {
      throw new Error('llvm.mjs is not the packed YoWASP bundle');
    }
    const llvm = { runLLVM, provideResources } as Llvm;
    llvm.provideResources({
      modules: async () => message.llvmModules,
      archive: async () => message.resourceArchive.slice().buffer,
    });
    await llvm.runLLVM(null as unknown as string[], {}, { fetchProgress: () => {} });
    state = {
      llvm,
      recipe: message.recipe,
      headersMount: mountTree(message.recipe.headers.mount, tarTree(message.headersTar)),
      work: filesTree(message.files),
    };
    return;
  }

  if (!state) throw new Error('compile sub-worker received job before init');
  const argv = compileUnitArgv(state.recipe, message.key);
  const result = await runLlvmTool(state.llvm, 'clang', argv, { work: state.work, ...state.headersMount });
  const object = result['unit.o'];
  if (!(object instanceof Uint8Array)) throw new ToolchainError(`clang produced no object for ${message.key}`);
  const exact = object.byteOffset === 0 && object.byteLength === object.buffer.byteLength ? object : object.slice();
  self.postMessage({ type: 'ok', id: message.id, key: message.key, object: exact }, [exact.buffer]);
}

self.onmessage = (event: MessageEvent<CcWorkerIn>) => {
  const message = event.data;
  const id = message.type === 'compile' ? message.id : null;
  queue = queue.then(() => handle(message)).catch(error => {
    failed = true;
    self.postMessage({
      type: 'error',
      id,
      toolchain: error instanceof ToolchainError,
      message: error instanceof Error ? error.message : String(error),
    });
  });
};
