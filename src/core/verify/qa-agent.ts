import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  SANDBOX_DENY_READ,
  buildSettings,
  hookArgv,
  protectedRunFiles,
} from '../agents/claude-config.js';
import type { ImplementerAdapter, ImplementerSession, TurnOutcome } from '../agents/types.js';
import type { VerifyProfile } from './config.js';
import { mcpServerName, type Driver, type DriverContext, type DriverRegistry } from './drivers.js';
import { verificationEnv, type EnvironmentHandle } from './environment.js';
import { unsafeBashCommand } from './bash-rules.js';
import { QaError } from './errors.js';
import { VERIFY_PROCESS_FILES } from './process-groups.js';
import { buildQaPrompt } from './prompt.js';
import { normalizeResults, type CriterionResult } from './results.js';

export interface RunQaOptions {
  adapter: ImplementerAdapter;
  runId: string;
  profile: VerifyProfile;
  env: EnvironmentHandle;
  drivers: DriverRegistry;
  criteria: string[];
  diffSummary: string;
  planPath: string | null;
  worktree: string;
  /** `<runDir>/verify/round-N/<profile>/` */
  dir: string;
  headSha: string;
  model: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export { QaError };

export interface QaOutcome {
  results: CriterionResult[];
  summary: string;
  problems: string[];
  reportPath: string;
}

/** Commands denied whenever Bash is opened for a driver's exact commands. */
export const BASH_DENIED = [
  ...'cat head tail less more grep egrep rg find fd ls file strings od xxd hexdump wc sort uniq cut awk sed base64 cp mv tee env printenv curl wget nc'.split(
    ' ',
  ),
];

/** Claude Code's absolute-path rule form: a leading `//`. */
const absoluteRule = (p: string) => `//${p.replace(/^\/+/, '')}`;

/** The permission rules of the QA agent: what its drivers need, plus read-only project access. */
export function qaPermissions(
  driverRules: string[],
  worktree: string,
  dir: string,
  driverDenies: string[] = [],
): { allowedTools: string[]; disallowedTools: string[] } {
  const allowedTools = [
    ...new Set([
      ...driverRules,
      `Read(${absoluteRule(worktree)}/**)`,
      'Glob',
      'Grep',
      // `Edit` rules govern every file-writing tool; `Write` is listed too, as the planner does.
      `Write(${absoluteRule(join(dir, 'evidence'))}/**)`,
      `Write(${absoluteRule(join(dir, 'verify.json'))})`,
      `Edit(${absoluteRule(join(dir, 'evidence'))}/**)`,
      `Edit(${absoluteRule(join(dir, 'verify.json'))})`,
    ]),
  ];
  // A deny beats an allow and `Edit` would also cover the Write tool, so edits are denied by
  // location: the project, and the files the pipeline wrote for this session. Anything not
  // allowed above is refused outright under permission mode `dontAsk`.
  const denied: string[] = [
    `Edit(${absoluteRule(worktree)}/**)`,
    ...[
      'mcp.json',
      'settings.json',
      'agents.json',
      'prompt.md',
      'events.jsonl',
      ...VERIFY_PROCESS_FILES,
    ].map((f) => `Edit(${absoluteRule(join(dir, f))})`),
    `Edit(${absoluteRule(join(worktree, '.claude'))}/**)`,
    // The run directory is `<runDir>/verify/round-N/<profile>/`: the pipeline's own files.
    ...protectedRunFiles(dirname(dirname(dirname(dir)))),
    ...SANDBOX_DENY_READ.flatMap((d) => {
      const g = `${d}/**`;
      return [`Read(${g})`, `Grep(${g})`, `Glob(${g})`];
    }),
    ...driverDenies,
    'NotebookEdit',
    'WebFetch',
    'WebSearch',
  ];
  // Bash is denied outright unless a driver allowed exact Bash rules (a deny would win).
  const bashRules = driverRules.filter((r) => r === 'Bash' || r.startsWith('Bash('));
  if (bashRules.length === 0) denied.push('Bash');
  else {
    // Claude Code runs its built-in read-only commands (cat, ls, grep ...) without an allow
    // rule, even under dontAsk (checked live: inside the working directory they ran). So the
    // commands that read, search, copy or reach the network are denied, except one a driver
    // lists itself. A command with an env prefix (`FOO=1 echo hi`) is refused, not run.
    const listed = new Set(bashRules.map((r) => r.slice(5, -1).trim().split(/\s+/)[0]));
    for (const cmd of BASH_DENIED) if (!listed.has(cmd)) denied.push(`Bash(${cmd}:*)`);
  }
  return { allowedTools, disallowedTools: denied.filter((r) => !allowedTools.includes(r)) };
}

export async function runQaAgent(o: RunQaOptions): Promise<QaOutcome> {
  const drivers: Driver[] = [];
  for (const name of o.profile.drivers) {
    const d = o.drivers[name];
    if (!d) {
      throw new QaError(
        'driver_missing',
        `Profile "${o.profile.name}" needs the "${name}" driver, which is not available.`,
      );
    }
    drivers.push(d);
  }

  const evidenceDir = join(o.dir, 'evidence');
  const ctx0: DriverContext = { env: o.env, profile: o.profile, worktree: o.worktree, evidenceDir };
  for (const d of drivers) {
    for (const r of d.allowedTools(ctx0)) {
      if (r === 'Bash' || r === 'Bash(*)' || (r.startsWith('Bash(') && r.startsWith('Bash(*'))) {
        throw new Error(`Driver "${d.name}" allows too much of Bash: ${r}`);
      }
      if (r.startsWith('Bash(') && r.endsWith(')')) {
        const bad = unsafeBashCommand(r.slice(5, -1));
        if (bad) throw new Error(`Driver "${d.name}" rule ${r} ${bad}`);
      }
    }
  }
  const reportPath = join(o.dir, 'verify.json');
  const ctx: DriverContext = { env: o.env, profile: o.profile, worktree: o.worktree, evidenceDir };
  await mkdir(evidenceDir, { recursive: true });
  await rm(reportPath, { force: true });
  // Evidence of an earlier round or commit must not pass for this one's.
  for (const f of await readdir(evidenceDir)) {
    await rm(join(evidenceDir, f), { recursive: true, force: true });
  }

  const mcpServers: Record<string, unknown> = {};
  for (const d of drivers) {
    const spec = d.mcpServer(ctx);
    if (spec) mcpServers[mcpServerName(d.name)] = spec;
  }
  const mcpConfigPath = join(o.dir, 'mcp.json');
  const settingsPath = join(o.dir, 'settings.json');
  const agentsPath = join(o.dir, 'agents.json');
  const eventsPath = join(o.dir, 'events.jsonl');
  const permissionMode = 'dontAsk';
  const perms = qaPermissions(
    drivers.flatMap((d) => d.allowedTools(ctx)),
    o.worktree,
    o.dir,
    drivers.flatMap((d) => d.disallowedTools?.(ctx) ?? []),
  );
  const prompt = buildQaPrompt({
    criteria: o.criteria,
    hints: drivers.map((d) => ({ name: d.name, hint: d.promptHint(ctx) })),
    profileName: o.profile.name,
    envUrl: o.env.url,
    envStart: o.profile.environment.start ?? null,
    diffSummary: o.diffSummary,
    planPath: o.planPath,
    worktree: o.worktree,
    evidenceDir,
    reportPath,
  });
  await Promise.all([
    writeFile(mcpConfigPath, JSON.stringify({ mcpServers }, null, 2)),
    writeFile(
      settingsPath,
      JSON.stringify(buildSettings({ hookArgv: hookArgv(), eventsPath, permissionMode }), null, 2),
    ),
    writeFile(agentsPath, '{}'),
    writeFile(join(o.dir, 'prompt.md'), prompt),
  ]);

  let session: ImplementerSession | undefined;
  let outcome: TurnOutcome;
  try {
    const r = await o.adapter.start({
      runId: o.runId,
      role: 'qa',
      env: verificationEnv(o.profile, o.env.vars),
      cwd: o.worktree,
      runDir: o.dir,
      prompt,
      model: o.model,
      agentsPath,
      settingsPath,
      eventsPath,
      reportPath,
      permissionMode,
      allowedTools: perms.allowedTools,
      disallowedTools: perms.disallowedTools,
      mcpConfigPath,
      timeoutMs: o.timeoutMs,
      signal: o.signal,
      onSession: (x) => {
        session = x;
      },
    });
    session = r.session;
    outcome = r.outcome;
  } finally {
    // Stop first: nothing may write the report or evidence while it is read.
    if (session) {
      try {
        await o.adapter.stop(session, { force: true, runDir: o.dir, eventsPath });
      } catch {
        // The session is gone either way; do not hide the outcome.
      }
    }
  }

  {
    const text = await readFile(reportPath, 'utf8').catch(() => null);
    if (text === null) {
      if (outcome.kind === 'timeout') {
        throw new QaError('timeout', `The tester did not finish within ${o.timeoutMs} ms.`);
      }
      const detail =
        outcome.kind === 'no_report'
          ? (outcome.detail ?? 'no report')
          : outcome.kind === 'exited'
            ? outcome.reason
            : outcome.kind === 'permission'
              ? outcome.message
              : 'no report';
      throw new QaError('agent_failed', `The tester ended without a report: ${detail}`);
    }
    let parsed: unknown;
    let jsonProblem: string | null = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      jsonProblem = 'The tester wrote a report that is not valid JSON.';
    }
    const n = normalizeResults(parsed, o.criteria, evidenceDir);
    return {
      results: n.results,
      summary: n.summary,
      problems: jsonProblem ? [jsonProblem, ...n.problems] : n.problems,
      reportPath,
    };
  }
}
