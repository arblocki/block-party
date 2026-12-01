# Phase 5: the verify stage (agentic end-to-end testing)

## Goal

After the review loop is clean, block-party checks that the change actually works when
someone uses it. It starts the project the way a person would, hands an independent QA agent
the acceptance criteria and a set of tools for the project type (a browser, an MCP client, a
database), and gets back pass, fail or unverified for each criterion, with evidence. Failures
go back to the implementer through the normal fix loop. When the environment can't start, the
run waits in the inbox instead of making the implementer chase a broken setup.

Exit check (ARCHITECTURE 10, Phase 5): a web change and a non-web change (an MCP server or a
database) each get verified with real evidence and no manual setup.

## Context

- Spec: `docs/ARCHITECTURE.md` section 5.7 (verify stage), 6 (`verify_results`), 10
  (Phase 5).
- The pipeline (`src/core/run/pipeline.ts`):
  - `runPipeline` → `implement` → `verifyLoop` (despite its name, the local CI + Codex review
    loop) → `finishRun` (publish, or rest for review).
  - `continueRun` handles answers. `resume.ts` `resumePoint` picks where a stopped run
    re-enters from its stage rows.
  - Stages: `src/core/run/machine.ts`; stage kinds: `StageKind` in `src/core/store/runs.ts`.
- Agents: `ImplementerAdapter` (`src/core/agents/types.ts`), headless Claude in
  `claude-headless.ts`. `agentEnv` (`src/core/agents/env.ts`) scrubs secrets.
- Findings: category `e2e` already exists in the reviewer schema
  (`src/core/reviewer/findings.ts`).
- Repo config: `.block-party.yaml`. `run:` is parsed by `src/core/run/config.ts`; `checks:`
  by `src/core/checks/load.ts`.
- block-party itself honours `BLOCK_PARTY_HOME` (data dir) and `BLOCK_PARTY_TOKEN`.

## Decisions

1. **Verify sits between a clean review and publishing.** New active stage `verifying`,
   stage kinds `verify` and `verify-fix`. A run whose repo has no verify profile, or whose
   diff matches none, skips it with an event and a note in the final review item.
2. **Every profile whose `when` globs match the diff runs**, in file order, each with its own
   environment and QA session. (ARCHITECTURE 13 open question: settled this way.)
3. **The QA agent is headless Claude**, a fresh session every time (never the implementer's),
   with `--strict-mcp-config` and an MCP config built from the profile's drivers. It may read
   the worktree and write only inside its evidence directory. Model: `verify.model`, default
   `sonnet`.
4. **Drivers are MCP servers.** Browser: Playwright MCP (`@playwright/mcp`), restricted to the
   environment's origin. MCP client and SQL: small stdio MCP servers of our own, built with
   `@modelcontextprotocol/sdk`. Shell commands: exact `Bash(...)` rules listed in the
   profile, as for checks.
5. **Results.** `fail` → an `e2e` finding (P1) → fix turn → local CI → review → verify again,
   capped by `verify.maxVerifyRounds` (default 2); past the cap the run is `blocked`.
   `unverified` is allowed and shows as a gap, never a pass. An environment that won't start
   → `blocked` with the environment log, resumable.
6. **Teardown always runs**, on success, failure, cancel and timeout: the environment's
   process group is killed and ephemeral databases are removed. On server start, reconcile
   removes containers labelled with a run that is no longer verifying.
7. **Remote hosts and the computer-use driver move to Phase 6.** Both need a dedicated
   machine, and neither is needed for the exit check. The roadmap moves them.

## Global constraints

1. TypeScript strict, ESM (`.js` suffixes in node code), Node ≥ 22. New runtime
   dependencies only where a task names them: `@playwright/mcp` (task 5),
   `@modelcontextprotocol/sdk` (task 6), `pg` and `@types/pg` (task 7). Pin exact versions.
2. Unit tests never launch `claude`, `codex`, `herdr`, `docker`, a browser, or reach the
   network. Use injected fakes. Small `node -e` child processes are fine for environment
   lifecycle tests.
3. Never destroy work: no force push, branch deletion, `worktree remove`, or deleting run
   directories. Verify never commits.
4. Verify safety (5.7): a profile never points at production; the SQL driver only ever
   connects to the database the run created (it takes no connection string from the agent);
   drivers get credentials only inside the verify stage; the browser is limited to the
   environment's origin.
5. Every new HTTP endpoint is under `/api/*`, token-guarded. Evidence files are served only
   from inside the run's `verify/` directory (no path traversal, no symlinks out).
6. Agent output is data: `verify.json` is schema-validated, displayed, never executed.
7. Migrations append to `MIGRATIONS` in `src/core/store/schema.ts`; never edit an old one.
8. UI text is plain English for someone new to block-party: the stage is "Testing the
   change", results are "Works", "Doesn't work" and "Couldn't check". No `verifying`,
   `e2e` or `profile` as labels.
9. Each task passes `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test` and
   `pnpm build`.

## Tasks

Sequential; each has a brief in `docs/plans/phase-5/`.

1. **Verify profiles and environment lifecycle** (`task-1-environment.md`).
2. **QA agent, drivers interface and results** (`task-2-qa-agent.md`).
3. **Verify in the pipeline** (`task-3-pipeline.md`).
4. **Verify results in the UI and the PR** (`task-4-ui.md`).
5. **Browser driver and block-party's own profile** (`task-5-browser.md`).
6. **MCP-client and shell drivers** (`task-6-mcp-client.md`).
7. **Ephemeral Postgres and the SQL driver** (`task-7-postgres.md`).
8. **Exit check and docs**:
   - A real web change on block-party verified in the browser, with screenshots.
   - A real non-web change (an MCP server or a database migration) verified with real
     evidence, no manual setup.
   - Update the ARCHITECTURE checkboxes, roadmap and decision log.

## Review focus

1. An environment that hangs, crashes after becoming ready, or ignores SIGTERM is still torn
   down: no stray processes or containers after success, failure, cancel or a server kill.
2. A QA agent that writes no `verify.json`, invalid JSON, or criteria that don't match the
   plan's never produces a pass: missing criteria are `unverified`.
3. A `fail` on a head the implementer then fixes is re-verified on the new head, and results
   are pinned to the SHA they ran on (a resume does not reuse results from another head).
4. Evidence paths in `verify.json` that point outside the evidence directory are dropped, and
   the evidence endpoint refuses `..`, absolute paths and symlinks.
5. The SQL driver refuses to run when its database is not the run's container, and the
   browser driver cannot navigate off the environment's origin.

## Acceptance criteria

- [ ] A run on a repo with a matching profile goes review → testing → publish, and its run
      view shows each criterion with its result and evidence. [browser]
- [x] A `fail` result produces an `e2e` finding, a fix turn, and verification again on the
      new head (tests).
- [x] An environment that never becomes ready blocks the run with the environment log, and
      leaves no running process (tests).
- [x] Cancel during verify tears the environment down (tests).
- [x] The browser driver verifies a block-party UI change with screenshots. [browser]
- [x] The MCP-client driver or the Postgres driver verifies a non-web change. [live]
- [x] `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test` and `pnpm build` pass.

## Out of scope

- Remote hosts, structured app drivers (Ableton) and the computer-use driver (Phase 6).
- Hosted database branches (Neon). Local Docker Postgres only.
- Verifying on Safari or mobile browsers.

## Final review and execution record (2026-11-30)

All seven implementation tasks received individual reviews. The final whole-branch review
resumed after Claude reached its usage limit. It found and addressed four integration gaps:
QA migration commands inherited the parent's database URL; a detached MCP target could
outlive cancellation; an already-published head could skip newly applicable verification on
resume; and a hard-killed server had no durable identity for its QA and MCP target groups.
The final fixes have dedicated environment, resume, cancellation and restart regressions.

The earlier real Claude browser smoke passed with a screenshot of block-party's home page.
Fresh full QA-agent exit attempts reached the real browser and SQL drivers but received
`usage_limit_reached` (HTTP 429) before producing a report. No pass was recorded for those
attempts. `scripts/verify-exit.ts` preserves that distinction: the default mode requires
real QA reports and evidence; `--drivers-only` exercises the live tools directly without
claiming an agent pass. The full agent-driven exit criterion remains pending a quota reset.

The direct live checks passed against the production drivers. Browser checks exercised the
new Testing results panel: latest and earlier rounds, all three badges, the earlier-version
warning, text and image evidence links, and zero browser console errors. Postgres checks
applied a real migration up/down/up with the scoped `DATABASE_URL`, checked preserved data,
defaults and constraints, enforced the 200-row cap and rejected multi-statement queries.
The test container was removed. Screenshots, SQL transcripts and cleanup records are kept
at `/private/tmp/block-party-phase5-exit-direct`; blocked agent attempts are separately kept
at `/private/tmp/block-party-phase5-exit-qa-blocked`. These are local execution artifacts,
not committed fixtures or QA-agent pass reports.

Final complete gate: typecheck, lint, formatting and production build passed; 2,136 tests
passed and 2 were skipped across 129 test files. The scoped fix review found no remaining
critical or important issue. Crash cleanup is performed on server restart; process records
are checked against an OS start identity before signalling, and live owners are preserved.
