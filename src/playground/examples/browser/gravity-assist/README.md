# 3D Gravity Assist Simulator

An interactive 3D restricted three-body orbital simulator rendered in Three.js and driven entirely from Titan WebAssembly. You launch Cassini from Saturn's inner system toward Titan across three calibrated missions, firing prograde, retrograde, and normal burns—or tuning launch sliders in Plan mode—to slingshot past Titan and thread a rotating 3D beacon gate.

## What it showcases

| Area | Highlights |
| --- | --- |
| Cross-file `.d.ts` | `three.d.ts` (`import * as THREE from "three"`), `dom.d.ts`, no `bindings.js` |
| Symplectic 3D physics | `orbit.Craft:step` (8-substep Verlet), `gravity_accel`, `predict_path` |
| Procedural GPU assets | `textures.build_*`, `typed_array_alloc`, `typed_array_write_bytes` |
| Coalesced browser input | `listen_dom_events` (`replace`, `accumulate`), `listen_resize`, `listen_raf` |
| LIFO GPU cleanup | `browser.HandleScope` (`track_handle` + `track_cleanup` `.dispose()`) |

## Code layout

| File | Role |
| --- | --- |
| `dom.d.ts` | DOM, range slider, `inert`, and `matchMedia` bindings (`root`, `canvas`) |
| `three.d.ts` | Three.js bindings with `@titan-path` setters and `@titan-own` renderer |
| `orbit.titan` | Saturn and Titan gravity, Verlet `Craft`, `FIXED_TICK_DT`, 3 presets |
| `textures.titan` | Procedural Saturn, ring (Cassini and Encke gaps), Titan, starfield data |
| `scene.titan` | Three.js scene graph, plume, mirrored trail, camera, GPU disposal (`Scene`) |
| `hud.titan` | Scoped CSS, 4 sliders, thruster indicator, accessible Help modal (`Hud`) |
| `main.titan` | Fixed-step accumulator (`SPEED_MULTS`), coalesced listeners, rAF loop (`App`) |

```text
dom.d.ts ──► dom ──┬──► hud.titan (sliders, Help modal) ──┐
                   │                                      ├──► main.titan (App)
three.d.ts ► three ┴──► scene.titan ◄── textures.titan    │         │
                             ▲                            │         ▼
                             └────────── orbit.titan ◄────┴── listen_raf loop
```

### Compiler `.d.ts` bindings and mission phases

The Playground compiles `dom.d.ts` and `three.d.ts` in memory into typed Titan modules and capability manifests—cross-referencing `HTMLCanvasElement` across both files with zero handwritten `bindings.js`.

`orbit.MissionPhase` governs Plan versus Flight outcomes:

- **`planning()`:** Adjusting any slider enters Plan mode (`FUEL 100%`), where paused frames skip redundant renders unless the camera or controls change.
- **`flying(...)`:** Launching advances `Craft:step` in fixed `orbit.FIXED_TICK_DT` (`1.4 / 60.0`) steps (`SPEED_MULTS` scales real-time accumulation, not step size).
- **Terminal outcomes:** Passing inside `GATE_RADIUS` (`1.55`) wins `intercept` (scoring Δv and remaining fuel); hitting Saturn (`r <= 1.85`) or Titan (`d <= 0.55`) ends in `captured`; crossing `ESCAPE_R` (`26.0`) ends in `escaped`.

## Key patterns worth reading

- **Mirrored ring buffer for O(1) draw-range selection (`orbit.titan`, `scene.titan`):** Writing each new trail vertex at both `slot` and `slot + 1200` inside a 2,400-vertex `Float32Array` lets Three.js draw 1,200 contiguous vertices from `slot + 1` once full without shifting data. `Scene:append_trail` stages packed `<fff` position and color bytes during physics ticks, and `Scene:flush_trail` batches separate position and color writes once per rendered frame (four transfers without wrap, six when wrapping) with matching `add_update_range` spans.

- **Single-hop Three.js setters via `@titan-path` (`three.d.ts`, `scene.titan`):** Annotating `setPosition`, `setRotation`, `setScale`, and `setColorHex` with `@titan-path call position.set` (and siblings) updates transforms in one bridge call without allocating temporary `Vector3`, `Euler`, or `Color` handles.

- **LIFO GPU disposal ordering (`scene.titan`):** `track_geom`, `track_mat`, and `track_tex` call `scope:track_handle(...)` *before* `scope:track_cleanup(function () x:dispose() end)`. Because `HandleScope:close()` runs cleanups in reverse order, Three.js `.dispose()` calls execute while handles are still live and release the handle slots afterward.

- **Coalesced listeners and accessible Help modal (`main.titan`, `hud.titan`):** `pointermove` uses `coalesce = "replace"` and `wheel` uses `coalesce = "accumulate"` to prevent input backlogs during display-paced rAF frames. Opening Help (`?`) marks background containers `inert = true` and `aria-hidden="true"` and restores focus on close.

## Running and experimenting

Click **Run** in the Playground. An unpowered coast on Preset 1 hits Titan (`CAPTURED`); fire short prograde burns in flight—or toggle **Guide: ON**, press `R` for **Plan**, and tune the four sliders—to slingshot through the green 3D beacon gate (`INTERCEPT`):

- **Mission presets:** Press `1` (Titan Slingshot), `2` (3D Polar Slingshot), `3` (Ring-Dive Gravity Brake), or click the top-right buttons.
- **Thrust:** `Space` or `B` (or **Burn +Δv**) for prograde gold plume, `Shift` or `X` (or **Retro -Δv**) for retrograde orange plume, `Q` or `E` for normal `+Y` and `-Y` cyan plume.
- **Camera:** Drag the canvas or hold Arrow keys to orbit (0% fuel), scroll to zoom, or click the **Orbit Saturn** / **Follow Probe** toggle button.
- **Flight controls:** Press `Enter` to launch, `R` to return to **Plan**, cycle **Speed** (`0.5x`–`4x`), toggle **Guide** for the ballistic curve, or press `?` for Help.

### Things to try

- Shorten or lengthen the flown trail in `scene.titan` (for example, set `TRAIL_WINDOW` to `600` and `TRAIL_CAPACITY` to `1200`, keeping the backing capacity at twice the visible window), or tweak Preset 1's `speed` and `gate` coordinates in `orbit.make_preset`.
- Raise `BURN_ACC` (`2.6`) for stronger thrust or lower `FUEL_BURN_RATE` (`28.0`) for longer burn duration in `orbit.titan`.
- Adjust the Cassini Division (`0.56..0.64`) and Encke Gap (`0.86`) bands in `textures.build_ring_rgba` (`textures.titan`), or raise `STAR_COUNT` (`460`).
