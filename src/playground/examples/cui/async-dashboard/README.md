# Async Telemetry Dashboard

A live service monitoring dashboard driven offline by two cooperative `async` Tasks and a bounded channel. Every 500 ms, a producer Task encodes deterministic seeded metrics as JSON and a decoder Task parses them via `titan.json` and `titan.reflect`. The window displays sparkline KPI cards, an area line chart, a sortable services table, a burst event log, and a `Ctrl+K` (`⌘K` on macOS) command palette.

## What it showcases

| Area | Highlights |
| --- | --- |
| Async pipeline | `async.run`, `async.channel`, `Task:add_terminal_listener`, `timer.sleep` |
| Typed JSON | `json.encode`, `json.decode`, `reflect.NamedType`, `reflect.Type.is_named` |
| Managed views & commands | `cui.views` (`Table`, `Column`), `cui.commands.Palette`, `cui.navigation` |
| Metrics and charts | `cui.controls.metric`, `cui.charts.line_chart`, `cui.navigation.status_bar` |
| Window wake | `cui.app` (`app.create`, `App:request_redraw`), `MOD_PRIMARY` + `KEY_K` |

## Code layout

| File | Role |
| --- | --- |
| `main.titan` | CLI `--snapshot`, window setup, and LIFO teardown (`main`, `snapshot_model`) |
| `telemetry.titan` | Seeded generator, JSON codec, and feed Tasks (`Source`, `Feed`, `decode`) |
| `model.titan` | Fixed-capacity ring buffer, burst detector, and KPIs (`Model`, `Kpis`) |
| `view.titan` | Sidebar, Overview, `views.Table` Services, Events, and `commands.Palette` (`Screen`) |

```text
Producer Task: timer.sleep(500) → Source:line() [JSON]
      │
      ▼  async.channel<|string|>(8)
Decoder Task:  decode(line) → check generation → Model:push(sample) → window:request_redraw()
      │
      ▼  next UI frame
Screen:build(ui) reads Model ring, KPIs, and event log; updates views.Table only on new samples
```

## Key patterns worth reading

- **Instant pause with generation guards (`telemetry.titan`):** Clicking **Pause** calls `Feed:pause()`, which increments `self.generation`, cancels both Tasks, and closes the channel to discard unread lines immediately. Because the decoder checks `self.generation ~= gen` before delivering, no stale sample arrives after pause.

- **Event-driven wakeups (`main.titan`):** Pausing stops the feed's redraw requests. A settled idle window in the native `embedded` or browser `browser` wait mode needs no periodic frames (input and CUI deadlines can still wake it, while Cocoa and Win32 use bounded waits).

- **Cancellation-safe Task settlement (`telemetry.titan`, `main.titan`):** `main` defers `window:close()` before `feed:stop()`, so LIFO teardown settles every background Task before destroying the window. Inside `settle(task)`, `async.await_cleanup` installs a `Task:add_terminal_listener` and rechecks `task:status():has_finished()` to close the attach race.

- **Managed table and action-bearing palette (`view.titan`):** `Screen.rows` (`views.Table<|telemetry.ServiceSample|>`) owns sorting via typed `views.Column` descriptors (`NAME`, `RPS`, `P95`, `ERRORS`) and only calls `set_rows(latest.services)` when a new sample arrives (`latest ~= self.shown`), avoiding per-frame re-sorts. `Screen.palette` (`commands.Palette`) pairs each command with its closure and opens on `Ctrl+K` (`⌘K` on macOS) inside a single `self.palette:show(ui, "palette", cui.MOD_PRIMARY, cui.KEY_K)` call.

## Running and experimenting

### In the Titan Playground

Click **Run** to watch seeded telemetry arrive every 500 ms:

- **Switch views:** Use the left sidebar to jump between **Overview**, **Services**, and **Events**.
- **Sort services:** Click any column header on **Services** to sort or reverse order.
- **Pause and resume:** Click **Pause** or **Resume** in the header to toggle live sampling.
- **Command palette:** Focus the canvas, press `Ctrl+K` (`⌘K` on macOS), and search for `pause` or `latency` to select **Pause or resume telemetry** or **Sort services by latency**.

### From the `titan-cui` repository

Checkout builds write to `build/<platform>-<profile>/` (`build/linux-production` on Linux with the default production profile). Set `TITAN_PATH_0_6` before launching a dynamic checkout binary:

```sh
make examples EXAMPLE=async-dashboard
export TITAN_PATH_0_6="$PWD/build/linux-production;;"
./build/linux-production/examples/async-dashboard/async-dashboard

# Deterministic 120-sample paused snapshot (no background Tasks)
./build/linux-production/examples/async-dashboard/async-dashboard --snapshot
```

Repository suites live under `examples/async-dashboard/tests/` (`make test`). Run `make browser-examples` to build `build/browser-<profile>/www/async-dashboard/` (supporting `?snapshot`).

### Things to try

- Speed up telemetry delivery by changing `INTERVAL_MS` in `main.titan` from `500` to `150` so bursts (every 37 ticks) appear sooner in the **Events** badge.
- Lower the burst threshold in `Model:push` (`model.titan`) from `1.5` to `1.2`, or add a seventh service entry to `SERVICES`, `BASE_RPS`, and `BASE_P95` in `telemetry.titan`.
- Add a sixth palette command in `Screen.new` (`view.titan`): `s.palette:add { title = "Sort services by errors", icon = icons.CIRCLE_ALERT, group = "Telemetry", run = function () m.section = model.SECTION_SERVICES; s.rows:sort_by(ERRORS, true) end }`.
