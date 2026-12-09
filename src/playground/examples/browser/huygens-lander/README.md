# Huygens Landing on Titan

A 2D pixel-art atmospheric descent game running in Titan WebAssembly on an HTML5 Canvas 2D surface. You pilot the Huygens probe through Titan's dithered tholin haze, altitude-stratified winds, and methane lakes—jettisoning the parachute to fire the retro thruster and land softly on `ADIRI` (1×), `XANADU` (2×), or `SHANGRI-LA` (3×)—with typed `canvas.d.ts` bindings and zero handwritten JavaScript.

## What it showcases

| Area | Highlights |
| --- | --- |
| Typed `.d.ts` bindings | `canvas.d.ts` (`@titan-root`, `@titan-caps`, `@titan-options`, `@titan-path`) |
| Baked RGBA surfaces | `browser.image_data_from_rgba`, `put_image_data`, `draw_image` |
| Events and frame loop | `browser.listen_raf`, `listen_dom_events`, `CoalescingSubscription` |
| Resource ownership | `browser.HandleScope`, `defer`, `Renderer:close`, `Assets:close` |
| State machine | `union Phase`, `case`, `const` Arrays, private `local` record fields |

## Code layout

| File | Role |
| --- | --- |
| `canvas.d.ts` | Canvas 2D, DOM, and `Window.matchMedia` bindings (`root`, `stageCanvas`) |
| `physics.titan` | Descent physics, terrain, pads, lakes, scoring (`Phase`, `Probe`) |
| `assets.titan` | Procedural RGBA layers and sprites (`Surface`, `BAYER4`, `Assets.build`) |
| `render.titan` | 2D compositor, 24-slot particle pool, state cache, DOM chrome (`Renderer`) |
| `main.titan` | Mission loop, `WIND_PRESETS`, `PointerHold`, `InputState`, `open_frames` |

```text
listen_raf (display-paced) ──► dt <= 0.05 s ──► Probe:step(dt, ctrl)
                                                       │
  display 640×400 ◄── 2× blit ◄── 320×200 buf_ctx ◄────┴── spawn_fx / step_fx
```

### Descent rules and phases

`physics.Phase` moves through four explicit states:

```text
chute(canopy) ──[thrust]──► retro() ──[ground]──► landed(pad, score)
      │                                       └──► crashed(reason, in_lake)
      └─────────────────────[ground]─────────────► landed | crashed
```

- **Landing pads and score:** Touch down inside `ADIRI` (1×), `XANADU` (2×), or `SHANGRI-LA` (3×) with vertical speed `vy <= 20.0`, lateral speed `|vx| <= 14.0`, and tilt `|angle| <= 0.30`. Score is `pad.multiplier * (100 + floor(fuel * 2) + floor((SAFE_VY - vy) * 5))`.
- **Hazards:** Landing in `Kraken Mare` or `Ligeia Mare` triggers a lake splashdown (`in_lake = true`), missing a pad hits rocky water-ice slopes, and fuel drains at `FUEL_BURN = 22.0` per second while thrusting.

## Key patterns worth reading

- **Baked RGBA offscreen canvases (`assets.titan`, `render.titan`):** At startup, `Assets.build` bakes assets such as the 4×4 `BAYER4`-dithered sky and palette-mapped sprites into reusable offscreen canvases via `ImageData`. `Renderer` composites the assets with `draw_image` onto the 320×200 buffer.

- **Reducing JS bridge traffic (`render.titan`):** `Renderer` caches `last_fill`, `last_alpha`, `last_stroke`, `last_line_width`, `last_font`, `last_align`, and `last_hud` to skip unchanged setters. The 24-slot swap-remove particle pool draws batched by a `color_id` bitmask so each active color sets `fillStyle` at most once per frame.

- **Single-call style writes via `@titan-path` (`canvas.d.ts`, `render.titan`):** Annotating `HTMLElement.setCssText` with `@titan-path set style.cssText` assigns inline CSS in one bridge call without allocating or closing an intermediate `CSSStyleDeclaration` handle.

- **Reduced motion and multi-pointer controls (`main.titan`, `render.titan`):** When `win:match_media("(prefers-reduced-motion: reduce)")` matches, the descent starts paused until you click **Play** or press any gameplay control. Window `blur` and `visibilitychange` clear stuck keys, and `PointerHold` tracks concurrent pointer IDs plus `0.18 s` keyboard tap pulses cleanly.

## Running and experimenting

Click **Run** in the Playground, then focus the canvas or use the buttons underneath:

- **Tilt left or right:** `A` or `D`, `ArrowLeft` or `ArrowRight`, or hold **Tilt Left** or **Tilt Right**.
- **Cut parachute and fire retro thruster:** `W`, `ArrowUp`, `Space`, or hold **Retro / Cut Chute**.
- **New drop (cycles five wind presets):** `R` or click **New Drop** (thrust also resets after about 0.7 simulation seconds following touchdown, splash, or crash).

### Things to try

- Tune landing difficulty by editing `GRAVITY` (`18.0`), `THRUST_ACC` (`52.0`), `SAFE_VY` (`20.0`), or `FUEL_BURN` (`22.0`) in `physics.titan`.
- Edit `WIND_PRESETS` in `main.titan` (`{ 7.5, 5.0, -4.5, 9.5, 3.0 }`) to test calm air (`0.0`) or strong opposing gusts (`-12.0`).
- Redesign the probe or parachute sprites by editing the ASCII-mapped `PROBE_SPRITE`, `CHUTE_SPRITE`, or `PALETTE` constants in `assets.titan`.
