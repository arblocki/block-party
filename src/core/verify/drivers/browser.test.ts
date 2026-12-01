import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { VerifyProfile } from '../config.js';
import { loadVerifyConfig, selectProfiles } from '../config.js';
import { defaultDrivers, type DriverContext } from '../drivers.js';
import type { EnvironmentHandle } from '../environment.js';
import { QaError } from '../qa-agent.js';
import { allowedOrigins, browserDriver, ensureBrowser } from './browser.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-browser-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ctx = (url: string | null): DriverContext => ({
  env: { url, vars: {} } as unknown as EnvironmentHandle,
  profile: { name: 'web' } as unknown as VerifyProfile,
  worktree: '/wt',
  evidenceDir: '/run/evidence',
});

const argAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe('browser driver', () => {
  it('is registered by default', () => {
    expect(defaultDrivers().browser?.name).toBe('browser');
  });

  it('starts the local Playwright MCP headless and isolated, with no npx', () => {
    const spec = browserDriver({ executablePath: () => '/chromium' }).mcpServer(
      ctx('http://127.0.0.1:4010/#token=abc'),
    )!;
    expect(spec.command).toBe(process.execPath);
    expect(spec.args.join(' ')).toMatch(/browser-launcher\.(js|ts)/);
    expect(spec.args[spec.args.indexOf('/run/evidence') + 1]).toMatch(
      /@playwright[/\\]mcp[/\\]cli\.js$/,
    );
    expect(argAfter(spec.args, '--executable-path')).toBe('/chromium');
    expect(JSON.stringify(spec)).not.toContain('npx');
    expect(spec.args).toEqual(expect.arrayContaining(['--headless', '--isolated']));
    expect(spec.args).toContain('--block-service-workers');
    expect(argAfter(spec.args, '--viewport-size')).toBe('1280x800');
    expect(argAfter(spec.args, '--output-dir')).toBe('/run/evidence');
  });

  it('allows the origin of the url and the loopback twins of its port, never the token', () => {
    const spec = browserDriver({ executablePath: () => '/chromium' }).mcpServer(
      ctx('http://127.0.0.1:4010/#token=abc'),
    )!;
    expect(argAfter(spec.args, '--allowed-origins')).toBe(
      'http://127.0.0.1:4010;http://localhost:4010',
    );
    expect(spec.args.join(' ')).not.toContain('abc');
    expect(allowedOrigins('https://app.test/x')).toEqual(['https://app.test']);
  });

  it('allows an explicit list of browser tools, never code execution or file access', () => {
    const d = browserDriver();
    const rules = d.allowedTools(ctx('http://127.0.0.1:1/'));
    expect(rules).toContain('mcp__browser__browser_navigate');
    expect(rules).toContain('mcp__browser__browser_take_screenshot');
    for (const r of rules) {
      expect(r).not.toContain('*');
      expect(r).not.toMatch(/run_code|file_upload|browser_drop/);
    }
    expect(d.disallowedTools!(ctx('http://127.0.0.1:1/'))).toEqual([
      'mcp__browser__browser_run_code_unsafe',
    ]);
  });

  it('tells the agent to save screenshots into the evidence dir, without the token', () => {
    const hint = browserDriver().promptHint(ctx('http://127.0.0.1:4010/#token=abc'));
    expect(hint).toContain('/run/evidence');
    expect(hint).toContain('.png');
    expect(hint).toContain('screenshot');
    expect(hint).toContain('console');
    expect(hint).not.toContain('abc');
  });

  it('explains the missing url', () => {
    try {
      browserDriver({ executablePath: () => '/chromium' }).mcpServer(ctx(null));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(QaError);
      expect((e as QaError).code).toBe('driver_missing');
      expect((e as Error).message).toContain('environment.url');
    }
  });

  it('preflight is null with a browser and the install message without', async () => {
    const present = browserDriver({ ensureBrowser: async () => ({ ok: true }) });
    expect(await present.preflight!()).toBeNull();
    const missing = browserDriver({ ensureBrowser: async () => ({ ok: false, message: 'nope' }) });
    expect(await missing.preflight!()).toBe('nope');
  });
});

describe('ensureBrowser', () => {
  it('is ok when the executable exists', async () => {
    const exe = join(dir, 'chrome');
    writeFileSync(exe, '');
    expect(await ensureBrowser(() => exe)).toEqual({ ok: true });
  });

  it('says how to install when it is missing, or the lookup fails', async () => {
    const expected = {
      ok: false,
      message: "The test browser isn't installed. Run: `npx playwright install chromium`",
    };
    expect(await ensureBrowser(() => join(dir, 'missing'))).toEqual(expected);
    expect(
      await ensureBrowser(() => {
        throw new Error('boom');
      }),
    ).toEqual(expected);
  });
});

describe("block-party's own verify profile", () => {
  it('parses and is picked for UI, server and core changes only', () => {
    const config = loadVerifyConfig(resolve(__dirname, '../../../..'));
    expect(config.profiles.map((p) => p.name)).toEqual(['web']);
    expect(config.profiles[0]!.drivers).toEqual(['browser']);
    expect(selectProfiles(config, ['src/web/App.tsx']).map((p) => p.name)).toEqual(['web']);
    expect(selectProfiles(config, ['src/core/run/pipeline.ts'])).toHaveLength(1);
    expect(selectProfiles(config, ['README.md'])).toEqual([]);
  });
});
