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
| `project.titan` | Algebraic `Node`/`File` project model flattened to CUI `TreeNode`s and kanban (`Project`, `File`, `Node`, `Card`) |
| `assistant.titan` | Pure 8-step scripted assistant state machine with zero timers or I/O (`Assistant`) |
| `workspace.titan` | Editor and diff tabs over the active `project.File` and build `LogBuffer` (`Workspace`) |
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

- **Domain tree over CUI's flat index array (`project.titan`, `view.titan`):** `project.titan` models files and folders with `union Node` and `record File`, flattening them once into CUI's `data.TreeNode` array while tracking `p.root` across top-level moves (`Project:move_nodes`) and clearing `cui.TREE_LOADING` on `events.load` (`Project:clear_loading`) so emptied folders reopen without a loading spinner and remain valid drop targets. `data.tree_table` uses Titan closures for `label` (drag-ghost text) and `can_drop`.

- **Single-click file switching with retained buffers (`workspace.titan`, `view.titan`):** Each editable `File` carries its own `saved` baseline and `cui.TextBuffer` (`edited`), while `Workspace` tracks the active `File` and a `data.LogBuffer` (256 lines, 16 KiB). Single-clicking `main.titan` or `plugin.lua` (or pressing `Enter`) switches the active buffer and syntax highlighter without losing edits, and **Diff** compares the buffer against its saved baseline.

- **Pure state machine decoupled from scheduling (`assistant.titan`, `main.titan`):** `Assistant:step()` has no clock or Task dependencies, so deterministic runs can advance all 8 events synchronously. `Driver:start()` replays the same script on a 700 ms timer and shuts down cleanly via `async.await_cleanup` in `Driver:stop()`.

- **Typed kanban drops and generic array resets (`board.titan`, `assistant.titan`, `view.titan`):** `board.build` collects a `planning.KanbanMove` when a card drops and applies `p:move_card(move.card, move.to_column, move.to_index)`. Both `assistant.titan` and `view.titan` define their own small generic `clear<|T|>` helper to reset arrays in reverse order.

## Running and experimenting

### In the Titan Playground

Click **Run**. Watch the assistant stream its reasoning, 3-step plan, tool calls, build log lines, and final Markdown reply over about 6 seconds, then try these interactions:

- **Edit code and inspect diffs:** Edit `main.titan` (or `plugin.lua`) and switch to **Diff** to view live hunks against its saved baseline.
- **Switch syntax highlighters:** Click `plugin.lua` in **PROJECT** for Lua highlighting, then click `main.titan` to return to Titan.
- **Drag files and cards:** Reorder top-level items (`README.md`, `src`, `tests`), drag files between folders (including emptying a folder, closing/reopening it, and dropping a file back inside), and drag kanban cards across **Todo**, **Doing**, and **Done**.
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
- Restrict `can_drop` in `Screen:files` (`view.titan`) to `return where == cui.TREE_DROP_INSIDE or p.tree_nodes[target].parent ~= 0` to disallow top-level reordering while keeping folder drops enabled.
