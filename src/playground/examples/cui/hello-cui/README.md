# Hello, CUI

A minimal immediate-mode window with a heading, a notification toggle switch, and a click counter. The same single-file Titan program opens a native desktop window and compiles to a WebAssembly browser canvas with no `foreign import` declarations or C headers.

## What it showcases

| Area | Highlights |
| --- | --- |
| Window lifecycle | `cui.app` (`app.create`, `App:run`, `App:close`) |
| Layout | `cui.layout` (`layout.column`, `layout.row`) with `cui.FILL` |
| Controls and icons | `cui.controls` (`heading`, `secondary`, `switch`, `button`, `text`), `icons.PLUS` |
| Variants and formatting | `cui.BUTTON_PRIMARY`, `string.format` |

## Code layout

Everything lives in `main.titan`:

- **`State` and `State.new()`:** Holds `clicks: integer` and `notify: boolean`, allowing callers to build the default state with `State()`.

- **`State:build(ui: cui.Context)`:** Describes one frame inside a `layout.column` (`pad = 32.0`, `gap = 16.0`, `width = cui.FILL`). Exported on the module so offscreen tests can drive the UI without opening a window.

- **`main(_args: {string}): integer`:** Opens a 480×360 window via `app.create`, registers `defer window:close()`, allocates `State()`, and runs `window:run`.

## Key patterns worth reading

- **Immediate-mode state updates:** CUI never owns your application data. On each frame, `controls.switch(ui, "Notifications", self.notify)` returns `(changed, notify)` and updates `self.notify` only when `changed` is true; `controls.button` returns `true` on the frame it is activated.

- **Deterministic cleanup with `defer`:** Pairing `app.create` with `defer window:close()` releases native window resources or browser DOM listeners on every exit path, including raised errors.

- **Target-neutral UI code:** Nothing in `main.titan` branches on native versus browser targets. Clicking **Click me** or pressing `Tab` then `Space` behaves the same on desktop and in the browser.

## Running and experimenting

### In the Titan Playground

Click **Run**. When a build imports `cui`, the Playground loads the `cui` library on demand and reuses a cached copy when available. Toggle **Notifications**, click **Click me**, or focus the canvas and navigate controls with `Tab` and `Space`.

### From the `titan-cui` repository

Checkout builds write to `build/<platform>-<profile>/` (`build/linux-production` on Linux with the default production profile). Set `TITAN_PATH_0_6` to that directory before launching a dynamic checkout binary:

```sh
make examples EXAMPLE=hello-cui
export TITAN_PATH_0_6="$PWD/build/linux-production;;"
./build/linux-production/examples/hello-cui/hello-cui

# Headless software PNG capture without a display
CUI_BACKEND=headless CUI_SCREENSHOT=hello.png ./build/linux-production/examples/hello-cui/hello-cui
```

With `titan-cui` installed in your Titan SDK, compile `examples/hello-cui/main.titan` directly:

```sh
titanc --tree examples/hello-cui -o build --exe build/hello-cui main
```

Repository offscreen tests live in `examples/hello-cui/tests/hello_test.titan` (`make test`). For the browser page, run `make browser-examples` and serve `build/browser-<profile>/www/hello-cui/` (`browser-production` for a production SDK).

### Things to try

- Set a dark theme and accent color in `app.create`: pass `theme = cui.THEME_DARK, accent = cui.ACCENT_VIOLET` in `main`.
- Disable **Click me** while notifications are off by adding `disabled = not self.notify` to `controls.button`.
- Add a second `controls.button(ui, "Reset")` inside the `layout.row` that resets `self.clicks = 0`.
