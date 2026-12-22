# migraguard commands

## Migration management

### `migraguard new <name>`

Create a new migration SQL file with a local-timezone timestamp prefix.

```bash
migraguard new add_users_email_index
# → db/migrations/20260301_120000__add_users_email_index.sql

migraguard new --expand-contract rename_username_to_handle
# → db/migrations/20260301_120000__rename_username_to_handle/
#     1_expand.sql
#     2_backfill.sql
#     3_switch.sql
#     4_contract.sql
```

`--expand-contract` creates a Migration Group directory with four phase templates. See [docs/expand-contract.md](docs/expand-contract.md) for details.

### `migraguard squash`

Squash multiple new (unrecorded in metadata.json) migration files into a single file and record it in metadata.json; a single new file and each expand/contract phase file are recorded as-is. `--record-only` records every new file as-is without merging. The merged file is named by `naming.pattern`. When the last recorded file (a leaf in the DAG model) was fixed after it was recorded, its checksum is updated. In the linear model a file dated before the last recorded one is rejected, except with `--record-only`. Run before merging to a release branch.

```bash
migraguard squash
```

### `migraguard apply`

Apply pending migrations to the target DB via the native CLI (`psql` for PostgreSQL, `mysql` for MySQL, `sqlite3` for SQLite). Checks `schema_migrations` table for applied/failed/skipped status.

```bash
migraguard apply
migraguard apply --with-drift-check   # check schema drift before apply, update dump after
migraguard apply --tag "$(git rev-parse HEAD)"   # record commit hash with applied migrations
migraguard apply --dry-run            # list what would run and where it would stop; changes nothing
migraguard apply --from-baseline      # build an empty database from schema.sql, then apply the rest
```

`--from-baseline` creates the objects of `schema.sql` in an empty database, records the baselined files and applies the remaining ones. It drops nothing: a database that already holds one of the objects makes it fail, and then nothing is recorded or applied.

A file is recorded as `failed` when its SQL fails. When the native CLI cannot be started, or the connection holding the lock is lost, `apply` stops with an error and records nothing for the file.

### `migraguard resolve <file>`

Mark a failed migration as skipped. Use when a subsequent forward migration covers the fix. Requires human judgment. A resolved phase of a Migration Group does not count as completed: `apply` holds the next phase until `advance <group> <phase> completed` is recorded.

```bash
migraguard resolve 20260301_093000__add_user_email.sql
```

### `migraguard status`

Show the status of all migration files: applied, pending, failed, or skipped. Requires DB connection.

```bash
migraguard status
```

### `migraguard editable`

List migration files that are currently editable (modifiable and re-appliable). In the linear model this is the latest file; in the DAG model these are leaf nodes. With DB connection, also shows failed files eligible for retry.

```bash
migraguard editable
```

## Integrity checks

### `migraguard check`

Verify file integrity against metadata.json. No DB connection required. Checksums are computed on normalized SQL (comments stripped, whitespace collapsed), so comment-only or formatting changes do not trigger mismatches. Detects: checksum mismatches on non-latest files, mid-sequence insertions, multiple new files (enforces squash), and dependency cycles (DAG model).

```bash
migraguard check
```

### `migraguard lint`

Run built-in safety rules on the migration files that can still change: files not yet recorded in metadata.json and the editable files (tail / leaves). Recorded files that can no longer change are not linted. PostgreSQL uses libpg-query AST analysis (40 rules); MySQL/SQLite use node-sql-parser (18 generic rules). No external tools required.

All rules are enabled by default. Statements inside `DO` blocks and data-modifying `WITH` clauses are checked like top-level ones; the rules that ask for `IF NOT EXISTS` or `OR REPLACE` leave `DO` blocks out, where a condition does that job. See README for the full table. Key categories:

**Idempotency**: `require-if-not-exists`, `require-create-or-replace-view`
**Concurrency safety**: `require-concurrent-index`, `require-drop-index-concurrently`, `ban-concurrent-index-in-transaction`
**Timeout discipline**: `require-lock-timeout`, `require-statement-timeout`, `require-reset-timeouts`
**Constraint safety**: `constraint-missing-not-valid`, `require-unique-via-concurrent-index`, `ban-validate-constraint-same-file`, `adding-not-nullable-field`
**Destructive DDL**: `ban-drop-column`, `ban-alter-column-type`, `ban-drop-cascade`, `ban-truncate`
**DML safety**: `ban-update-without-where`, `ban-delete-without-where`, `ban-unterminated-transaction`
**Statistics**: `require-analyze-after-index`

Configure severity per rule (`"error"` / `"warn"` / `"off"`) or add custom rules:
```json
{
  "lint": {
    "rules": { "ban-drop-column": "warn", "ban-alter-column-type": "off" },
    "customRulesDir": "lint-rules"
  }
}
```

Per-file exceptions via SQL comment: `-- migraguard:allow ban-drop-column`

Custom rule files (`.js` / `.mjs`) in the specified directory are loaded automatically. Each file must default-export a `LintRule` object. A directory or a file that cannot be loaded fails `lint`. See [safe-ddl.md](safe-ddl.md#custom-lint-rules) for an example.

```bash
migraguard lint
```

### `migraguard verify`

Verify migration idempotency using a shadow DB. Dumps the current DB schema, restores it to a temporary shadow database, then applies each pending migration twice — checking for errors and schema drift. Pending means new, failed, or changed since it was applied; it includes the phases of a group that a later `apply` will run.

```bash
migraguard verify          # incremental: restore current DB, verify pending only
migraguard verify --all    # full: empty shadow, verify all migrations from scratch
```

## Schema management

### `migraguard dump`

Dump the current DB schema (`pg_dump --schema-only` for PostgreSQL, `mysqldump --no-data` for MySQL, `sqlite3 .schema` for SQLite), normalize it, and save as `schema.sql`.

```bash
migraguard dump
```

### `migraguard diff`

Show the diff between the current DB schema and the saved `schema.sql`.

```bash
migraguard diff
```

## Dependency analysis

### `migraguard deps`

Analyze and display the dependency graph between migration files.

```bash
migraguard deps
migraguard deps --html deps.html   # output as HTML with GitGraph.js visualization
```

## Expand/Contract commands

Commands for managing long-running Migration Groups. See [docs/expand-contract.md](docs/expand-contract.md) for the full guide.

### `migraguard group-status [group]`

Show the current state of Migration Groups (expand/contract phases).

```bash
migraguard group-status                                         # all groups
migraguard group-status 20260315_100000__rename_username_to_handle   # specific group
```

### `migraguard advance <group> <phase> <status>`

Record a phase state transition. Used by external executors to report progress.

Valid phases: `expand`, `backfill`, `switch`, `contract`.
Valid statuses: `running`, `completed`, `failed`.

`<group>` is the full directory name. The checksum of the phase file is recorded with it, so a later change to the file is detected.

```bash
migraguard advance 20260315_100000__rename_username_to_handle backfill running
migraguard advance 20260315_100000__rename_username_to_handle backfill completed
migraguard advance 20260315_100000__rename_username_to_handle backfill failed
```

### `migraguard apply-phase <group> <phase>`

Apply a specific phase of a Migration Group via the native CLI. Validates prerequisites and acquires advisory lock.

```bash
migraguard apply-phase 20260315_100000__rename_username_to_handle expand
migraguard apply-phase 20260315_100000__rename_username_to_handle switch
migraguard apply-phase 20260315_100000__rename_username_to_handle contract
```

### `migraguard gate`

Evaluate deployment gate conditions against current Migration Group states. Exit code 0 = pass, 10 = fail, 1 = error (an invalid condition, or a contract file without `requiredSchemaState` and `forbiddenSchemaState`).

```bash
migraguard gate \
  --require "group:rename_username_to_handle.expand_applied" \
  --forbid  "group:rename_username_to_handle.contract_completed"

migraguard gate --contract-file schema-requirements.json
```

### `migraguard baseline`

Squash applied migrations into `schema.sql`. Removes squashed files from disk and records the baseline in `metadata.json`.

```bash
migraguard baseline                                             # squash all except leaves
migraguard baseline --keep-since 20260315_100000__rename_username_to_handle  # keep from cutpoint
```

`--keep-since` takes a file or a group and keeps it, every file dated from it on, and the files that depend on it; an unknown name is an error. The phases of a group are kept or removed together. Open Migration Groups are excluded from baseline. Requires DB connection.
