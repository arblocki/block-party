# Task 3: Verify in the pipeline

## Goal

A run whose diff matches a verify profile is tested after its review loop is clean and
before it publishes. Failures go back to the implementer as `e2e` findings; an environment
that won't start blocks the run; results are pinned to a SHA; resume, cancel and reconcile
all understand the new stage.

## Context

- Tasks 1–2 (done): `src/core/verify/` — `loadVerifyConfig`, `selectProfiles`,
  `withEnvironment`, `EnvironmentError`, `runQaAgent`, `QaError`, `DriverRegistry`,
  `defaultDrivers`, `CriterionResult`; `RunStore.recordVerifyResults` / `listVerifyResults`.
- `src/core/run/pipeline.ts`:
  - `runPipeline`: `implement` → `verifyLoop` → `finishRun`.
  - `verifyLoop` is the local CI + Codex review loop. **Rename it `reviewLoop`** everywhere
    (including `resume.ts`'s `ResumeSteps`) so "verify" means only the new stage.
  - `fixTurn(ctx, kind, n, inputPath, extra)`, `checksGreen`, `inStage`, `setStage`,
    `Halt('blocked', note)`, `acceptReview` (event `review.accepted`), `restForReview`,
    `publishAndWait` (which calls the review loop again after a CI fix), and `continueRun`'s
    feedback path (which also runs the review loop).
- `src/core/run/machine.ts`: stages and transitions. `src/core/store/runs.ts`: `StageKind`.
- `src/core/run/resume.ts`: `resumePoint` and `ResumeSteps`.
- `src/server/reconcile.ts`: active stages found on server start become `interrupted`.
- Findings: `Finding` in `src/core/reviewer/findings.ts` (category `e2e` exists);
  `ctx.rec.recordFindings(round, findings, triage)`.
- Final review inbox item: `restForReview`.

## Approach

1. **Stage machine.** Add active stage `verifying`. Moves: `reviewing → verifying`;
   `verifying → fixing | publishing | complete | awaiting_review` (+ the usual blocked,
   failed, cancelled, interrupted, decision); `awaiting_decision → verifying`; `verifying`
   is a resume target. Stage kinds `verify` and `verify-fix` (a turn kind, like
   `review-fix`; add to `resume.ts` `TURN_KINDS`).
2. **Deps.** `PipelineDeps.verify?: { drivers: DriverRegistry; database?: DatabaseProvider;
   startEnvironment?: typeof startEnvironment; runQaAgent?: typeof runQaAgent }` — defaults
   are the real ones; tests inject fakes. The server's `RunManager` passes
   `{ drivers: defaultDrivers() }`.
3. **Config.** `preflight` loads `loadVerifyConfig(worktree)` onto `ctx.verifyConfig`. An
   invalid `verify:` section fails the run at preflight with the error (like `run:`).
4. **`verifyStage(ctx)`**, called wherever the review loop returning means "head accepted"
   and the run is about to publish or rest: in `runPipeline`, in `publishAndWait` after a
   CI-fix's review loop, and in `continueRun`'s feedback path. One helper,
   `reviewAndVerify(ctx, opts)`, does review loop then verify, looping while verify sent work
   back.
   - Changed files: `git diff --name-only <baseSha>..<head>`. Profiles: `selectProfiles`.
     None (or no `verify:`) → event `verify.skipped` with the reason, and return.
   - Criteria: the approved plan's acceptance criteria. None → `verify.skipped` ("the plan
     has no acceptance criteria").
   - `setStage(ctx, 'verifying', 'round N')`. For each selected profile, one `inStage(ctx,
     'verify', N, { headSha, profile }, …)`: `withEnvironment` around `runQaAgent`. Output:
     counts by result, report path, problems. `recordVerifyResults` with the stage id.
   - The diff summary for the agent: `git diff --stat base..head` plus the plan title.
   - `EnvironmentError` → `Halt('blocked', "Couldn't start the <profile> test environment:
     <first log line>… (log: <path>)")`. `QaError` (`driver_missing`, `agent_failed`,
     `timeout`) → `Halt('blocked', …)` with a plain reason. Both stage rows end `blocked`.
   - Any `fail` → findings: one per failed criterion, `{ severity: 'P1', category: 'e2e',
     title: "Doesn't work: <criterion>" (truncated to the schema's limit), body: note +
     evidence paths + "Profile: <name>", file/line as the schema allows for a non-code
     finding }`, recorded with triage `auto_fix`. Written to
     `inputs/verify-failures-<N>.json`, then `fixTurn(ctx, 'verify-fix', N, path, {})`, then
     back through the review loop and verify again.
   - `verify.maxVerifyRounds` caps verify-fix turns per pass (count like the other fix
     rounds, against `fixBase`). At the cap with failures → `Halt('blocked', "Still failing
     after N fix round(s): <criteria>")`.
   - All `pass`/`unverified` → event `verify.result` and return.
5. **Cancel.** Cancel aborts the signal; `withEnvironment`'s `finally` tears down. The stage
   row ends `cancelled`. Nothing else is needed, but prove it in a test.
6. **Resume.** `resumePoint`: after the review is accepted on head, if verify applies (the
   resume evidence gets `verifyApplies: boolean`, computed by the caller from config + diff +
   criteria) and there is no `verify` stage row with `state: 'succeeded'` and `headSha ===
   head` for every selected profile → `{ kind: 'verify' }`. A verify-fix turn interrupted
   mid-turn resumes like other turns. `continueRun`'s resume dispatch calls
   `verifyStage` then `finishRun`.
7. **Final review item.** `restForReview`'s body adds one line: "Tested: 3 work, 1 couldn't
   be checked." / "Not tested: no test setup matches this change." — built from the latest
   verify results on the current head (`listVerifyResults`).
8. **Reconcile.** `verifying` is active, so it becomes `interrupted` like the others. Check
   that nothing in reconcile lists active stages by hand; if it does, add `verifying`.

## Tests (`pipeline.test.ts`, `resume.test.ts`, `machine.test.ts`)

Use fake `startEnvironment` / `runQaAgent`.

- No profile matches → skipped event, publish happens, no `verify` stage row.
- All pass → `verifying` between `reviewing` and `publishing`; results stored with the head.
- One fail → `e2e` P1 finding recorded, `verify-fix` turn with the failures file, checks and
  review run again, verify runs again on the **new** head, then publish.
- Fails past `maxVerifyRounds` → `blocked` with the criteria in the note.
- `EnvironmentError` → `blocked`, note has the log path; stage row `blocked`.
- Two matching profiles → two stage rows, both stored.
- Cancel while the QA agent runs → environment `stop` called, run `cancelled`.
- Resume: accepted review on head, no verify row → `verify`; verify succeeded on an older
  head only → `verify`; succeeded on head → `publish`.
- Feedback continuation and CI-fix both pass through verify.
- Final review body line for tested / not tested.
- Machine: the new moves, and that `verifying` cannot go to `implementing`.

## Acceptance criteria

- [ ] Everything above is proven by tests; `verifyLoop` no longer exists (renamed).
- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build` pass.

## Out of scope

UI and PR body (task 4); real drivers (tasks 5–7).
