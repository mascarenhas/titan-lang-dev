# 3D Gravity Assist (`titan-gpu` + `titan-cui`)

A portable 3D Cassini–Saturn–Titan orbital slingshot simulator built from **one unchanged
Titan source** that runs in a native window (OpenGL 3.3 Core / OpenGL ES 3.0) and in the
browser (WebGL2 WebAssembly) with no custom Wasm imports and no JavaScript in the providers
(the browser example ships only a thin static host page `host.mjs` that composes the generated
reflection grant manifests).

## Architecture

| File | Role |
| --- | --- |
| `orbit.titan` | Verbatim copy from the Three.js reference: symplectic 8-substep Velocity Verlet two-body + spacecraft solver, three calibrated missions, ballistic predictor, and mirrored `2W` ring-buffer indexing. |
| `textures.titan` | Verbatim copy from the Three.js reference: procedural RGBA textures for Saturn (256×128), Saturn's rings (256×4 with Cassini Division and Encke Gap), Titan (128×64), 460 star positions, and Titan's circular orbital track. |
| `scene.titan` | Portable `gpu` + `gpu.math` + `gpu.mesh` 3D renderer. Persistent simulation/camera/trail/guide state lives outside GPU objects so a lost WebGL2 context rebuilds cleanly on the new `gpu.Device` and continues the exact same trajectory. |
| `hud.titan` | Portable `cui.layout` + `cui.controls` + `cui.overlay` stacked HUD (`height = cui.FIT` overlay column over `cui.STACK`) and focus-trapping CUI Help sheet. |
| `main.titan` | Fixed-timestep accumulator (`1.4/60`), deterministic CLI/query flags (`--preset`, `--launch`, `--plan`, `--steps`, `--freeze`, `--frames`, `--guide`, `--opengl`, `--input-log`), keyboard + pointer + wheel input, and `dirty = false` idle pausing in Plan mode. |

## Parity with the Three.js + DOM Reference

- **Identical orbital physics and telemetry:** `orbit.titan` and `textures.titan` are byte-for-byte
  identical to the Three.js playground example. At Preset 1, 240 fixed steps without input, the
  mission time, spacecraft velocity, Δv gain, Saturn/Titan/gate distances, and HUD status line
  match the original identically.
- **Intentional lighting approximation:** The Three.js reference uses `MeshStandardMaterial`
  (metallic-roughness PBR) under four lights (ambient `0x4b4638` × 1.15, directional sun
  `0xfff4d6` × 2.3, directional fill `0x6e8599` × 0.45, and a point glow `0xf0e3b8` × 0.35 over
  radius 32). This portable renderer approximates that material in one linear-space shader using
  Lambert diffuse + Blinn-Phong specular with `FORMAT_RGBA8_SRGB` textures and sRGB output
  encoding.
- **Stated UI & accessibility difference:** The Three.js reference builds its HUD and Help modal
  with semantic HTML elements (`inert`, `aria-hidden`, DOM focus restoration) exposed to the
  browser accessibility tree. This port renders its HUD cards and Help sheet inside CUI's GPU
  canvas (focus trapping and focus restoration via `Viewport:focus` work inside CUI, but are not
  exposed to the DOM accessibility tree). That is why the Three.js + DOM example remains the
  accessible-DOM / `.d.ts` reference while this port demonstrates single-source native + browser
  GPU rendering.

## Controls

- **Drag** on the 3D viewport: orbit camera (`drag_dx`/`drag_dy`).
- **Mouse wheel** over the viewport: zoom camera (`wheel_y`).
- **Arrow keys** (viewport focused): orbit camera.
- **`Space` / `B` or hold `Burn +dv`:** Prograde thrust (+Δv, additive gold plume).
- **`Shift` / `X` or hold `Retro -dv`:** Retrograde brake (−Δv, orange plume).
- **`Q` / `E`:** 3D normal plane-change thrust (+Y / −Y, cyan plume).
- **`Enter` / `R` / `1`–`3`:** Launch, return to Plan mode, or switch mission presets.
- **`F` / `G` / `T`:** Toggle Follow Probe camera, toggle ballistic Guide curve, or cycle simulation speed.
- **`?` or `? Help`:** Open/close the Help sheet (`Esc` or `Close` restores viewport focus).

## Build and verify

From the repository root (with `CUI` / `CUI_BROWSER` pointing to `titan-cui` providers when not installed in the SDK):

```sh
make examples CUI=/path/to/titan-cui/build/linux-production
make browser-examples CUI_BROWSER=/path/to/titan-cui/build/browser-production/provider
make gravity-test CUI=/path/to/titan-cui/build/linux-production CUI_BROWSER=/path/to/titan-cui/build/browser-production/provider CHROME=/path/to/chrome-headless-shell
```
