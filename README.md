# MySQL FK cascade actions are invisible to PowerSync (MySQL < 9.6)

Before MySQL 9.6, InnoDB executes foreign key actions (`ON DELETE CASCADE`, `ON DELETE SET NULL`,
`ON UPDATE CASCADE`) inside the storage engine. The resulting child-row changes are **never written to the
binlog**. PowerSync replicates MySQL from the binlog, so it never sees them: clients keep deleted
child rows, or keep stale FK values.

MySQL 9.6 moved FK enforcement to the SQL layer, so cascaded changes are binlogged and replicate correctly.

## Run

Requires Docker and Node 22+ with pnpm.

```sh
(cd runner && pnpm install)   # needs build scripts for better-sqlite3/esbuild (allowed in runner/pnpm-workspace.yaml)
./run.sh          # MySQL 8.4 then 9.6, fresh stack each
./run.sh 8.4      # single version
```

Host ports: MySQL `33306`, PowerSync `18080`.

## What it does

Stack: MySQL (binlog/GTID enabled) → `journeyapps/powersync-service` (MongoDB storage, Sync Streams, HS256 dev auth)
→ headless `@powersync/node` client.

1. Seed parent/child tables (one pair per scenario).
2. Client syncs; verify it matches MySQL (baseline).
3. Mutate parents in MySQL, then insert a sentinel row and wait until the client has it. The binlog is
   ordered, so the service has processed everything before the sentinel.
4. Diff MySQL against the client's SQLite.

| Scenario | FK action | Stream |
|---|---|---|
| CONTROL | none, plain `DELETE` of a child row | global |
| S1 | `ON DELETE CASCADE` | global (`SELECT * FROM s1_todos`) |
| S2 | `ON DELETE CASCADE` | child reached via parent: `list_id IN (SELECT id FROM s2_lists WHERE owner_id = auth.user_id())` |
| S2b | S2, then re-`INSERT` the parent with the same id | same as S2 |
| S3 | `ON DELETE SET NULL` | global |
| S4 | `ON UPDATE CASCADE` (on a unique non-PK key) | global |

## Results

### MySQL 8.4.13

| Scenario | Verdict | Detail |
|---|---|---|
| CONTROL | **OK** | — |
| S1: ON DELETE CASCADE | **BUG** | client still has `s1-t1`, `s1-t2`; gone in MySQL |
| S2: CASCADE via parent subquery | **OK (masked)** | client looks right: deleting the parent removes the bucket |
| S3: ON DELETE SET NULL | **BUG** | `list_id` is `NULL` in MySQL, client still has `"s3-L1"` |
| S4: ON UPDATE CASCADE | **BUG** | `list_code` is `"NEW"` in MySQL, client still has `"OLD"` |
| S2b: re-insert parent, same id | **BUG** | deleted todos come back on the client: the bucket still holds them |

Binlog row events on child tables (from `SHOW BINLOG EVENTS`): `s1_todos` has 1 Delete event (the control
row only); `s2_todos`, `s3_todos` and `s4_todos` have **zero** Delete/Update events. They only have the seed Write.

### MySQL 9.6.0

All scenarios **OK**. The binlog contains the cascaded Delete/Update row events for every child table.

## Takeaways

- Streams that reach children only through the parent hide the problem on the client (S2). Global streams and
  denormalized filters (e.g. `todos WHERE owner_id = auth.user_id()`) do not (S1).
- The masking breaks easily: the orphaned rows stay in service bucket storage. If a parent with the same id
  comes back (natural keys, restores, upserts), the deleted children come back with it (S2b).
- `SET NULL` and `ON UPDATE CASCADE` leave wrong values on the client, not just leftover rows (S3, S4).
  A changed FK that affects bucket membership leaves the row in the wrong bucket.

Workarounds on < 9.6: delete or update the children explicitly in application code (or a parent
`BEFORE DELETE` trigger: row-based binlog records trigger changes, but this POC doesn't test that) instead of relying on FK actions. Or upgrade to MySQL 9.6+.

## Output

`out/` (gitignored) per version:
- `results-<v>.md` / `.json`: verdict table, MySQL vs client rows
- `binlog-<v>.txt`: raw `SHOW BINLOG EVENTS`
- `powersync-<v>.log`: service logs
