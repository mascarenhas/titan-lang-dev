# Orbital HUD

An interactive two-body Kepler orbit simulator pairing a resizable CUI control panel with custom `cui.draw` vector painting. As the satellite orbits Earth, you can reshape the semi-major axis and eccentricity in place, switch time warp (60×, 600×, or 3600×), drag the split divider, or pause the simulation clock.

## What it showcases

| Area | Highlights |
| --- | --- |
| Custom drawing | `cui.draw` (`draw.canvas`, `DrawList:circle`, `DrawList:polyline`, `DrawList:line`) |
| Layout | `cui.layout` (`split`, `column`, `card`, `row`) |
| Controls | `cui.controls` (`heading`, `button`, `segmented`, `slider`, `text`, `secondary`) |
| Frame pacing and theme | `Context:delta_time`, `Context:request_redraw`, `COLOR_ACCENT`, `THEME_DARK` |
| Window and math | `cui.app` (`app.create`, `App:run`), Newton-Raphson `solve_kepler` (`math`, `string`) |

## Code layout

| File | Role |
| --- | --- |
| `orbit.titan` | Two-body Kepler physics, simulation clock, and control panel (`Orbit`, `solve_kepler`) |
| `scene.titan` | Coordinate projection from km to canvas points and `DrawList` painter (`View`, `draw_orbit`) |
| `main.titan` | Split-pane screen, frame stepping, and CLI flags (`Screen`, `step`, `main`) |

On each frame, `main.titan` calls `step(ui, o)` to advance elapsed time since periapsis (`o.t`) when playing, then calls `Screen:build(ui)`. The left split pane renders `o:build_hud(ui)`, and the right pane reserves a `draw.canvas` whose paint closure invokes `scene.draw_orbit(d, o, w, h)` after layout settles.

## Key patterns worth reading

- **Delta-timed animation (`main.titan`):** While `o.playing` is true, `step(ui, o)` advances `o` by `ui:delta_time()` and requests another frame via `ui:request_redraw()`. Clicking **Pause** stops those application redraw requests immediately.

- **Mean-anomaly preservation on reshape (`orbit.titan`):** When a slider updates semi-major axis `a` or eccentricity `e`, `Orbit:reshape(a, e)` saves `t / self:period()` (normalized mean anomaly) and restores it for the new period. The satellite's screen position can shift with the new ellipse, while its fraction of the orbit stays continuous.

- **Stable widget ID across label changes (`orbit.titan`):** The toggle button switches between `"Pause###play"` and `"Play###play"`. CUI hashes only the suffix after `###` as the widget ID while displaying the prefix, preserving keyboard focus when toggling with `Space`.

- **Deferred `paint` callback (`scene.titan`, `main.titan`):** `draw.canvas` runs `scene.draw_orbit` during CUI's end-of-frame pass with final `(w, h)` dimensions. `View.for_orbit` fits the ellipse inside a 24-point margin, `View:point` flips orbital `+y` up to canvas `+y` down, and `DrawList` resolves semantic colors such as `cui.COLOR_ACCENT`.

## Running and experimenting

### In the Titan Playground

Click **Run** to launch the standalone `main.titan` split-pane simulator:

- **Reshape the orbit:** Drag **Eccentricity** and **Semi-major axis** sliders while the satellite moves.
- **Adjust playback:** Switch **60×**, **600×**, and **3600×** time warp, or click **Pause** to freeze motion.
- **Resize panes:** Drag the vertical divider between the control card and the orbit canvas.

### From the `titan-cui` repository

Checkout builds write to `build/<platform>-<profile>/` (`build/linux-production` on Linux with the default production profile). Set `TITAN_PATH_0_6` before launching a dynamic checkout binary:

```sh
make examples EXAMPLE=orbital-hud
export TITAN_PATH_0_6="$PWD/build/linux-production;;"
./build/linux-production/examples/orbital-hud/orbital-hud
./build/linux-production/examples/orbital-hud/orbital-hud --snapshot
```

CLI flags `--overlay` and `--mount=NAME` take effect on the browser target (native backends ignore them). Building browser pages with `make browser-examples` stages four hosting modes from `examples/web/orbital-hud/` into `build/browser-<profile>/www/orbital-hud/`:

- **`index.html`:** Full-viewport canvas.
- **`panel.html`:** Fixed 480×360 panel inside a scrolling article (`cui-panel.bindings.mjs`).
- **`overlay.html`:** Transparent canvas (`--overlay`) layered over a host-painted star field.
- **`hud.html` with `hud_main.browser.titan` (repository-only, excluded from Playground):** Uses `Orbit:build_hud` to build the panel and `cui.web.Hud:render` to compose it into a host-owned WebGL2 framebuffer (`cui-hud.bindings.mjs`).

Repository tests live under `examples/orbital-hud/tests/` (`make test`).

### Things to try

- Start in a high-eccentricity transfer orbit by changing `a = 26560.0` and `e = 0.74` in `Orbit.new()` (`orbit.titan`).
- Add a fourth warp factor (`14400` and `"14400×"`) to `WARPS` and `WARP_LABELS` in `orbit.titan`.
- Draw an apoapsis marker in `scene.draw_orbit` (`scene.titan`): compute `const ax, ay = v:point(-o:apoapsis(), 0.0)` and call `d:circle(ax, ay, MARKER_RADIUS, cui.rgb(0x22c55e))`.
