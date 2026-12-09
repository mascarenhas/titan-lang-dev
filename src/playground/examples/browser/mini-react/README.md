# Mini-React

A browser virtual DOM runtime and interactive flight-checklist application written in pure Titan with zero handwritten JavaScript. It implements `useState`, `useEffect` (with cleanup), positional tree diffing, live DOM property syncing, and a cooperative `timer.ticker` stopwatch—driven directly through `dom.d.ts` bindings and `browser.HandleScope`.

## What it showcases

| Area | Highlights |
| --- | --- |
| Typed `.d.ts` bindings | `dom.d.ts` (`@titan-root`, `@titan-caps domObserve domPrevent`) |
| Virtual DOM and hooks | `react.VNode`, `react.useState<|T|>`, `react.useEffect`, `react.render` |
| Named-argument UI DSL | `react.section`, `react.header`, `react.input`, `react.button`, `react.el` |
| Events and async | `browser.listen_dom_events`, `async.suspend`, `ResumeToken`, `timer.ticker` |
| Resource ownership | `browser.HandleScope`, `track_cleanup`, `defer` |

## Code layout

| File | Role |
| --- | --- |
| `dom.d.ts` | Curated DOM slice (`Node`, `HTMLElement`, `HTMLInputElement`, `Document`) |
| `styles.titan` | Theme-aware CSS (`CSS`) using `light-dark(...)` tokens on `.mr-stage` |
| `react.titan` | `VNode`, hooks (`useState`, `useEffect`), `Shell`, reconciler, `render` |
| `main.titan` | Cassini Flight Checklist (`Task`, list helpers, `App`, `main`) |

```text
App() ──► VNode snapshot ──► patch() diffs DOM ──► flush_effects()
  ▲                                                      │
  │                                                      ▼
wake() ◄── event_queue / set_state ◄── listen_dom_events / timer.ticker
  │                                                      │
  └──────────── async.suspend(ResumeToken) ◄─────────────┘
```

At startup, `main.titan` calls `react.render(App)`. `Shell.mount` attaches `<style>`, `.mr-stage`, `.mr-app`, and `.mr-status` to `dom.root()`, commits the initial tree, and parks the main Task on `async.suspend` until a DOM event or timer update calls `wake()`.

## Key patterns worth reading

- **Zero-JS `.d.ts` compilation (`dom.d.ts`):** `titanc` compiles `dom.d.ts` directly into the typed `dom` module and a capability-attenuated reflection manifest—granting `domObserve` and `domPrevent` only on created elements while requiring no handwritten `bindings.js`.

- **Ordered hook slots (`react.titan`):** Each `commit()` resets `hook_cursor = 1` before calling `App()`. `useState<|T|>` and `useEffect` index `hook_values` and `effect_slots` by that cursor, so hook calls must execute in the same unconditional order on every render (matching React's Rules of Hooks).

- **Named arguments as a typed UI syntax (`main.titan`, `react.titan`):** HTML helpers (`react.button`, `react.input`, `react.div`) forward named optional parameters to `react.el` to build `VNode` trees treated as snapshots. Omitted attributes default to `nil` at compile time with full static checking of handlers and child arrays.

- **Element-specific properties and listener reuse (`react.titan`):** `apply_prop` updates `value` and `checked` on `HTMLInputElement` (via `dom.HTMLInputElement.from_html_element`) and `disabled` on inputs and buttons (also checking `dom.HTMLButtonElement.from_html_element`), caching `dom_value` and `dom_checked` to skip redundant bridge writes. `diff_listeners` keeps live `browser.listen_dom_events` requests open and swaps only `entry.handler`.

- **Cooperative `useEffect` cleanup (`main.titan`, `react.titan`):** Effect 1 (`deps = nil`) updates the footer status line (`Render #N · M DOM ops · done/total complete`). Effect 2 depends on `{clock_running}`, spawning an `async.run` Task over `timer.ticker(1000)` that calls `update_elapsed`, and returning a cleanup closure that cancels the Task and closes the ticker via `defer`.

- **Rollback-safe teardown (`react.titan`):** `Shell.mount`, `mount`, `mount_and_append`, and `replace_node` guard partial allocations with `defer if not ok then ... end`, while `render` runs all effect cleanups, unmounts the DOM tree, and closes every handle in LIFO order.

## Running and experimenting

Click **Run** in the Playground:

- **Manage tasks:** Type a task and press `Enter` or click **Add**, check items off, or click **Remove**.
- **Filter views:** Switch between **All**, **Open**, and **Done** while watching the footer's render and DOM-op counts update.
- **Drive the stopwatch:** Click **Timer**, **Pause**, and **Reset** to start, pause, and clear the async `timer.ticker` effect.

### Things to try

- Add a fourth unfinished starter task `Task(4, "Sample Enceladus plume", false)` to `initial_tasks()` in `main.titan` and bump `next_id` from `react.useState(4)` to `react.useState(5)` so **Add** assigns unique IDs; the footer now starts at `1/4 complete`.
- Change Effect 2's period (`main.titan`) from `timer.ticker(1000)` to `timer.ticker(250)` to observe faster hook re-renders (each tick still increments `elapsed` by `1`, so the displayed stopwatch also advances 4× faster).
- Add a **Clear done** button inside `.mr-filters` in `App` (`main.titan`) that filters completed items out of `tasks` via `set_tasks`.
