# Todo + SQLite

A SQLite-backed todo list (`titan.sqlite3`) with an asynchronous background writer Task. You can add tasks, toggle completion, filter by All, Active, or Done, switch light and dark themes, and clear finished tasks through a confirmation dialog without blocking the UI frame loop.

## What it showcases

| Area | Highlights |
| --- | --- |
| Window and theme | `cui.app` (`app.create`, `App:request_redraw`), `cui.theme` (`mode`, `set_mode`) |
| Typed forms and inputs | `cui.forms` (`Choice`, `submitted`), `cui.inputs.input`, `cui.TextBuffer` |
| Layout and overlays | `cui.layout` (`column`, `row`, `scroll`, `spacer`), `cui.overlay` (`begin_dialog`) |
| SQLite and async | `sqlite3.connect`, `Connection:prepare`, `Statement:query`, `async.run` |

## Code layout

| File | Role |
| --- | --- |
| `main.titan` | CLI `--db PATH` parsing, startup load, LIFO teardown, and exit codes (`db_path`, `main`) |
| `store.titan` | Single-connection async SQLite schema and queries (`Item`, `Store`, `open`) |
| `writer.titan` | Bounded intent ring buffer and background writer Task (`Op`, `Writer`, `start`) |
| `view.titan` | UI state, writer-gated updates, and frame rendering (`Model`, `Model:build`) |

```text
main.titan
  ├─ opens store.Store and loads initial {store.Item}
  ├─ starts writer.Writer (background Task draining ring slots → store.Store)
  └─ runs view.Model:build(ui)
       └─ UI action → Writer:submit(Op) [non-blocking] → mutates Model if accepted
```

## Key patterns worth reading

- **Frame bodies never suspend (`view.titan`):** Calling `sqlite3` inside `window:run` would stall rendering. The view submits each intent without waiting, and the edit handler updates `self.items` only if the writer accepts it. A capacity refusal (default `max_pending = 1024`) leaves the items unchanged and `Model:build` shows a warning `controls.alert` while `self.refused` holds a message.

- **Separate backpressure and database-failure states (`writer.titan`, `main.titan`):** Accepted intents apply in order unless a SQLite error latches `failure_message`, which skips remaining intents, refuses later edits, and invokes `on_failure`. `main.titan` wires `on_failure` to `window:request_redraw()` so an idle window immediately displays the danger alert.

- **Safe row traversal and typed choices (`view.titan`):** `Model.filter` binds a `forms.Choice<|Filter|>` directly to the segmented control so `self.filter:get()` returns the active predicate with no integer filter constants, and `forms.submitted(...)` checks Enter submission on the draft input (`cui.TextBuffer`, 256-byte initial capacity). `Model:remove` and `Model:remove_done` replace `self.items` with a fresh array while `Model:build` iterates a snapshot (`const items = self.items`) inside `ui:id_scope_int(item.id, ...)`.

- **LIFO teardown and cancellation-safe draining (`main.titan`, `writer.titan`):** `main` defers `db:close()`, then `out:stop()`, then `window:close()`, so the window closes before the writer stops and SQLite closes last. `Writer:stop()` awaits writer retirement through `async.await_cleanup` even during cancellation cleanup (a latched DB error still prevents later ops from committing).

## Running and experimenting

### In the Titan Playground

Click **Run**. In the Playground preview, tasks live in an ephemeral in-memory database and reset on reload; download the project ZIP for persistent OPFS storage on the same origin.

- **Add tasks:** Type into **Add a task** and press `Enter` or click **Add**.
- **Filter and toggle:** Check off items and switch between **All**, **Active**, and **Done**.
- **Switch themes:** Click the sun or moon icon in the top-right corner.
- **Clear completed:** Mark a task done, click **Clear done**, then confirm **Clear** in the dialog to see the toast if the writer accepts the edit.

### From the `titan-cui` repository

Checkout builds write to `build/<platform>-<profile>/` (`build/linux-production` on Linux with the default production profile). Set `TITAN_PATH_0_6` before launching a dynamic checkout binary:

```sh
make examples EXAMPLE=todo-cui
export TITAN_PATH_0_6="$PWD/build/linux-production;;"
./build/linux-production/examples/todo-cui/todo-cui --db /tmp/todo.sqlite3
```

Native runs persist to `todo.sqlite3` (or `--db PATH`) and return exit code `0` when all edits saved, `1` on database or writer failure, or `2` when the queue refused edits. Repository tests live under `examples/todo-cui/tests/` (`make test`).

For browser hosting with OPFS persistence, run `make browser-examples` and serve `build/browser-<profile>/www/todo-cui/` over a secure context (HTTPS or trustworthy localhost) with standard JavaScript and WebAssembly MIME types and worker and Wasm CSP allowance (no COOP or COEP headers are required for OPFS SQLite alone).

### Things to try

- Start in dark mode immediately by passing `theme = cui.THEME_DARK` to `app.create` in `main.titan`.
- Seed an initial task in `main.titan` after `writer.start(db)` and before `view.Model(items, out)`: `if #items == 0 and out:submit(writer.Op.insert(1, "Try titan-cui")) then items[1] = store.Item(1, "Try titan-cui", false) end` (and try passing `SHOW_ACTIVE` as the third argument to `forms.Choice<|Filter|>(...)` in `Model.new`).
- Test backpressure by passing `writer.start(db, 1)` in `main.titan` and submitting a small burst of inserts before `window:run` (or inspect `examples/todo-cui/tests/view_test.titan`'s `test_full_queue_refuses_edits_visibly` in the repo).
