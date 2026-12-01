import { describe, expect, it } from 'vitest';
import type { VerifyProfile } from '../config.js';
import { defaultDrivers, type DriverContext } from '../drivers.js';
import type { EnvironmentHandle } from '../environment.js';
import { qaPermissions } from '../qa-agent.js';
import { QaError } from '../errors.js';
import { mcpClientDriver } from './mcp-client.js';
import { shellDriver } from './shell.js';

const ctx = (
  commands: Record<string, string>,
  vars: Record<string, string> = {},
): DriverContext => ({
  env: { url: null, vars } as unknown as EnvironmentHandle,
  profile: { name: 'cli', commands } as unknown as VerifyProfile,
  worktree: '/wt',
  evidenceDir: '/run/evidence',
});

describe('shell driver', () => {
  it('is registered and has no MCP server', () => {
    expect(defaultDrivers().shell?.name).toBe('shell');
    expect(shellDriver().mcpServer(ctx({ a: 'x' }))).toBeNull();
  });

  it('allows each expanded command exactly, with no wildcard form', () => {
    const rules = shellDriver().allowedTools(
      ctx({ migrate: 'pnpm db:migrate', serve: 'node cli.js --port {port}' }, { port: '4010' }),
    );
    expect(rules).toEqual(['Bash(pnpm db:migrate)', 'Bash(node cli.js --port 4010)']);
    expect(shellDriver().promptHint(ctx({ migrate: 'pnpm db:migrate' }))).toContain(
      '`pnpm db:migrate`',
    );
  });

  it('rejects ${VAR} and reports unknown placeholders', () => {
    expect(() => shellDriver().allowedTools(ctx({ a: 'echo ${HOME}' }))).toThrow(/`\$`/);
    expect(() => shellDriver().allowedTools(ctx({ a: 'x {nope}' }))).toThrow(/Unknown placeholder/);
  });

  it.each([
    'a; b',
    'a && b',
    'a || b',
    'a | b',
    'a > out.txt',
    'a < in.txt',
    'echo `id`',
    'echo $(id)',
    'a & b',
    'a\nb',
    'rm *',
    '',
  ])('rejects %j with a clear error', (cmd) => {
    const run = () => shellDriver().allowedTools(ctx({ bad: cmd }));
    expect(run).toThrow(QaError);
    expect(run).toThrow(/command "bad"/);
  });

  it('the QA settings allow those commands and no other Bash', () => {
    const rules = ['Bash(pnpm db:migrate)'];
    const p = qaPermissions(rules, '/wt', '/run/verify/round-1/cli');
    expect(p.allowedTools).toContain('Bash(pnpm db:migrate)');
    expect(p.allowedTools.filter((r) => r.startsWith('Bash'))).toEqual(rules);
    expect(p.disallowedTools).not.toContain('Bash');
    expect(p.disallowedTools).toContain('Edit(//wt/**)');
  });
});

describe('mcp-client driver', () => {
  const c = (vars: Record<string, string> = { port: '4010' }): DriverContext => ({
    env: { url: null, vars } as unknown as EnvironmentHandle,
    profile: {
      name: 'mcp',
      mcpServer: { command: 'node', args: ['server.js', '--port', '{port}'], env: { P: '{port}' } },
    } as unknown as VerifyProfile,
    worktree: '/wt',
    evidenceDir: '/run/evidence',
  });

  it('is registered', () => {
    expect(defaultDrivers()['mcp-client']?.name).toBe('mcp-client');
  });

  it('starts its process with the expanded target in the environment', () => {
    const spec = mcpClientDriver().mcpServer(c())!;
    expect(spec.command).toBe(process.execPath);
    expect(spec.args.join(' ')).toMatch(/verify-drivers[/\\]mcp-client\.(js|ts)/);
    expect(spec.env).toEqual({
      BP_TARGET_PROCESS_FILE: '/run/mcp-target-process.json',
      BP_TARGET_COMMAND: 'node',
      BP_TARGET_ARGS: '["server.js","--port","4010"]',
      BP_TARGET_ENV: '{"P":"4010"}',
      BP_TARGET_CWD: '/wt',
      BP_TRANSCRIPT: '/run/evidence/mcp-transcript.jsonl',
    });
  });

  it('reports an unknown placeholder as a driver error', () => {
    expect(() => mcpClientDriver().mcpServer(c({}))).toThrow(QaError);
  });

  it('allows the seven tools by exact name, no wildcard', () => {
    const rules = mcpClientDriver().allowedTools(c());
    expect(rules).toHaveLength(7);
    expect(rules).toContain('mcp__mcp_client__call_tool');
    expect(rules.some((r) => r.includes('*'))).toBe(false);
    expect(mcpClientDriver().promptHint(c())).toContain('mcp-transcript.jsonl#L');
  });
});
