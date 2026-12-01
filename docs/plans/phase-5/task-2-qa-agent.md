# Task 2: QA agent, drivers interface and results

## Goal

Given a running environment, start an independent QA agent with the profile's drivers as
MCP servers, and turn what it writes into validated, SHA-pinned results per acceptance
criterion, stored in the database.

## Context

- Task 1 (done): `src/core/verify/config.ts` (`VerifyProfile`, `VerifyConfig`),
  `src/core/verify/environment.ts` (`EnvironmentHandle` with `vars`, `url`, `logPath`).
- Agents: `ImplementerAdapter` and `ImplementerStartInput` in `src/core/agents/types.ts`;
  headless Claude in `src/core/agents/claude-headless.ts`. Per-role settings files come from
  `src/core/agents/claude-config.ts`; `agentEnv` in `env.ts`.
- `src/core/llm/claude-cli.ts` already knows `--strict-mcp-config`.
- Criteria matching: `src/server/acceptance-match.ts` (`matchCriteria`,
  `normalizeCriterion`). Core code must not import from `src/server`: move the module to
  `src/core/acceptance-match.ts` and update its imports (keep its tests passing).
- Plans: `parsePlan` in `src/core/run/plan.ts` gives the acceptance criteria.
- Store: `src/core/store/schema.ts` (`MIGRATIONS`, append only), `src/core/store/runs.ts`.
- Spec: ARCHITECTURE 5.7 ("Output: evidence per acceptance criterion") and 6
  (`verify_results`).

## Approach

### Headless adapter: MCP config

Add `mcpConfigPath?: string` to `ImplementerStartInput`. When set, headless Claude passes
`--mcp-config <path> --strict-mcp-config`. Add `'qa'` to `role`. Pane mode ignores both
(the QA agent is always headless).

### Drivers: `src/core/verify/drivers.ts`

```ts
export type DriverName = 'browser' | 'mcp-client' | 'sql' | 'shell';
export interface DriverContext {
  env: EnvironmentHandle; profile: VerifyProfile; worktree: string; evidenceDir: string;
}
export interface McpServerSpec { command: string; args: string[]; env?: Record<string, string> }
export interface Driver {
  name: DriverName;
  /** The MCP server to give the agent (keyed by `name` in the MCP config), or null. */
  mcpServer(ctx: DriverContext): McpServerSpec | null;
  /** Permission rules the QA agent needs for this driver, e.g. `mcp__browser__*`. */
  allowedTools(ctx: DriverContext): string[];
  /** One paragraph for the prompt: what the tools are for and when to prefer them. */
  promptHint(ctx: DriverContext): string;
}
export type DriverRegistry = Partial<Record<DriverName, Driver>>;
export function defaultDrivers(): DriverRegistry; // empty in this task; tasks 5–7 add drivers
```

MCP server names in the config are the driver names with `-` → `_` (`mcp_client`), so rules
read `mcp__mcp_client__*`. A profile naming a driver missing from the registry is an
infrastructure problem: `QaError` (below) with code `driver_missing`.

### Results: `src/core/verify/results.ts`

```ts
export const VerifyReportSchema; // zod
// { summary: string, criteria: { criterion: string, result: 'pass'|'fail'|'unverified',
//   evidence: string[] (default []), note?: string, steps?: string }[] }
export interface CriterionResult {
  criterion: string;                 // the plan's text, not the agent's
  result: 'pass' | 'fail' | 'unverified';
  evidence: string[];                // relative to the evidence dir, verified to exist inside it
  note: string | null;
}
export function normalizeResults(report: unknown, criteria: readonly string[], evidenceDir: string): {
  results: CriterionResult[]; summary: string; problems: string[];
};
```

- Every plan criterion gets exactly one result, in plan order. Matched with `matchCriteria`;
  an unmatched criterion is `unverified` with note "The tester did not report on this."
- An invalid or missing report: every criterion `unverified`, `problems` says why.
- Evidence: keep a path only if it is relative, resolves inside `evidenceDir`, exists, and
  neither it nor a parent inside `evidenceDir` is a symlink. Dropped paths go in `problems`.
- `pass` with no evidence stays `pass` (some checks are observations), but `problems` notes it.

### QA agent: `src/core/verify/qa-agent.ts`

```ts
export interface RunQaOptions {
  adapter: ImplementerAdapter; runId: string; profile: VerifyProfile; env: EnvironmentHandle;
  drivers: DriverRegistry; criteria: string[]; diffSummary: string; planPath: string | null;
  worktree: string; dir: string; headSha: string; model: string; timeoutMs: number; signal?: AbortSignal;
}
export interface QaOutcome { results: CriterionResult[]; summary: string; problems: string[]; reportPath: string }
export class QaError extends Error { code: 'driver_missing' | 'agent_failed' | 'timeout' }
export function runQaAgent(o: RunQaOptions): Promise<QaOutcome>;
```

- Files under `dir` (`<runDir>/verify/round-N/<profile>/`): `mcp.json`, `settings.json`,
  `prompt.md`, `evidence/`, and the report `verify.json`.
- Permissions: the drivers' `allowedTools`, plus `Read(<worktree>/**)`, `Glob`, `Grep`, and
  `Write(<dir>/evidence/**)` and `Write(<dir>/verify.json)`. Deny `Edit`, `Bash` (unless a
  driver allows exact Bash rules), `WebFetch`, `WebSearch`, and writes anywhere else. Model
  from options. Mode `dontAsk`-equivalent used by other headless roles (follow
  `claude-config.ts`).
- The prompt (keep it in `src/core/verify/prompt.ts`, tested as text):
  - You are testing a change you did not write; the implementer is not available.
  - The environment URL and how it was started; the diff summary; the plan path.
  - The criteria, numbered, verbatim.
  - The drivers' hints, in profile order: prefer the first that can observe a criterion.
  - Per criterion: a short test plan, run it, save evidence (screenshots, transcripts) in
    `evidence/`, and record `pass`, `fail` (with what you saw) or `unverified` (with why).
    Never mark `pass` without having observed it.
  - Write `verify.json` matching the schema (include the JSON Schema).
  - Do not modify the project's files.
- `agent_failed`: the adapter returned a failed outcome without writing a report.
  `timeout`: the turn timed out. A report that exists is used even if the turn errored.
- The session is stopped (`adapter.stop`, force) in `finally`.

### Store

Migration: `verify_results (id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, stage_id INTEGER NOT
NULL, round INTEGER NOT NULL, verified_sha TEXT NOT NULL, profile TEXT NOT NULL, position
INTEGER NOT NULL, criterion TEXT NOT NULL, result TEXT NOT NULL CHECK (result IN
('pass','fail','unverified')), evidence TEXT NOT NULL /* JSON array */, note TEXT)` with an
index on `(run_id, round)`. `RunStore.recordVerifyResults(runId, stageId, round, sha, profile,
results)` and `listVerifyResults(runId): VerifyResultRow[]` (ordered by round, profile order,
position).

## Tests

- Adapter: `mcpConfigPath` produces the two flags; absent → neither (existing behaviour).
- `normalizeResults`: exact and fuzzy matches; missing criterion; extra criterion ignored and
  noted; invalid JSON; evidence `../x`, absolute, missing, symlink to outside, symlinked
  directory → dropped.
- `runQaAgent` with a fake adapter and a fake driver: the MCP config file content, the
  allowed/denied rules, the prompt contains each criterion and hint, the report is read, a
  missing driver throws `driver_missing`, timeout → `timeout`, stop called on every path.
- Store round-trip and ordering.

## Acceptance criteria

- [ ] All of the above, proven by the tests.
- [ ] `acceptance-match` lives in core; nothing in `src/core` imports `src/server`.
- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build` pass.

## Out of scope

Pipeline wiring (task 3), real drivers (tasks 5–7), UI (task 4).
