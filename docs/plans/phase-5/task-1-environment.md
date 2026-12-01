# Task 1: Verify profiles and environment lifecycle

## Goal

block-party can read a repo's `verify:` section, pick the profiles a diff touches, start a
profile's environment (a process, optionally with a database), wait until it is ready, and
always tear it down. No agent yet: this is the part that must never leak processes.

## Context

- `.block-party.yaml` is read by `readRunSection` in `src/core/run/config.ts` (the `run:`
  section; it loops over `REPO_CONFIG_FILES` from `src/core/risk/repo-config.ts`). The
  `verify:` section is a **top-level** key, a sibling of `run:` and `checks:`.
- Globs: reuse `matchGlob` / `globToRegExp` from `src/core/risk/glob.ts`.
- `agentEnv(base)` in `src/core/agents/env.ts` drops tokens and secrets from an env. The
  environment's processes start from `agentEnv(process.env)` (they run code the agent wrote).
- Spec: `docs/ARCHITECTURE.md` 5.7 (the profile YAML example there is illustrative; the
  schema below is binding).

## Approach

### `src/core/verify/config.ts`

```ts
export const VerifyConfigSchema: z.ZodType<...>;
export type VerifyConfig = z.infer<typeof VerifyConfigSchema>;
export type VerifyProfile = VerifyConfig['profiles'][number];
export function readVerifySection(repoDir: string): unknown;      // top-level `verify:`
export function resolveVerifyConfig(section: unknown): VerifyConfig; // throws a readable Error like resolveRunConfig
export function loadVerifyConfig(repoDir: string): VerifyConfig;
export function selectProfiles(config: VerifyConfig, changedFiles: readonly string[]): VerifyProfile[];
```

Schema (defaults in brackets):

- `profiles: Profile[]` [`[]`]; `maxVerifyRounds: int ≥ 0` [2]; `model: string` [`sonnet`];
  `timeoutMs: int > 0` [30 min] (the QA agent's turn timeout).
- `Profile`:
  - `name`: `/^[a-z0-9][a-z0-9-]*$/`, unique across profiles.
  - `when: string[]` (min 1): globs matched against changed paths.
  - `environment` [`{}`]:
    - `start?: string`: a shell command run in the worktree (or `cwd`).
    - `cwd?: string`: relative, must stay inside the worktree (reject `..` and absolute).
    - `env?: Record<string, string>`.
    - `url?: string`: what the QA agent opens (`{…}` placeholders allowed).
    - `ready?`: exactly one of `{ log: string }` (a regex tested against each output line),
      `{ http: string }` (any HTTP response with status < 500), or `{ tcp: true }` (the
      `{port}` accepts a connection). With no `ready`, the environment is ready once `start`
      has run for 1 s without exiting, or immediately when there is no `start`.
    - `timeoutMs: int > 0` [120000]: time allowed to become ready.
    - `database?: { engine: 'postgres'; image: string ['postgres:16-alpine'] }`.
  - `drivers: string[]` (min 1), each one of `browser`, `mcp-client`, `sql`, `shell`.
  - `mcpServer?: { command: string; args: string[] [[]]; env: Record<string,string> [{}] }`:
    required when `drivers` has `mcp-client`.
  - `commands: Record<string, string>` [{}]: named shell commands (`migrate-up: pnpm db:up`),
    required non-empty when `drivers` has `shell`.
  - `sql` requires `environment.database`.

`selectProfiles` returns every profile with at least one `when` glob matching at least one
changed file, in file order.

### Placeholders: `src/core/verify/placeholders.ts`

`expandPlaceholders(text: string, vars: Record<string, string>): string` replaces `{name}`
for known names and throws on an unknown `{name}` (so a typo fails loudly). Names:

- `port`: a free TCP port on 127.0.0.1 chosen by block-party before start.
- `secret`: 32 random bytes, base64url, fresh per environment.
- `tmpDir`: a fresh directory under `<runDir>/verify/<round>/<profile>/tmp`.
- `databaseUrl`: only when the profile has a database.
- `worktree`: the worktree path.
- `url`: the expanded `environment.url` (usable in `mcpServer.args`/`env`, not in `url`).

`{{` is a literal `{`. Placeholders are expanded in `start`, `env` values, `url`,
`ready.http`, `mcpServer.command/args/env` and `commands`.

### `src/core/verify/environment.ts`

```ts
export interface DatabaseHandle { url: string; stop(): Promise<void> }
export interface DatabaseProvider {
  create(opts: { runId: string; image: string; signal?: AbortSignal }): Promise<DatabaseHandle>;
}
export interface EnvironmentHandle {
  profile: VerifyProfile;
  vars: Record<string, string>;   // the placeholder values above
  url: string | null;             // expanded environment.url
  logPath: string;                // combined stdout+stderr of `start`
  /** Rejects when the started process exits after becoming ready (crash), for callers that race it. */
  exited: Promise<{ code: number | null; signal: string | null }>;
  stop(): Promise<void>;          // idempotent
}
export class EnvironmentError extends Error { readonly logTail: string; readonly logPath: string }
export interface StartEnvironmentOptions {
  runId: string; profile: VerifyProfile; worktree: string; dir: string; // <runDir>/verify/round-N/<profile>
  baseEnv?: NodeJS.ProcessEnv;    // default agentEnv(process.env)
  database?: DatabaseProvider;
  signal?: AbortSignal;
}
export function startEnvironment(o: StartEnvironmentOptions): Promise<EnvironmentHandle>;
export function withEnvironment<T>(o: StartEnvironmentOptions, fn: (h: EnvironmentHandle) => Promise<T>): Promise<T>;
```

- `start` runs as `sh -c <cmd>` with `detached: true` (own process group), stdin ignored,
  stdout+stderr appended to `logPath`. Env: `baseEnv` + `PORT={port}` +
  `DATABASE_URL={databaseUrl}` (when set) + the expanded profile `env` (profile wins).
- `stop`: SIGTERM to the process group (`process.kill(-pid)`), SIGKILL to the group after
  5 s if anything is still alive, then the database's `stop()`. Errors from an
  already-dead group are ignored. Safe to call twice and concurrently.
- Not ready: the process exits before ready, `timeoutMs` passes, the database fails, or the
  signal aborts → stop everything, then throw `EnvironmentError` with the last 60 log
  lines (abort throws the signal's reason instead, after stopping).
- A database is created before `start` (its URL fills `{databaseUrl}`), and is stopped if
  anything later fails.
- `withEnvironment` always calls `stop()` in `finally`.

## Tests (`src/core/verify/*.test.ts`)

- Schema: defaults; unknown driver; `mcp-client` without `mcpServer`; `shell` without
  `commands`; `sql` without a database; duplicate names; `cwd: ../x` rejected; a readable
  error message names the path.
- `selectProfiles`: none, one, several matching, order kept.
- Placeholders: every name; unknown name throws; `{{`.
- Environment, using `node -e` scripts as `start`:
  - log probe, http probe (a tiny `http.createServer` on `{port}`), tcp probe, no probe;
  - exits before ready → `EnvironmentError` with the log tail;
  - never ready → times out, and the process group (including a grandchild the script
    spawned) is gone afterwards (check with `process.kill(pid, 0)`);
  - a script that ignores SIGTERM is SIGKILLed;
  - abort during start stops it;
  - a fake `DatabaseProvider`: URL reaches the env and `{databaseUrl}`, `stop` called on
    success and on a failed start;
  - `GITHUB_TOKEN` in `baseEnv` default path does not reach the process (use `agentEnv`).

## Acceptance criteria

- [ ] `loadVerifyConfig` reads `verify:` from `.block-party.yaml`; invalid config throws an
      error that names the bad field.
- [ ] `startEnvironment` / `withEnvironment` meet every bullet above, proven by the tests.
- [ ] No test leaves a child process running.
- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build` pass.

## Out of scope

The QA agent, drivers, pipeline wiring, Docker (task 7 implements `DatabaseProvider`).
