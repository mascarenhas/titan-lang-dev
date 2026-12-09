# Workbench Studio

A multi-pane developer IDE showcase combining a draggable project file tree, a syntax-highlighted code editor and side-by-side diff viewer for Titan and Lua, a streaming build log, a scripted AI coding assistant, and a drag-and-drop kanban task board.

## What it showcases

| Area | Highlights |
| --- | --- |
| Tree, code, and logs | `cui.data` (`tree_table`, `tree_move`, `code_editor`, `diff_view`, `LogBuffer`) |
| Assistant and chat | `cui.ai` (`reasoning`, `agent_plan`, `chat_composer`), `cui.COMPOSER_SEND` |
| Planning and tabs | `cui.planning` (`kanban`, `kanban_column`, `kanban_card`), `cui.navigation.tabs` |
| Layout and async | `cui.layout` (`split`, `row`, `column`), `async.run`, `timer.sleep` |

## Code layout

| File | Role |
| --- | --- |
| `main.titan` | CLI `--snapshot`, `Driver` timer Task, window setup, and cleanup (`Driver`, `main`) |
| `project.titan` | Linked-index file tree, sample Titan and Lua files, and kanban (`Project`, `Card`) |
| `assistant.titan` | Pure 8-step scripted assistant state machine with zero timers or I/O (`Assistant`) |
| `workspace.titan` | Editor and diff tabs, retained `TextBuffer`s, and build `LogBuffer` (`Workspace`) |
| `board.titan` | Three-column kanban board rendering and drop wiring (`build`) |
| `view.titan` | Fixed-width project tree beside two resizable work areas, callbacks, and composer (`Screen`) |

```text
main.titan ──► Driver (700 ms Task) ──► Assistant:step() ──► window:request_redraw()
   │                                                                  │
   └─ Screen:build(ui) ◄──────────────────────────────────────────────┘
        ├─ left:  project tree (Project)
        ├─ mid:   Workspace (Editor / Diff / LogBuffer)
        └─ right: Assistant (user bubble + Markdown assistant bubble) & board.build (Kanban)
```

## Key patterns worth reading

- **Synchronous Titan callbacks inside widgets (`view.titan`):** `data.tree_table` takes ordinary Titan closures for `label` (drag-ghost text) and `can_drop` (enforcing `where == cui.TREE_DROP_INSIDE or p.nodes[target].parent ~= 0`). When `events.dropped` arrives, `data.tree_move` updates the flat `TreeNode` array in place.

- **Retained buffers alongside immediate UI (`workspace.titan`):** `Workspace` holds two `cui.TextBuffer` instances (`main` and `plugin`, initial capacities of 4 KiB each, growing as needed) and a `data.LogBuffer` (256 lines, 16 KiB). Switching tabs or files keeps edits intact, while `data.diff_view` compares the active buffer against its own baseline: `project.SAVED` for Titan or `project.PLUGIN` for Lua.

- **Pure state machine decoupled from scheduling (`assistant.titan`, `main.titan`):** `Assistant:step()` has no clock or Task dependencies, so deterministic runs can advance all 8 events synchronously. `Driver:start()` replays the same script on a 700 ms timer and shuts down cleanly via `async.await_cleanup` in `Driver:stop()`.

- **Typed kanban drops and generic array resets (`board.titan`, `assistant.titan`, `view.titan`):** `board.build` collects a `planning.KanbanMove` when a card drops and applies `p:move_card(move.card, move.to_column, move.to_index)`. Both `assistant.titan` and `view.titan` define their own small generic `clear<|T|>` helper to reset arrays in reverse order.

## Running and experimenting

### In the Titan Playground

Click **Run**. Watch the assistant stream its reasoning, 3-step plan, tool calls, build log lines, and final Markdown reply over about 6 seconds, then try these interactions:

- **Edit code and inspect diffs:** Edit `main.titan` and switch to **Diff** to view live hunks against `project.SAVED`.
- **Switch syntax highlighters:** Double-click `plugin.lua` in **PROJECT** for Lua highlighting (diffing against `project.PLUGIN`), then double-click `main.titan` to return to Titan.
- **Drag files and cards:** Drag `main.titan` onto `tests` (accepted) or below `README.md` (refused by `can_drop`), and drag kanban cards across **Todo**, **Doing**, and **Done**.
- **Restart the assistant:** Send a new message in **Ask the assistant** to replay the scripted run.

### From the `titan-cui` repository

Checkout builds write to `build/<platform>-<profile>/` (`build/linux-production` on Linux with the default production profile). Set `TITAN_PATH_0_6` before launching a dynamic checkout binary:

```sh
make examples EXAMPLE=workbench-studio
export TITAN_PATH_0_6="$PWD/build/linux-production;;"
./build/linux-production/examples/workbench-studio/workbench-studio

# Pre-completed snapshot with no background Task
./build/linux-production/examples/workbench-studio/workbench-studio --snapshot
```

Repository Titan suites live under `examples/workbench-studio/tests/` (`assistant_test`, `project_test`, `view_test`, run with `make test`). Run `make browser-examples` to build `build/browser-<profile>/www/workbench-studio/`, and `make browser-test` to run repository Chromium page checks.

### Things to try

- Reduce `INTERVAL_MS` in `main.titan` from `700` to `250` for faster assistant playback, or edit `PROMPT` in `main.titan` and `ANSWER` in `assistant.titan`.
- Add a fourth kanban column: append a fourth string to `COLUMN_TITLES` and a fourth `{Card}` entry (such as `{}`) to `Project.new().columns` in `project.titan`, plus a fourth `cui.Color` to `DOTS` in `board.titan` (add a fifth `Card` with a unique ID to populate it).
- Change `can_drop` in `Screen:files` (`view.titan`) to `return true` and try a formerly refused before or after drop on a top-level row such as `README.md` (CUI still rejects structurally invalid drops).
