// Shared virtual-process admission policy for the console runner Worker,
// downloaded bundles, and Node verification: registers only the trusted
// `"pipe-worker"` leaf command and caps spawns before Worker construction.

export const MAX_CHILD_PROCESSES = 8;
export const ALLOWED_PROCESS = 'pipe-worker';

export function createProcessRegistry({ moduleUrl, createWorker, onSpawn = undefined }) {
  if (typeof moduleUrl !== 'string' || !moduleUrl) {
    throw new TypeError('virtual process moduleUrl must be a non-empty string');
  }
  if (typeof createWorker !== 'function') {
    throw new TypeError('virtual process createWorker must be a function');
  }
  let admissions = 0;
  return {
    [ALLOWED_PROCESS]: {
      module: moduleUrl,
      worker() {
        if (admissions >= MAX_CHILD_PROCESSES) {
          throw new Error(`virtual process limit (${MAX_CHILD_PROCESSES}) exceeded`);
        }
        admissions += 1;
        onSpawn?.(admissions);
        return createWorker();
      },
    },
  };
}
