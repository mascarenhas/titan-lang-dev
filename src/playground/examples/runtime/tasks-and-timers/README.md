# Tasks and Timers

A console demonstration of Titan's cooperative concurrency runtime (`titan.async` and `titan.timer`). Five concurrent Tasks run together—three timed instrument probes, a channel logger, and a 75 ms heartbeat ticker—before `async.all_three` collects the probe results and explicit cancellation stops the heartbeat cleanly.

## What it showcases

| Area | Highlights |
| --- | --- |
| Cooperative Tasks | `async.run<|T, E|>`, `async.channel<|string|>(8)` |
| Structured joins | `async.all_three`, `async.join` |
| Cancellation | `Task:cancel`, `async.CancellationReason.simple` |
| Timers and tickers | `timer.sleep`, `timer.ticker`, `Ticker:tick`, `Ticker:close` |
| Console output | `io.print`, `strings.format` |

## Code layout

Everything lives in `main.titan`:

- **`start_probe(name, delay_ms, send)`:** Spawns an `async.Task<|string, value|>` that sleeps `delay_ms`, sends a formatted progress line on the channel, and returns `name .. ":ok"`.

- **`heartbeat` Task (`main`):** Runs `timer.ticker(75)` with `defer ticker:close()`, incrementing `ticks` and printing `[tick N] scheduler alive` until canceled.

- **`logger` Task (`main`):** Calls `receive()` three times on the bounded channel and prints each probe line as it arrives.

- **Join and shutdown (`main`):** Spawns `radar` (90 ms), `lidar` (150 ms), and `spectrometer` (210 ms), collects them via `async.all_three` and `async.join(logger)`, cancels `heartbeat`, and matches its terminal `TaskStatus`.

## Key patterns worth reading

- **Single-threaded cooperative scheduling:** All five Tasks share one Titan state and interleave only at suspension points (`timer.sleep`, `ticker:tick`, `receive`, `async.all_three`, `async.join`). Shared local `ticks` in `main` needs no lock because no two Tasks run at once.

- **Deterministic teardown on cancellation (`heartbeat`, `close_channel`):** When `heartbeat:cancel(...)` interrupts `ticker:tick()`, the Task unwinds through `defer ticker:close()` before reaching `cancelled(reason)`. Likewise, `defer close_channel()` closes the channel on every exit path from `main`.

- **`async.all_three` versus `async.join`:** `async.all_three(radar, lidar, spectro)` unwraps and returns the three `string` results directly, propagating failures. `async.join(heartbeat)` returns a tagged `TaskStatus` union so `main` can inspect `when cancelled(reason)` and `when simple(message)` without raising.

## Running and experimenting

Click **Run** in the Playground. Watch `[tick N]` lines interleave with the three timed probes, followed by `Joined results: radar:ok, lidar:ok, spectrometer:ok` and the clean heartbeat shutdown summary.

### Things to try

- Tighten the heartbeat interval from `timer.ticker(75)` to `timer.ticker(30)` and compare the tick count printed at shutdown.
- Observe channel backpressure: shrink `async.channel<|string|>(8)` to capacity `1`, add `timer.sleep(250)` before each `receive()` in `logger` (so sends at 90, 150, and 210 ms outrun the reader), and log immediately before and after `send(...)` in `start_probe`.
- Raise an error inside one probe when `delay_ms > 180` to see `async.all_three` propagate the failure (`all_three` does not cancel sibling Tasks itself, while `main`'s `defer close_channel()` still runs on unwind).
