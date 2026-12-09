# Caffeine Instrument

A pharmacokinetic caffeine simulator ported from CUI's `examples/caffeine.c`. It plots stacked dot-matrix bloodstream curves across a 24-hour day (06:00 to 06:00), places interactive cup events on a timeline track underneath, and estimates a last-cup cutoff rounded down to a quarter hour against a modeled 50 mg limit at 23:00 (an illustrative model, not a personal safety recommendation).

## What it showcases

| Area | Highlights |
| --- | --- |
| Instruments | `cui.instruments` (`dot_chart`, `DotSeries`, `event_track`, `readout`, `dot_display`) |
| Callouts and theme | `cui.ChartAnnotation`, `cui.ANNOTATION_X`, `cui.ANNOTATION_Y`, `cui.THEME_DARK` |
| Layout and text | `cui.layout` (`column`, `row`, `spacer`), `cui.controls.text` |
| Window and kinetics | `cui.app` (`app.create`, `App:run`), `math.exp`, `math.log`, `string.format` |

## Code layout

| File | Role |
| --- | --- |
| `main.titan` | Opens the 900×700 dark window and runs `Screen:build` (`main`) |
| `model.titan` | Caffeine kinetics, sorted cup list, and cutoff solver (`Model`, `Verdict`) |
| `view.titan` | Instrument layout capped at 880 points wide, annotations, and input wiring (`Screen`) |

The default schedule starts with three 95 mg cups at 08:00, 10:45, and 12:15 (last cup selected), giving a sampled peak that displays as 201 mg at 13:00, 53 mg at 23:00, and the verdict `LAST CUP BY 11:00`.

## Key patterns worth reading

- **Tagged union verdict (`model.titan`):** `union Verdict` models `empty()`, `cutoff(hour: float)`, and `over_limit()`. Both `Model:verdict_text()` and `Model:is_over()` use exhaustive `case` matching instead of string checks while preserving the exact display banners.

- **Bisection cutoff solver (`model.titan`):** Each cup follows a two-exponential absorption-elimination curve (`KE = math.log(2.0) / 5.0`, `KA = math.log(2.0) / 0.25`). Inside `Model:find_verdict()`, `prior = level_at(self.cups, n - 1, BEDTIME)` is evaluated once so the 40-step bisection loop uses scalar arithmetic only without copying `self.cups`.

- **Mutation-driven recomputation (`view.titan`):** `Model.new()` computes the initial curves once, and `Screen:build` calls `m:update()` only when clicking the chart pours a cup (`r.clicked`) or the track reports `track.changed`. Idle hover frames skip curve recomputation.

- **Preallocated curve buffers (`model.titan`):** `Model.new()` allocates `MAX_CUPS` (12) reusable arrays of `SAMPLES` (145) floats once so edits overwrite curves in place. The full frame still builds fresh series and annotations on each draw; the separate repository allocation test below isolates repeated widget calls with prebuilt inputs and reused result records.

## Running and experimenting

### In the Titan Playground

Click **Run** to open the interactive instrument:

- **Pour a cup:** Click the dot-matrix chart to add a cup snapped to the nearest quarter hour (up to 12 cups). Clicking near 16:00 adds a fourth cup after defaults that already exceed 50 mg at 23:00, turning the bottom banner blue (`OVER THE LINE EVEN WITHOUT THE LAST CUP`).
- **Move a cup:** Drag any dot on the event track below the chart and watch the stacked curves, peak callout, and bedtime readout follow immediately.
- **Remove a cup:** Double-click a dot on the event track.

### From the `titan-cui` repository

Checkout builds write to `build/<platform>-<profile>/` (`build/linux-production` on Linux with the default production profile). Set `TITAN_PATH_0_6` before launching a dynamic checkout binary:

```sh
make examples EXAMPLE=caffeine-instrument
export TITAN_PATH_0_6="$PWD/build/linux-production;;"
./build/linux-production/examples/caffeine-instrument/caffeine-instrument
```

Normal startup is already deterministic (`--snapshot` is accepted and ignored by `main`). Repository suites live under `examples/caffeine-instrument/tests/` (`make test`), including `alloc_test.titan` (which measures 0 Titan GC byte growth over 1,000 warmed `dot_chart` and `event_track` pairs with prebuilt inputs and reused `into` results). Run `make browser-examples` to build `build/browser-<profile>/www/caffeine-instrument/`.

### Things to try

- Change `HALF_LIFE` (`5.0`), `LIMIT_MG` (`50.0`), or `BEDTIME` (`23.0`) in `model.titan`. When changing `BEDTIME` or `LIMIT_MG`, update the fixed chart annotation labels in `view.titan` too (for example, `label = "BED " .. model.clock_text(model.BEDTIME)` and `label = strings.format("%.0f", model.LIMIT_MG)`).
- Edit the starting schedule `{ 8.0, 10.75, 12.25 }` in `Model.new()` (`model.titan`) to match your own day.
- Switch `ACCENT` in `view.titan` from `cui.ACCENT_BLUE` to `cui.ACCENT_AMBER` or `cui.ACCENT_GREEN`.
