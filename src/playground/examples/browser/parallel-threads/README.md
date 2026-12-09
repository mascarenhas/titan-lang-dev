# Web Worker Threads

A two-module compute showcase running parallel Web Worker threads via `titan.thread` and `SharedArrayBuffer`. The program partitions 16 tiles (`16 × 256 = 4,096` samples total, 1,500 modular recurrence rounds per sample) across `thread.map` with 1 worker versus 4 workers, verifies bit-exact checksum and histogram parity, and proves clean cooperative cancellation on a standalone channel-synchronized worker.

## What it showcases

| Area | Highlights |
| --- | --- |
| Parallel worker pool | `thread.map` distributing `{TileJob}` and returning ordered `{TileResult}` |
| Standalone workers | `thread.channel<|string|>`, `thread.spawn_two`, `Thread:cancel`, `join` |
| Cross-thread channels | `Sender:send`, `Sender:close`, `Receiver:receive`, `receive_result` |
| Wall-clock timing | `timer.monotonic_ns`, `timer.sleep` |
| Safe retirement | `async.CancellationReason.simple`, `await_cleanup`, `add_terminal_listener` |

## Code layout

| File | Role |
| --- | --- |
| `kernel.titan` | Workload constants, `TileJob`, `TileResult`, `integrate_tile`, `verify_oracle` |
| `main.titan` | Pool runner (`run_pool`), cancellation demo (`parked_worker`), and `main` |

```text
main.titan
  ├─ thread.map(1, jobs, integrate_tile) ──► 1 Worker  ──► reduce + oracle
  ├─ thread.map(4, jobs, integrate_tile) ──► 4 Workers ──► exact match + ratio
  └─ thread.spawn_two(parked_worker, ready_tx, hold_rx)
       ├─ worker prints [worker-running] ──► ready_tx:send("active") ──► parks
       └─ main sleeps 250 ms ──► cancel with reason `demo-cancel` ──► join()
```

### How Titan browser threads work

Each `titan.thread` worker executes in its own isolated Titan/Lua state inside a Web Worker backed by `SharedArrayBuffer`. Workers never share mutable closures or live handles directly; tile jobs and results cross by value as `TransferValue` records and packed numeric arrays (`{float}`, `{integer}`), while the standalone worker receives its two channel endpoints explicitly via `thread.spawn_two`.

Because `SharedArrayBuffer` requires cross-origin isolation, the hosted Playground configures `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`, and exported ZIPs include a matching `_headers` file that your static host must apply.

## Key patterns worth reading

- **Deterministic parallel reduction (`kernel.titan`):** `kernel.integrate_tile` is a pure 64-bit modular recurrence per tile, and `thread.map` returns `{TileResult}` in strict input index order (`res.tile_id == i`). Independent deterministic tile math combined with ordered reduction produces identical checksums and histograms across 1 and 4 workers (wall-clock speedup depends on host cores and scheduling).

- **Deadlock-free readiness handshake (`main.titan`):** In `run_cancellation_demo`, `parked_worker` sends `"active"` on `ready_tx` before blocking on `hold_rx:receive()`. A terminal listener on `worker:task()` closes `ready_tx` if the worker exits early, waking `ready_rx:receive_result()` with `when closed()` instead of hanging.

- **Unwind-proof worker retirement (`main.titan`):** A `defer if not retired then ... end` block cancels the child worker and waits via `await_task_terminal` (pairing `async.await_cleanup` with a post-attach `task:status():has_finished()` recheck), so no Web Worker leaks on error or Stop.

## Running and experimenting

Click **Run** in the Playground. Watch the 1-worker baseline and 4-worker parallel run both report `checksum=349995083` and `bins=513,511,509,517,512,510,513,511` with their wall times, followed by `[worker-running]` and `[cancel] demo-cancel confirmed`.

### Things to try

- Compare 2 workers alongside 1 and 4 by adding `run_pool(2, jobs)` in `main.titan` (leaving `kernel.WORKERS = 4` keeps the existing `4w` summary line accurate).
- Raise `ROUNDS` in `kernel.titan` (for example to `3000`) and comment out `kernel.verify_oracle` in `run_pool` (its expected checksum and bins are pinned to `ROUNDS = 1500`) while keeping the 1-worker vs. 4-worker parity check to compare wall times under heavier compute.
- Exercise a normal channel release in `run_cancellation_demo` (`main.titan`): replace `worker:cancel(...)` with `hold_tx:send("release")`, keep `worker:join()` and `retired = true`, replace the `when cancelled(reason)` check with `when succeeded(val)` asserting `val == "release"`, and print a release confirmation line.
