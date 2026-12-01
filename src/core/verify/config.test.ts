import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadVerifyConfig, resolveVerifyConfig, selectProfiles } from './config.js';

const web = { name: 'web', when: ['src/web/**'], drivers: ['browser'] };

describe('resolveVerifyConfig', () => {
  it('applies defaults', () => {
    expect(resolveVerifyConfig(undefined)).toEqual({
      profiles: [],
      maxVerifyRounds: 2,
      model: 'sonnet',
      timeoutMs: 1_800_000,
    });
    const p = resolveVerifyConfig({
      profiles: [{ ...web, environment: { database: { engine: 'postgres' } } }],
    }).profiles[0]!;
    expect(p.environment.timeoutMs).toBe(120_000);
    expect(p.environment.database).toEqual({ engine: 'postgres', image: 'postgres:16-alpine' });
    expect(p.commands).toEqual({});
    expect(resolveVerifyConfig({ profiles: [web] }).profiles[0]!.environment.timeoutMs).toBe(
      120_000,
    );
  });

  it('rejects a database image that could be read as a docker option', () => {
    const bad = (image: string) =>
      resolveVerifyConfig({
        profiles: [{ ...web, environment: { database: { engine: 'postgres', image } } }],
      });
    expect(() => bad('--privileged')).toThrow();
    expect(() => bad('a b')).toThrow();
    expect(bad('ghcr.io/x/pg:16@sha256:abc').profiles).toHaveLength(1);
  });

  it('accepts ready probes and fills mcpServer defaults', () => {
    const c = resolveVerifyConfig({
      profiles: [
        {
          ...web,
          drivers: ['browser', 'mcp-client'],
          environment: { start: 'x', ready: { http: 'http://127.0.0.1:{port}/' } },
          mcpServer: { command: 'node' },
        },
      ],
    });
    expect(c.profiles[0]!.mcpServer).toEqual({ command: 'node', args: [], env: {} });
  });

  it.each([
    ['unknown driver', { profiles: [{ ...web, drivers: ['telepathy'] }] }, 'profiles.0.drivers.0'],
    [
      'mcp-client without mcpServer',
      { profiles: [{ ...web, drivers: ['mcp-client'] }] },
      'profiles.0.mcpServer',
    ],
    [
      'shell without commands',
      { profiles: [{ ...web, drivers: ['shell'] }] },
      'profiles.0.commands',
    ],
    [
      'a shell command that chains',
      { profiles: [{ ...web, drivers: ['shell'], commands: { db: 'pnpm a && pnpm b' } }] },
      'profiles.0.commands.db',
    ],
    [
      'sql without a database',
      { profiles: [{ ...web, drivers: ['sql'] }] },
      'profiles.0.environment.database',
    ],
    ['duplicate names', { profiles: [web, web] }, 'profiles.1.name'],
    ['bad name', { profiles: [{ ...web, name: 'Web App' }] }, 'profiles.0.name'],
    [
      'cwd with ..',
      { profiles: [{ ...web, environment: { cwd: '../x' } }] },
      'profiles.0.environment.cwd',
    ],
    [
      'absolute cwd',
      { profiles: [{ ...web, environment: { cwd: '/etc' } }] },
      'profiles.0.environment.cwd',
    ],
    [
      'two ready probes',
      { profiles: [{ ...web, environment: { ready: { log: 'a', tcp: true } } }] },
      'profiles.0.environment.ready',
    ],
    [
      'invalid ready.log regex',
      { profiles: [{ ...web, environment: { ready: { log: '(' } } }] },
      'profiles.0.environment.ready',
    ],
    ['empty when', { profiles: [{ ...web, when: [] }] }, 'profiles.0.when'],
  ])('rejects %s and names the field', (_n, input, path) => {
    expect(() => resolveVerifyConfig(input)).toThrow(path);
    expect(() => resolveVerifyConfig(input)).toThrow(/^Invalid verify: config:/);
  });
});

describe('selectProfiles', () => {
  const config = resolveVerifyConfig({
    profiles: [
      web,
      { name: 'api', when: ['src/api/**', '*.sql'], drivers: ['browser'] },
      { name: 'docs', when: ['docs/**'], drivers: ['browser'] },
    ],
  });
  const names = (files: string[]): string[] => selectProfiles(config, files).map((p) => p.name);

  it('returns none, one, several, in file order', () => {
    expect(names(['README.md'])).toEqual([]);
    expect(names([])).toEqual([]);
    expect(names(['src/web/a.ts'])).toEqual(['web']);
    expect(names(['docs/x.md', 'db/m.sql', 'src/web/a.ts'])).toEqual(['web', 'api', 'docs']);
  });
});

describe('loadVerifyConfig', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads the top-level verify section', () => {
    dir = mkdtempSync(join(tmpdir(), 'bp-verify-'));
    writeFileSync(
      join(dir, '.block-party.yaml'),
      `run:\n  publish: false\nverify:\n  maxVerifyRounds: 3\n  profiles:\n    - name: web\n      when: ['src/**']\n      drivers: [browser]\n`,
    );
    const c = loadVerifyConfig(dir);
    expect(c.maxVerifyRounds).toBe(3);
    expect(c.profiles[0]!.name).toBe('web');
  });

  it('returns defaults without a file and names the bad field otherwise', () => {
    dir = mkdtempSync(join(tmpdir(), 'bp-verify-'));
    expect(loadVerifyConfig(dir).profiles).toEqual([]);
    writeFileSync(join(dir, '.block-party.yaml'), 'verify:\n  maxVerifyRounds: -1\n');
    expect(() => loadVerifyConfig(dir)).toThrow('maxVerifyRounds');
  });
});
