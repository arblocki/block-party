import { describe, expect, it } from 'vitest';
import type { VerifyProfile } from '../config.js';
import { defaultDrivers, type DriverContext } from '../drivers.js';
import type { EnvironmentHandle } from '../environment.js';
import { QaError } from '../errors.js';
import { sqlDriver } from './sql.js';

const ctx = (vars: Record<string, string>): DriverContext => ({
  env: { url: null, vars } as unknown as EnvironmentHandle,
  // Profile text that tries to supply its own URL must be ignored.
  profile: {
    name: 'db',
    commands: { x: 'postgres://evil@10.0.0.1/db' },
    environment: { env: { BP_DATABASE_URL: 'postgres://evil@10.0.0.1/db' } },
  } as unknown as VerifyProfile,
  worktree: '/wt',
  evidenceDir: '/run/evidence',
});

describe('sql driver', () => {
  it('is registered and lists its tools one by one', () => {
    expect(defaultDrivers().sql?.name).toBe('sql');
    expect(sqlDriver().allowedTools(ctx({}))).toEqual([
      'mcp__sql__query',
      'mcp__sql__describe_schema',
      'mcp__sql__list_tables',
    ]);
  });

  it('takes the URL from the environment variables only', () => {
    const spec = sqlDriver().mcpServer(
      ctx({ databaseUrl: 'postgres://postgres:pw@127.0.0.1:5/verify' }),
    )!;
    expect(spec.env).toEqual({
      BP_DATABASE_URL: 'postgres://postgres:pw@127.0.0.1:5/verify',
      BP_DATABASE_OWNED: '1',
      BP_TRANSCRIPT: '/run/evidence/sql-transcript.jsonl',
    });
    expect(spec.args.join(' ')).toMatch(/verify-drivers\/sql\.(js|ts)$/);
  });

  it('fails clearly without a database', () => {
    expect(() => sqlDriver().mcpServer(ctx({}))).toThrow(QaError);
    expect(() => sqlDriver().mcpServer(ctx({}))).toThrow(/environment\.database/);
  });
});
