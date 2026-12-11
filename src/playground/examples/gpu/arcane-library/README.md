# Arcane Library: a live isometric dungeon with titan-gpu and titan-cui

This example is a zoomable isometric dungeon with a candlelit library. It is drawn live with
[titan-gpu](../..) inside a `titan-cui` window, and one Titan source
runs both as a native window (OpenGL 3.3 core / OpenGL ES 3) and in the browser (WebGL2).
The art comes from Kenney's CC0 *Isometric Dungeon* and *Isometric Library* packs (see
[assets/LICENSE-ASSETS.txt](assets/LICENSE-ASSETS.txt)).

- **Explorer.** Move along the isometric tile axes with WASD, the arrow keys, or the four arrow
  buttons along the bottom of the screen (tap to step one tile, hold to walk continuously) —
  W/Up (up-right), S/Down (down-left), A/Left (up-left), D/Right (down-right), or combine two keys
  for tile diagonals (click the scene once to give it the keyboard) — or click/tap a floor tile to
  walk there along a route. The *Patrol* switch walks a loop through every room. The sprite faces
  the ten-frame run cycle that follows the distance walked; it shows the idle frame when standing
  still.
- **Camera & HUD.** The mouse wheel, two-finger pinch, `+`/`-`, or the Zoom slider zoom from 0.4×
  to 6.0× (wheel and pinch zoom around the pointer/midpoint). *Overview* shows the whole map.
  Dragging pans and frees the camera; *Follow explorer* brings it back to the explorer. *Hide*
  collapses both overlay cards to a compact top-left *HUD* button for small or phone viewports.
- **Lighting.** Every candle and the explorer's lantern cast real hard shadows past walls,
  pillars and bookcases. *Ambient* sets how dark unlit rooms are, *Lantern radius* sets the
  lantern's reach, and *Sightline overlay* draws the wall segments, the light polygons and the
  current route.
- **Cutaway.** Walls, columns and bookcases standing between the camera and the explorer fade
  tile by tile, but they keep casting their full shadows.

## Building and running

The example is an ordinary consumer of the two libraries' compiled providers. It imports
`gpu`, `gpu.batch` and `gpu.cui` from titan-gpu, and `cui` from titan-cui 0.3.0. None of
either library is compiled here. The scripts take the providers from the checkouts' build
directories; set `GPU_ROOT` or `CUI_ROOT` to use other checkouts:

```sh
./build-native.sh      # build/native/arcane-library (gpu.so, cui.so on TITAN_PATH_0_6)
./build-browser.sh     # build/browser/www/ (index.html, arcane-library.mjs/.wasm, grants)
./lint.sh              # strict lint, native and browser
```

Run the native program in a desktop session, or headless:

```sh
TITAN_PATH_0_6="$GPU_ROOT/build/linux-production;$CUI_ROOT/build/linux-production;;" \
  build/native/arcane-library
tools/capture-native.sh NAME FRAMES [flags]    # Xvfb + X11 -> shots/NAME.png
tools/capture-wayland.sh NAME FRAMES [flags]   # cage + Wayland -> shots/NAME.png
tools/input-test.sh                            # real X11 input through xdotool
```

For the browser, serve `build/browser/www/` over HTTP and open `index.html`. Program flags go
in the query string, for example `index.html?args=--patrol,--zoom=1.3`.
`node tools/capture-browser.mjs shots [scene]...` drives headless Chromium. It captures the same
scenes as the native scripts, plus `input` (trusted pointer, wheel and key events) and `loss`
(`WEBGL_lose_context` lose and restore; the scene comes back on a new device).

Flags:

| Flag | Effect |
|---|---|
| `--patrol` | Start walking the patrol loop. |
| `--zoom=Z` | Start zoom. |
| `--free` | Start with the free camera. |
| `--no-hud` | Start with both overlay cards collapsed to the top-left HUD button. |
| `--nocut` | Start with the cutaway off. |
| `--ambient=A` | Start ambient level. |
| `--at=X,Y` | Start position. |
| `--unlit` | Draw without the lightmap. |
| `--frames=N` | Quit after N fixed steps. |
| `--freeze=N` | Take fixed steps, then stop time at frame N and keep drawing (browser captures). |
| `--input-log` | Print input events. |

## How it is drawn

Nothing is pre-rendered. Each frame, `renderer`:

1. Walks the floor tiles, carpets, wall pieces, corners, columns, props and the explorer's
   current animation frame in depth order. It culls whatever is off screen and writes one quad
   per sprite into a dynamic vertex buffer (about 500 quads for the whole map). Each vertex
   carries its position, texture coordinates, an opacity (for the cutaway) and the *ground point*
   under it. A floor texel's ground point is the point it shows; an upright sprite's texels share
   the ground point of the sprite's base line.
2. Computes the visibility polygon of every light against the 101 merged wall and prop segments
   on the CPU (rays at segment endpoints, segments clipped to each light's square). It draws them
   as indexed triangle fans into a top-down **lightmap** `gpu.Target` (48 texels per tile), with a
   radial falloff and a warm flicker, starting from the ambient color.
3. Draws the sprite batch into a screen-size **light buffer**. Each covered pixel takes the
   lightmap's value at its ground point.
4. Draws the picture into the viewport's opaque target, which is the texture of a CUI Image. It
   draws the sprites premultiplied, then multiplies the light buffer in (`gpu.BLEND_MULTIPLY`),
   then adds the flame halos (`gpu.BLEND_ADDITIVE`), then the optional sightline lines.

That is five or six draw calls a frame. CUI then shows the Image with zero copies, behind its own
controls. A `gpu.cui.Viewport` provides the target and the canvas. It reports pointer, drag,
wheel and keyboard focus through `Interaction`. The control panel stacked over it uses
`height = cui.FIT`; at its default height it would cover the canvas and take its pointer
input.

### The atlas

`tools/pack_atlas.py` reads the level in `src/level.titan` and keeps only the sprites
the level uses, plus wall corners and joints and the explorer's 8 × 11 frames: 148 sprites in
all. It trims each sprite to its visible pixels, scales it to 50 %, premultiplies it, and
records its pivot (the ground point of its tile, or the explorer's soles). It packs the sprites
on an 8-pixel grid with gutters, quantizes them to a 256-color palette, and writes the palette
indices as raw DEFLATE in base64 into `src/atlas_data.titan`. The result is 1024 × 872
pixels and 264 KB deflated.

At start-up, the pure-Titan `inflate` decodes the atlas in about 0.1 s, with no file
system, image decoder or JavaScript. The GPU then expands it: an `FORMAT_R8` index texture and a
256 × 1 palette texture become RGBA through `texelFetch` in one full-screen pass.

### Zooming without mipmaps

titan-gpu v1 has no mipmaps, so the example makes its own levels. Two more full-screen passes
average 2 × 2 texels (`texelFetch`, `gl_VertexID` triangle, no vertex buffer) into textures of
half and quarter size. The renderer samples whichever level is closest to 1:1 at the current
zoom. Because sprites sit on an 8-pixel grid with 8-pixel gutters, the quarter level still has
2-pixel gutters, so no sprite bleeds into another.

### Files

| File | Contents |
|---|---|
| `src/main.titan` | Window, CUI overlay, input, camera, main loop. |
| `src/level.titan` | The floorplan, as text. |
| `src/map.titan` | Parses the level: walls per tile edge, depth keys, sight and walking segments, routes, collision. |
| `src/sight.titan` | Visibility polygons. |
| `src/explorer.titan` | Movement, facing, run cycle, routes, patrol. |
| `src/atlas.titan` | Sprite table, decode, GPU expansion and level chain. |
| `src/atlas_data.titan` | Generated: the packed atlas. |
| `src/inflate.titan` | base64 and DEFLATE decoders. |
| `src/renderer.titan` | The passes above. |
| `web/index.html`, `web/host.mjs` | Browser host page. |
| `tools/` | Atlas packer and level preview (Python), plus capture scripts: X11, Wayland, X11 input, Chromium. |
