# Workbench Studio

A multi-pane developer IDE showcase combining a draggable project file tree, a syntax-highlighted code editor and side-by-side diff viewer for Titan and Lua, a streaming build log, a scripted AI coding assistant, and a drag-and-drop kanban task board.

## What it showcases

| Area | Highlights |
| --- | --- |
| Tree and kanban | `cui.views` (`Tree`, `Column`, `TreeEvents`), `cui.kanban` (`Board`, `Lane`) |
| Editor, diff, and logs | `cui.data` (`code_editor`, `diff_view`, `LogBuffer`), `cui.navigation.tabs` |
| Assistant and chat | `cui.ai` (`reasoning`, `agent_plan`, `chat_composer`), `cui.COMPOSER_SEND` |
| Layout and async | `cui.layout` (`split` with `cui.Float` `ratio_cell`, `row`, `column`), `async.run` |

## Code layout

| File | Role |
| --- | --- |
| `main.titan` | CLI `--snapshot`, `Driver` timer Task, window setup, and cleanup (`Driver`, `main`) |
| `project.titan` | Managed `views.Tree` file tree, `File` buffers, and `kanban.Board` (`Project`) |
| `assistant.titan` | Pure 8-step scripted assistant state machine with zero timers or I/O (`Assistant`) |
| `workspace.titan` | Editor and diff tabs over the active `project.File` and build `LogBuffer` (`Workspace`) |
| `view.titan` | Project tree column, `ratio_cell` split panes, composer, and kanban board (`Screen`) |

```text
main.titan ──► Driver (700 ms Task) ──► Assistant:step() ──► window:request_redraw()
   │                                                                  │
   └─ Screen:build(ui) ◄──────────────────────────────────────────────┘
        ├─ left:  project tree (Project)
        ├─ mid:   Workspace (Editor / Diff / LogBuffer)
        └─ right: Assistant (user bubble + Markdown assistant bubble) & kanban board
```

## Key patterns worth reading

- **Managed tree with zero node indices (`project.titan`, `view.titan`):** `project.titan` stores domain `Node` values directly in `views.Tree<|Node|>` with `add`, `add_branch`, and `set_open`. `Tree:show` handles drag-and-drop moves (including repeated top-level reorders, emptied-folder reopen without a loading spinner, and hold-to-open drops) and returns typed `views.TreeEvents<|Node|>` (`clicked`, `activated`, `cursor_moved`, `moved`).

- **Single-click file switching with retained buffers (`workspace.titan`, `view.titan`):** Each editable `File` carries its own `saved` baseline and `cui.TextBuffer` (`edited`), while `Workspace` tracks the active `File` and a `data.LogBuffer` (256 lines, 16 KiB). Checking `ev.activated or ev.clicked or ev.cursor_moved` switches buffers even when re-clicking the row that already holds the tree cursor, and **Diff** compares the buffer against its saved baseline.

- **Pure state machine decoupled from scheduling (`assistant.titan`, `main.titan`):** `Assistant:step()` has no clock or Task dependencies, so deterministic runs can advance all 8 events synchronously. `Driver:start()` replays the same script on a 700 ms timer and shuts down cleanly via `async.await_cleanup` in `Driver:stop()`.

- **Typed kanban board and persistent split cell (`project.titan`, `view.titan`):** `Project.board` (`kanban.Board<|Card|>`) owns its lanes and card membership by value identity, so `Card` needs no integer ID and `Screen:build_board` reduces to one `self.p.board:show(...)` call. `Screen.ratio` uses a `cui.Float` cell with `layout.split { ..., ratio_cell = self.ratio, ... }`.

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
- Add a fourth kanban lane in `Project.new()` (`project.titan`): call `const review = board:add_lane("Review", cui.COLOR_ACCENT)` and `board:add(Card { title = "Review API docs", tag = "docs" }, review)`.
- Restrict `can_drop` in `Screen:files` (`view.titan`) by passing `can_drop = function (place: views.Drop<|project.Node|>): boolean case place when inside(_) then return true else return false end end` to `self.p.files:show` so files can only be dropped inside folders.
