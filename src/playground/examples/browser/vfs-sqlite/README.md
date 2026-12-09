# VFS and SQLite

A two-module browser storage demo combining Titan's virtual filesystem (`titan.fs`) with embedded async SQLite (`titan.sqlite3`). Inside an ephemeral `/tmp/cassini-vfs` directory, it writes plain files, commits a batch with `RETURNING id` and binary `Blob` columns, verifies atomic rollback on a `CHECK` violation, and streams rows into one reusable record with `Row:fill`.

## What it showcases

| Area | Highlights |
| --- | --- |
| Virtual filesystem | `fs.mkdir`, `write_file`, `read_file`, `list`, `stat`, `unlink`, `rmdir` |
| SQLite and BLOBs | `sqlite3.connect`, prepared DDL, parameterized `INSERT ... RETURNING`, `Blob` |
| Explicit transactions | `set_autocommit`, `commit`, `rollback`, `get_autocommit`, `sqlite3.Error` |
| Reusable row target | `Cursor:fetch` paired with `Row:fill(draft)` |
| LIFO cleanup | `defer`, `catch`, `is` error narrowing |

## Code layout

| File | Role |
| --- | --- |
| `store.titan` | `ReadingInput`, `DraftReading`, schema, transactions, `Row:fill`, `cleanup_dir` |
| `main.titan` | End-to-end `/tmp/cassini-vfs` verification workflow (`run_database_demo`, `main`) |

```text
main.titan
  ├─ 1. fs.mkdir("/tmp/cassini-vfs") + write manifest.txt & sensor-notes.txt
  ├─ 2. run_database_demo()
  │      ├─ sqlite3.connect("/tmp/cassini-vfs/telemetry.db") + CREATE TABLE
  │      ├─ insert_batch(valid_batch)   ──► commit (IDs 1, 2, 3)
  │      ├─ insert_batch(invalid_batch) ──► CHECK error (19/275) ──► rollback
  │      ├─ for_each_reading()          ──► Row:fill(draft) over 3 rows
  │      └─ defer db:close()
  └─ 3. store.cleanup_dir("/tmp/cassini-vfs") unlinks all files & removes dir
```

### Ephemeral storage scope

`titan.fs` and `titan.sqlite3` share the same per-run in-memory VFS, so `telemetry.db` appears right next to `manifest.txt` in `fs.list("/tmp/cassini-vfs")` and `fs.stat` reports its live byte size. Because this gallery example declares no `bundleStorage` OPFS profile, storage is ephemeral in both the Playground preview and its default downloaded ZIP (contrast with `todo-cui`, which exports an OPFS `/data` mount).

## Key patterns worth reading

- **Prepared DDL and parameterized inserts (`store.titan`):** `init_schema` prepares and executes the `CREATE TABLE` statement with a `CHECK (altitude_km >= 0.0)` rule. `insert_batch` prepares one parameterized `INSERT ... VALUES (?, ?, ?, ?, ?) RETURNING id` statement and reuses it across the batch.

- **Explicit rollback preserving autocommit (`store.titan`, `main.titan`):** `insert_batch` disables autocommit (`db:set_autocommit(false)`), runs every insert, and commits. When `invalid_batch` passes `altitude_km = -12.5`, `catch` calls `db:rollback()` and re-raises `sqlite3.Error`; `main.titan` verifies `code == 19`, `extended_code == 275`, `db:get_autocommit() == true`, and that row 1 (`"disr"`) never persisted.

- **Reuse one `Row:fill` destination (`store.titan`, `main.titan`):** `Cursor:fetch()` returns an owned `Row` with copied cells and `Blob` values, while `row:fill(draft)` unpacks all six columns into one preallocated `DraftReading` record instead of allocating a new record per row.

- **Nested `defer` teardown (`store.titan`, `main.titan`):** Statements (`ddl`, `ins`, `sel`) and cursors (`cur`) close via `defer` inside `store.titan`, `db:close()` runs when `run_database_demo` returns, and `main` removes `/tmp/cassini-vfs` via `cleanup_dir` (and a fallback `defer`) only after the database closes.

## Running and experimenting

Click **Run** in the Playground to print the sorted VFS listing, committed IDs (`1, 2, 3`), rolled-back `CHECK` error (`code=19 extended=275`), database size, three hex-encoded readings (`000102ff`, `102030`, `deadbeef`), and cleanup confirmation.

### Things to try

- Append a fourth `ReadingInput` to `valid_batch` in `main.titan`, add its instrument name to `expected_instruments` (which `main` checks), and update the hardcoded 3-ID check after `insert_batch` (for example, verify `#committed_ids == #valid_batch` and `committed_ids[i] == i` in a loop).
- Add a parameterized delete helper in `store.titan` (`const del = db:prepare("DELETE FROM readings WHERE instrument = ?"); defer del:close(); return del:execute(name)`) and call it *after* `for_each_reading` so the existing row-count check stays green.
- Tighten `CHECK (altitude_km >= 20.0)` in `init_schema` (`store.titan`): `valid_batch` will now fail on `"gcms"` (`18.2 km`) with an uncaught `sqlite3.Error` (after `insert_batch` rolls back internally).
