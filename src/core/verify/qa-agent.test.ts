import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImplementerAdapter, ImplementerStartInput, TurnOutcome } from '../agents/types.js';
import type { VerifyProfile } from './config.js';
import type { Driver, DriverRegistry } from './drivers.js';
import { startEnvironment, type EnvironmentHandle } from './environment.js';
import { createHeadlessClaude } from '../agents/claude-headless.js';
import { fakeSpawn } from '../llm/fake-spawn.testutil.js';
import { appendHookEvent } from '../agents/hook.js';
import { runsRoot } from '../run/paths.js';
import { QaError, qaPermissions, runQaAgent, type RunQaOptions } from './qa-agent.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-qa-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const profile = (drivers: VerifyProfile['drivers']): VerifyProfile =>
  ({
    name: 'web',
    when: ['**'],
    environment: { start: 'pnpm dev', timeoutMs: 1000 },
    drivers,
    commands: {},
  }) as unknown as VerifyProfile;

const env = {
  vars: {},
  url: 'http://localhost:4000',
  logPath: '/x.log',
  exited: new Promise(() => {}),
  stop: async () => {},
} as unknown as EnvironmentHandle;

const fakeDriver: Driver = {
  name: 'browser',
  mcpServer: () => ({ command: 'fake-mcp', args: ['--x'], env: { A: '1' } }),
  allowedTools: () => ['mcp__browser__*'],
  promptHint: () => 'Use the browser tools for anything visible.',
};

function adapter(
  act: (i: ImplementerStartInput) => TurnOutcome | Promise<TurnOutcome>,
): ImplementerAdapter & { starts: ImplementerStartInput[]; stop: ReturnType<typeof vi.fn> } {
  const starts: ImplementerStartInput[] = [];
  const stop = vi.fn(async () => {});
  return {
    starts,
    stop,
    async start(input: ImplementerStartInput) {
      starts.push(input);
      const session = { mode: 'headless' as const, sessionId: 's1', cwd: input.cwd };
      input.onSession?.(session);
      return { session, outcome: await act(input) };
    },
    send: async () => ({ kind: 'report' }),
    describe: () => 'x',
  } as never;
}

const opts = (a: ImplementerAdapter, over: Partial<RunQaOptions> = {}): RunQaOptions => ({
  adapter: a,
  runId: 'r1',
  profile: profile(['browser']),
  env,
  drivers: { browser: fakeDriver } as DriverRegistry,
  criteria: ['Login works', 'Logout works'],
  diffSummary: 'Changed login.',
  planPath: '/plans/v1.md',
  worktree: '/wt',
  dir,
  headSha: 'abc',
  model: 'sonnet',
  timeoutMs: 1000,
  ...over,
});

const writeReport = (i: ImplementerStartInput, body: unknown) => {
  mkdirSync(join(dir, 'evidence'), { recursive: true });
  writeFileSync(join(dir, 'evidence', 's.png'), 'x');
  writeFileSync(i.reportPath, typeof body === 'string' ? body : JSON.stringify(body));
};

describe('runQaAgent', () => {
  it.each([false, true])(
    'launches QA shell commands with the actual environment values (profile overrides: %s)',
    async (overrides) => {
      vi.stubEnv('DATABASE_URL', 'postgres://production-sentinel');
      vi.stubEnv('GITHUB_TOKEN', 'parent-secret');
      const orchestratorHome = join(dir, 'orchestrator');
      const qaDir = join(orchestratorHome, 'runs', 'r1', 'verify', 'round-1', 'api');
      vi.stubEnv('BLOCK_PARTY_HOME', orchestratorHome);
      vi.stubEnv('BLOCK_PARTY_RUN_ID', 'r1');
      const p = profile(['shell', 'sql']);
      p.commands = { migrate: 'pnpm db:migrate' };
      p.environment = {
        start: `${JSON.stringify(process.execPath)} -e "require('fs').writeFileSync('started-env.json', JSON.stringify(process.env)); console.log('READY'); setInterval(() => {}, 1000)"`,
        timeoutMs: 5000,
        ready: { log: 'READY' },
        database: { engine: 'postgres', image: 'postgres:16-alpine' },
        env: {
          PROFILE_PATH: '{tmpDir}/fixture',
          BLOCK_PARTY_HOME: '{tmpDir}',
          BLOCK_PARTY_RUN_ID: 'profile-app',
          ...(overrides ? { PORT: '4567', DATABASE_URL: '{databaseUrl}?profile=1' } : {}),
        },
      };
      const h = await startEnvironment({
        runId: 'r1',
        profile: p,
        worktree: dir,
        dir: join(dir, 'environment'),
        database: { create: async () => ({ url: 'postgres://ephemeral', stop: async () => {} }) },
      });
      try {
        const f = fakeSpawn(() => ({
          stdout: '',
          onRun: () => {
            writeFileSync(join(qaDir, 'verify.json'), '{}');
          },
        }));
        await runQaAgent(
          opts(createHeadlessClaude({ spawnFn: f.spawnFn }), {
            env: h,
            profile: p,
            worktree: dir,
            dir: qaDir,
            drivers: {
              shell: {
                ...fakeDriver,
                name: 'shell',
                allowedTools: () => ['Bash(pnpm db:migrate)'],
              },
              sql: { ...fakeDriver, name: 'sql' },
            },
          }),
        );
        const launched = f.calls[0]!.env!;
        const started = JSON.parse(
          readFileSync(join(dir, 'started-env.json'), 'utf8'),
        ) as NodeJS.ProcessEnv;
        expect(launched.DATABASE_URL).toBe(
          overrides ? 'postgres://ephemeral?profile=1' : 'postgres://ephemeral',
        );
        for (const key of ['DATABASE_URL', 'PORT', 'PROFILE_PATH'])
          expect(launched[key]).toBe(started[key]);
        expect(launched.GITHUB_TOKEN).toBeUndefined();
        expect(started.BLOCK_PARTY_HOME).toBe(h.vars.tmpDir);
        expect(started.BLOCK_PARTY_RUN_ID).toBe('profile-app');
        expect(launched.BLOCK_PARTY_HOME).toBe(orchestratorHome);
        expect(launched.BLOCK_PARTY_RUN_ID).toBe('r1');
        expect(
          appendHookEvent({
            eventsPath: join(qaDir, 'events.jsonl'),
            runsRoot: runsRoot(launched),
            stdin: '{"hook_event_name":"Stop"}',
          }),
        ).toBeNull();
      } finally {
        await h.stop();
      }
    },
  );

  it('configures the session, reads the report and stops the session', async () => {
    const a = adapter((i) => {
      writeReport(i, {
        summary: 'ok',
        criteria: [
          { criterion: 'Login works', result: 'pass', evidence: ['s.png'] },
          { criterion: 'Logout works', result: 'fail', note: 'nope' },
        ],
      });
      return { kind: 'report' };
    });
    const out = await runQaAgent(opts(a));
    expect(out.reportPath).toBe(join(dir, 'verify.json'));
    expect(out.results.map((r) => r.result)).toEqual(['pass', 'fail']);
    expect(out.results[0]!.evidence).toEqual(['s.png']);

    const i = a.starts[0]!;
    expect(i.role).toBe('qa');
    expect(i.cwd).toBe('/wt');
    expect(i.mcpConfigPath).toBe(join(dir, 'mcp.json'));
    expect(JSON.parse(readFileSync(join(dir, 'mcp.json'), 'utf8'))).toEqual({
      mcpServers: { browser: { command: 'fake-mcp', args: ['--x'], env: { A: '1' } } },
    });
    expect(i.allowedTools).toEqual(
      expect.arrayContaining([
        'mcp__browser__*',
        'Read(//wt/**)',
        'Glob',
        'Grep',
        `Write(/${join(dir, 'evidence')}/**)`,
        `Write(/${join(dir, 'verify.json')})`,
        `Edit(/${join(dir, 'evidence')}/**)`,
        `Edit(/${join(dir, 'verify.json')})`,
      ]),
    );
    expect(i.disallowedTools).toEqual(
      expect.arrayContaining([
        'Bash',
        'WebFetch',
        'WebSearch',
        'Edit(//wt/**)',
        'Edit(//wt/.claude/**)',
        'Read(~/.ssh/**)',
        'Grep(~/.aws/**)',
        'Glob(~/.config/gh/**)',
      ]),
    );
    // The run directory is three levels above the profile directory.
    expect(i.disallowedTools).toContain(
      `Edit(/${join(dirname(dirname(dirname(dir))), 'run.json')})`,
    );
    expect(i.permissionMode).toBe('dontAsk');
    expect(i.prompt).toContain('1. Login works');
    expect(i.prompt).toContain('2. Logout works');
    expect(i.prompt).toContain('Use the browser tools for anything visible.');
    expect(i.prompt).toContain('http://localhost:4000');
    expect(i.prompt).toContain('pnpm dev');
    expect(i.prompt).toContain('Changed login.');
    expect(i.prompt).toContain('/plans/v1.md');
    expect(i.prompt).toContain('"$schema"');
    expect(readFileSync(join(dir, 'prompt.md'), 'utf8')).toBe(i.prompt);
    expect(a.stop).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1' }), {
      force: true,
      runDir: dir,
      eventsPath: join(dir, 'events.jsonl'),
    });
  });

  it('does not deny Bash when a driver allows exact Bash rules', async () => {
    const shell: Driver = {
      ...fakeDriver,
      name: 'shell',
      mcpServer: () => null,
      allowedTools: () => ['Bash(curl localhost)'],
    };
    const a = adapter((i) => {
      writeReport(i, { summary: '', criteria: [] });
      return { kind: 'report' };
    });
    await runQaAgent(opts(a, { profile: profile(['shell']), drivers: { shell } }));
    expect(a.starts[0]!.disallowedTools).not.toContain('Bash');
    expect(a.starts[0]!.disallowedTools).toEqual(
      expect.arrayContaining(['Bash(cat:*)', 'Bash(ls:*)', 'Bash(env:*)', 'Bash(find:*)']),
    );
    // A command a driver lists is not denied by its first word.
    const p = qaPermissions(['Bash(curl localhost)'], '/wt', '/r/verify/round-1/x');
    expect(p.disallowedTools).not.toContain('Bash(curl:*)');
    expect(p.disallowedTools).toContain('Bash(cat:*)');
    expect(JSON.parse(readFileSync(join(dir, 'mcp.json'), 'utf8'))).toEqual({ mcpServers: {} });
  });

  it('rejects drivers that allow all of Bash', async () => {
    for (const rule of ['Bash', 'Bash(*)', 'Bash(* foo)', 'Bash(a; b)', 'Bash(a && b)']) {
      const d: Driver = { ...fakeDriver, allowedTools: () => [rule] };
      const a = adapter(() => ({ kind: 'report' }));
      await expect(runQaAgent(opts(a, { drivers: { browser: d } }))).rejects.toThrow(/Bash/);
      expect(a.starts).toHaveLength(0);
    }
  });

  it('empties stale evidence and stops the session before reading the report', async () => {
    mkdirSync(join(dir, 'evidence'), { recursive: true });
    writeFileSync(join(dir, 'evidence', 'old.png'), 'x');
    const order: string[] = [];
    const a = adapter((i) => {
      order.push('turn');
      writeReport(i, {
        summary: '',
        criteria: [{ criterion: 'Login works', result: 'pass', evidence: ['old.png'] }],
      });
      return { kind: 'report' };
    });
    a.stop.mockImplementation(async () => {
      order.push('stop');
    });
    const out = await runQaAgent(opts(a));
    expect(order).toEqual(['turn', 'stop']);
    expect(out.results[0]!.evidence).toEqual([]);
  });

  it('throws driver_missing before starting anything', async () => {
    const a = adapter(() => ({ kind: 'report' }));
    await expect(runQaAgent(opts(a, { drivers: {} }))).rejects.toMatchObject({
      name: 'QaError',
      code: 'driver_missing',
    });
    expect(a.starts).toHaveLength(0);
  });

  it('throws timeout, and stops the session', async () => {
    const a = adapter(() => ({ kind: 'timeout' }));
    await expect(runQaAgent(opts(a))).rejects.toMatchObject({ code: 'timeout' });
    expect(a.stop).toHaveBeenCalledTimes(1);
  });

  it('throws agent_failed without a report, and stops the session', async () => {
    const a = adapter(() => ({ kind: 'no_report', detail: 'denied' }));
    const err = await runQaAgent(opts(a)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QaError);
    expect(err).toMatchObject({ code: 'agent_failed' });
    expect((err as Error).message).toContain('denied');
    expect(a.stop).toHaveBeenCalledTimes(1);
  });

  it('uses a report that exists even when the turn errored', async () => {
    const a = adapter((i) => {
      writeReport(i, { summary: 's', criteria: [] });
      return { kind: 'timeout' };
    });
    const out = await runQaAgent(opts(a));
    expect(out.results.map((r) => r.result)).toEqual(['unverified', 'unverified']);
  });

  it('treats a report that is not JSON as all unverified', async () => {
    const a = adapter((i) => {
      writeReport(i, 'not json');
      return { kind: 'report' };
    });
    const out = await runQaAgent(opts(a));
    expect(out.results.every((r) => r.result === 'unverified')).toBe(true);
    expect(out.problems[0]).toContain('not valid JSON');
  });

  it('stops the session when start rejects', async () => {
    const a = adapter(() => {
      throw new Error('boom');
    });
    await expect(runQaAgent(opts(a))).rejects.toThrow('boom');
    expect(a.stop).toHaveBeenCalledTimes(1);
  });
});

describe('driver denies', () => {
  it('merges a driver deny into the denied tools', () => {
    const p = qaPermissions(['mcp__browser__browser_navigate'], '/wt', '/run/verify/round-1/web', [
      'mcp__browser__browser_run_code_unsafe',
    ]);
    expect(p.disallowedTools).toContain('mcp__browser__browser_run_code_unsafe');
    expect(p.allowedTools).not.toContain('mcp__browser__browser_run_code_unsafe');
  });
});
