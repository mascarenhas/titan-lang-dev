# Options and Maps

A console telemetry aggregator demonstrating how Titan tracks whether a value may be `nil` at compile time. The program parses raw `"<sensor> <temp_k>"` packets—some missing a numeric reading and one malformed—into per-sensor counts and mean temperatures, then probes an absent Map key safely.

## What it showcases

| Area | Highlights |
| --- | --- |
| Option types (`T?`) | `Reading.temp_k: float?`, `parse_packet(): Reading?`, `mean_temp(): float?` |
| Nil-preserving locals | `local sep?`, `local seen?`, `local avg?`, `local missing?` |
| Typed Maps (`{K: V}`) | `counts: {string: integer}`, `temp_sums: {string: float}` |
| Read-only array views | `summarize(packets: const? {string})` |
| Flow narrowing | `if parsed ~= nil then temp_k = parsed as float end` |
| Parsing helpers | `strings.find`, `strings.sub`, `strings.format`, `math.tonumber` |

## Code layout

Everything lives in `main.titan`:

- **Types (`Reading`, `Summary`):** `Reading` stores a sensor name and optional Kelvin temperature (`temp_k: float?`). `Summary` pairs three aggregation Maps (`counts`, `temp_sums`, `temp_hits`) with an `order: {string}` array.

- **`parse_packet(line: string): Reading?`:** Splits a line on its first space (`strings.find` matches literals) and parses the temperature with `math.tonumber`.

- **`summarize(packets: const? {string}): Summary`:** Aggregates valid packets into `Summary`, recording each sensor's first appearance in `order`.

- **`Summary:mean_temp(sensor: string): float?` and `main`:** Computes mean temperatures, prints the sensor report, and looks up the absent `"camera"` key.

## Key patterns worth reading

- **Why `local seen? = counts[name]` needs `?`:** Indexing a Titan Map `{K: V}` yields `V?`. A plain `local seen = counts[name]` unwraps to `integer` and raises on `nil` (used intentionally when `name` comes from `report.order`), whereas `?` preserves `integer?` for explicit `nil` checks or `(seen or 0) + 1`.

- **Deterministic report order (`Summary.order`):** Titan Maps do not guarantee iteration order. Appending each key to `order` the first time `seen == nil` keeps printed rows in first-seen order (`radar`, `altimeter`, `spectrometer`, `magnetometer`).

- **Two levels of optionality:** `parse_packet` returns `nil` to discard malformed lines (`"malformed-packet"`), while `Reading.temp_k: float?` lets a valid packet with a missing reading (`"spectrometer -"`) still increment its packet count without skewing temperature means.

## Running and experimenting

Click **Run** in the Playground to print the four-sensor summary (including `radar` with `3` packets and `93.33 K`, and `spectrometer` with `1` packet and `n/a`) plus the absent `"camera"` count.

### Things to try

- Append `"spectrometer 91.8"` to `packets` in `main` and watch `spectrometer` change from `n/a` to `91.80 K` with `2` packets.
- Remove `?` from `local missing? = report.counts["camera"]` in `main` to observe Titan's runtime `nil`-unwrap error on an absent Map key.
- Track temperature ranges: add `const min_temps: {string: float}` and `const max_temps: {string: float}` to `Summary` and its `Summary(...)` constructor call, initialize both Maps in `summarize`, seed each sensor from its first numeric reading, and print `n/a` when absent.
