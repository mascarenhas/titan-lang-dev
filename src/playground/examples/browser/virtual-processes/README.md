# Virtual Processes

A two-module browser systems example exercising Titan's `titan.os.spawn` API over child Web Workers. Using the Playground's host-registered `"pipe-worker"` leaf command, it demonstrates concurrent `stdin`, `stdout`, and `stderr` pipes, custom environment variables, cooperative POSIX-style signals, deterministic `ENOENT` refusal, and a bounded per-run process cap (`EIO`).

## What it showcases

| Area | Highlights |
| --- | --- |
| Child Workers | `os.spawn`, `os.with_env`, `os.Process`, `os.ExitStatus` |
| Pipes and signals | `Process:wait`, `Process:kill`, `InputStream:read`, `read_until` |
| Split parent stdio | `os.stdout:write`, `os.stderr:write` |
| Concurrent pipe Tasks | `async.run`, `async.all_two`, `async.await_cleanup`, `OperationError` |

## Code layout

| File | Role |
| --- | --- |
| `pipeline.titan` | `ProcessOutput`, `drain_stream`, `run_filter`, `run_daemon`, `expect_spawn_error` |
| `main.titan` | Five-stage verification driver exercising `"pipe-worker"` and cap enforcement |

```text
run_filter(tag, input):                  run_daemon(on_ready):
  writer Task ──► proc.stdin  ──┐          proc.stdin:close()
  out_task    ◄── proc.stdout ◄─┼─ Worker  pout:read_until("\n", true) ──► "READY"
  err_task    ◄── proc.stderr ◄─┘          sleep(250) ──► proc:kill("term")
  wait_task   ◄── proc:wait()              all_two(out,err) ──► sig 15 status
```

### How browser virtual processes work

A browser virtual process is a sandboxed child Web Worker that exposes `os.spawn`, piped stdio streams, environment overrides, exit codes, and cooperative POSIX-style signals through an explicit host command allowlist—rather than an OS shell.

The Playground host registers only the trusted `"pipe-worker"` command (`filter` and `daemon` modes, bounded line, stdin, and tag sizes) with a pre-construction admission cap of `8` child Workers per run. Unknown commands such as `"unregistered-tool"` fail immediately with `ENOENT` without consuming a slot, and a 9th spawn attempt is rejected with `EIO`.

## Key patterns worth reading

- **Concurrent pipe tasks prevent stdio deadlocks (`pipeline.titan`):** Writing large payloads to `proc.stdin` before reading `proc.stdout` and `proc.stderr` can block on full pipe buffers. `run_filter` runs `writer` (closing `pin` via `defer pin:close()` to signal EOF), `out_task`, and `err_task` concurrently, joining both readers with `async.all_two` before joining `writer` and `wait_task`.

- **Unwind-proof child retirement (`pipeline.titan`):** Both `run_filter` and `run_daemon` defer cleanups for every pipe (`pin`, `pout`, `perr`), every helper Task (`settle_task`), and the child process (`retire_process`, sending `proc:kill("kill")` if still running and awaiting `wait_task` via `async.await_cleanup`). Neither an error nor clicking **Stop** leaks a child Worker.

- **Exact error-contract assertions (`pipeline.titan`):** `expect_spawn_error` catches `async.OperationError`, verifies `operation == "process.spawn"` and `name` (`"ENOENT"` or `"EIO"`), and retires any unexpected process via `retire_unexpected_process` before raising.

## Running and experimenting

Click **Run** in the Playground to execute all five stages: tagged filter #1 (`cassini-bus`, 34 bytes), daemon `READY` and `SIGTERM` shutdown (`code=0 sig=term num=15`), `ENOENT` on `"unregistered-tool"`, batch filters `#3..#8`, and `EIO` rejection on the 9th spawn attempt.

### Things to try

- Test the default `TAG` fallback (`"filter"`): `main.titan` uses all 8 admission slots before checking the cap, so replace Admission #1's `pipeline.run_filter("cassini-bus", payload)` with `pipeline.run_filter(nil, "default tag check\n")` and update `expected_stdout` (`"[filter:1] DEFAULT TAG CHECK\n"`) and `expected_stderr` (`"[filter] tag=filter lines=1 bytes=18\n"`).
- Send `SIGINT` instead of `SIGTERM`: change `proc:kill("term")` in `pipeline.run_daemon` (`pipeline.titan`) to `proc:kill("int")`, and update `main.titan`'s daemon assertions to `signal == "int"`, `signal_number == 2`, and `daemon.stderr == "[daemon:sig] int\n"`.
- Add a third line to `payload` in `main.titan` (updating `expected_stdout` and `lines=3` in `expected_stderr`) to watch `pipe-worker filter` number and uppercase it alongside the byte count.
