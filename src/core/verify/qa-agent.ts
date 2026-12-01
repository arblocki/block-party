import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildSettings, hookArgv } from '../agents/claude-config.js';
import type { ImplementerAdapter, ImplementerSession } from '../agents/types.js';
import type { VerifyProfile } from './config.js';
import { mcpServerName, type Driver, type DriverContext, type DriverRegistry } from './drivers.js';
import type { EnvironmentHandle } from './environment.js';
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

export interface QaOutcome {
  results: CriterionResult[];
  summary: string;
  problems: string[];
  reportPath: string;
}

export class QaError extends Error {
  constructor(
    readonly code: 'driver_missing' | 'agent_failed' | 'timeout',
    message: string,
  ) {
    super(message);
    this.name = 'QaError';
  }
}

/** Claude Code's absolute-path rule form: a leading `//`. */
const absoluteRule = (p: string) => `//${p.replace(/^\/+/, '')}`;

/** The permission rules of the QA agent: what its drivers need, plus read-only project access. */
export function qaPermissions(
  driverRules: string[],
  worktree: string,
  dir: string,
): { allowedTools: string[]; disallowedTools: string[] } {
  const allowedTools = [
    ...new Set([
      ...driverRules,
      `Read(${absoluteRule(worktree)}/**)`,
      'Glob',
      'Grep',
      `Write(${absoluteRule(join(dir, 'evidence'))}/**)`,
      `Write(${absoluteRule(join(dir, 'verify.json'))})`,
    ]),
  ];
  // A deny beats an allow and `Edit` would also cover the Write tool, so edits are denied by
  // location: the project, and the files the pipeline wrote for this session. Anything not
  // allowed above is refused outright under permission mode `dontAsk`.
  const denied = [
    `Edit(${absoluteRule(worktree)}/**)`,
    ...['mcp.json', 'settings.json', 'agents.json', 'prompt.md', 'events.jsonl'].map(
      (f) => `Edit(${absoluteRule(join(dir, f))})`,
    ),
    'NotebookEdit',
    'WebFetch',
    'WebSearch',
  ];
  // Bash is denied outright unless a driver allowed exact Bash rules (a deny would win).
  if (!driverRules.some((r) => r === 'Bash' || r.startsWith('Bash('))) denied.push('Bash');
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
  const reportPath = join(o.dir, 'verify.json');
  const ctx: DriverContext = { env: o.env, profile: o.profile, worktree: o.worktree, evidenceDir };
  await mkdir(evidenceDir, { recursive: true });
  await rm(reportPath, { force: true });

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
  try {
    const { session: s, outcome } = await o.adapter.start({
      runId: o.runId,
      role: 'qa',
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
    session = s;

    let text: string | null = null;
    try {
      text = await readFile(reportPath, 'utf8');
    } catch {
      text = null;
    }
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
  } finally {
    if (session) {
      try {
        await o.adapter.stop(session, { force: true, runDir: o.dir, eventsPath });
      } catch {
        // The session is gone either way; do not hide the outcome.
      }
    }
  }
}
