# Errors and Traces

A console walkthrough of Titan's structured error handling, deterministic `defer` cleanup, type-tested `catch` recovery, and source-mapped stack traces. The program runs three telemetry scenarios: a valid frame, an invalid frame recovered after `defer` closes its handle, and an intentional uncaught Titan error whose frames link back into `main.titan`.

## What it showcases

| Area | Highlights |
| --- | --- |
| Typed error records | `record TelemetryError` (`code`, `frame`, `detail`) |
| Deterministic cleanup | `defer link:close()` inside `read_safely` |
| Scoped recovery | `catch` with `if error is TelemetryError then` |
| Stack-preserving re-raise | Bare `raise` re-throwing unexpected errors |
| Source-mapped traces | Uncaught `analyze_pass` → `verify_altitude` call chain |

## Code layout

Everything lives in `main.titan`:

- **Records (`TelemetryError`, `Link`):** `TelemetryError` carries `code`, `frame`, and `detail`. `Link` models a stream handle whose `Link:close()` logs `[defer] closed link <name>` once.

- **`decode_frame` and `read_safely`:** `read_safely` opens `Link`, registers `defer link:close()`, calls `decode_frame`, and catches `TelemetryError` to return `"recovered with fallback altitude"`.

- **`verify_altitude` and `analyze_pass`:** A two-frame call chain that raises a formatted string on negative altitude without catching it.

- **`SHOW_UNCAUGHT_TRACE` and `main`:** Runs valid frame `#16`, recovered frame `#17`, and—while `SHOW_UNCAUGHT_TRACE` is `true`—uncaught frame `#42`.

## Key patterns worth reading

- **`defer` runs before `catch` (`read_safely`):** In Scenario 2, `[defer] closed link downlink-17` prints *before* `[catch] BAD_ALTITUDE on frame #17`. Titan unwinds deferred cleanups as control leaves the failing body, so `catch` always sees already-closed handles.

- **Type-narrowing `error` with `is` (`read_safely`):** Inside `catch`, `error` has dynamic type `value`. Checking `if error is TelemetryError then` narrows `local err: TelemetryError = error` statically, while any other error hits the bare `raise` in `read_safely` and keeps its original traceback.

- **Clickable browser stack traces (`analyze_pass`, `verify_altitude`):** The Playground generates a `.wasm.trace.gz` table during linking so raised Titan errors resolve back to numbered source frames (`verify_altitude`, `analyze_pass`, `main`). Every author frame that matches a project file links directly to that line in the editor.

## Running and experimenting

Click **Run** in the Playground. Scenarios 1 and 2 print normal output and recovery logs, and Scenario 3 intentionally exits with an uncaught error showing clickable `main.titan` frames in the console pane.

### Things to try

- Flip `SHOW_UNCAUGHT_TRACE` in `main.titan` from `true` to `false` and run again to observe a clean exit (`0`).
- Test the bare `raise` rethrow path: add `if altitude_km > 1000.0 then raise "altitude out of range" end` before `decode_frame`'s return, and replace `io.print(analyze_pass(42, -12.5))` in `main` with `io.print(read_safely(18, 1200.0))` to watch `downlink-18` close while the unexpected string error propagates.
- Register two `defer` calls inside `read_safely` to observe last-in first-out (LIFO) cleanup order.
