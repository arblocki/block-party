# Task 7: Ephemeral Postgres and the SQL driver

## Goal

A database change is tested against a throwaway Postgres that block-party creates for the
run and always removes. The QA agent gets a SQL driver that can only ever reach that
database, plus the profile's named commands (migrate up, migrate down, seed) through the
shell driver.

## Context

- Tasks 1–6 (done): `DatabaseProvider` / `DatabaseHandle` in
  `src/core/verify/environment.ts` (created before `start`, URL in `{databaseUrl}` and
  `DATABASE_URL`); drivers in `src/core/verify/drivers/` and driver processes in
  `src/verify-drivers/` (follow `mcp-client.ts` for the process shape and build path).
- New runtime dependencies allowed: `pg`, and `@types/pg` (dev), exact versions.
- Reconcile on server start: `src/server/reconcile.ts`.
- Unit tests must not run `docker`: inject a command runner.

## Approach

1. **`src/core/verify/docker-postgres.ts`**: `createDockerPostgres(opts?: { run?: CommandRunner
   }): DatabaseProvider`.
   - `docker run -d --rm --label block-party.run=<runId> --label block-party.verify=1 -e
     POSTGRES_PASSWORD=<random 24 bytes base64url> -e POSTGRES_DB=verify -p 127.0.0.1::5432
     <image>`; `docker port <id> 5432/tcp` for the host port; wait for `docker exec <id>
     pg_isready -U postgres -d verify` (poll every 500 ms, 60 s cap).
   - URL: `postgres://postgres:<pw>@127.0.0.1:<port>/verify`.
   - `stop()`: `docker rm -f <id>`, idempotent; errors logged, not thrown.
   - Docker missing or the daemon down → a clear error ("Docker isn't running; the database
     test needs it."), which `startEnvironment` turns into `EnvironmentError` → blocked.
   - Image pulls can be slow: the 60 s cap starts after `docker run` returns.
2. **Sweep.** `sweepVerifyContainers(isLive: (runId) => boolean, run?)`: `docker ps -q
   --filter label=block-party.verify=1 --format …` listing id and run label, `docker rm -f`
   each whose run is not live. Reconcile calls it once at server start with "live" = the
   run's stage is `verifying` and its process is this server (i.e. none at start: all are
   removed). Docker absent → silently skip.
3. **Wire** the provider into the server's `PipelineDeps.verify.database`.
4. **SQL driver process** `src/verify-drivers/sql.ts`: tools `query { sql, params? }`
   (returns rows capped at 200 and the row count, column names and types), `describe_schema
   { schema? }` (tables, columns, types, nullability, defaults, indexes, constraints from
   `information_schema`/`pg_catalog`), `list_tables`. The connection URL comes only from
   env `BP_DATABASE_URL`; refuse to start unless env `BP_DATABASE_OWNED=1` is set and the
   host is `127.0.0.1` or `localhost`. Statement timeout 30 s. Transcript JSONL like the
   MCP-client driver.
5. **`sql` driver** in `src/core/verify/drivers/sql.ts`: passes `BP_DATABASE_URL` from
   `env.vars.databaseUrl` (never from profile text), `BP_DATABASE_OWNED=1`, transcript path.
   Hint: run the migration commands through the shell driver (named commands), inspect the
   schema before and after, run up then down then up, seed and query, cite transcript lines.
6. **Example profile** in the brief's report and `docs/ARCHITECTURE.md` 5.7 left as is —
   just add a commented example to `README.md` under a "Testing changes" heading:
   ```yaml
   verify:
     profiles:
       - name: db
         when: ["migrations/**"]
         environment:
           database: { engine: postgres }
         commands:
           migrate-up: pnpm db:migrate
           migrate-down: pnpm db:rollback
         drivers: [sql, shell]
   ```

## Tests

- Docker provider with a fake runner: argv of each call (labels, loopback-only port,
  password not logged), port parsing, readiness polling and timeout, `stop` idempotent,
  docker-missing message.
- Sweep: removes containers of non-live runs only; docker absent is a no-op.
- SQL driver process: refuses without `BP_DATABASE_OWNED`, refuses a non-loopback host.
  Query and schema logic tested against an injected `pg`-like client (no real Postgres in
  unit tests).
- Driver spec: URL from vars only.

## Live check (report only)

If Docker is running, start the provider for real, run `select 1` through the SQL driver
process, stop, and confirm `docker ps -a --filter label=block-party.verify=1` is empty.
Record the output in the report.

## Acceptance criteria

- [ ] The above, proven by tests, and the live check's output in the report.
- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build` pass.
