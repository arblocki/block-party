import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { QaError } from '../qa-agent.js';
import type { Driver, DriverContext, McpServerSpec } from '../drivers.js';

const INSTALL_HINT = "The test browser isn't installed. Run: `npx playwright install chromium`";

/** Where the pinned Playwright MCP keeps its CLI, resolved so it works from `src/` and `dist/`. */
function mcpCliPath(): string {
  return join(
    dirname(createRequire(import.meta.url).resolve('@playwright/mcp/package.json')),
    'cli.js',
  );
}

/** The Chromium that the pinned @playwright/mcp (through its own playwright-core) would launch. */
function chromiumExecutablePath(): string {
  const fromMcp = createRequire(
    createRequire(import.meta.url).resolve('@playwright/mcp/package.json'),
  );
  const core = fromMcp('playwright-core') as { chromium: { executablePath(): string } };
  return core.chromium.executablePath();
}

/**
 * Checks that the browser is installed. Never installs anything.
 * `executablePath` is injectable for tests.
 */
export async function ensureBrowser(
  executablePath: () => string = chromiumExecutablePath,
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const path = executablePath();
    if (path && existsSync(path)) return { ok: true };
  } catch {
    // Treated like a missing browser: the message below says what to do.
  }
  return { ok: false, message: INSTALL_HINT };
}

/** The origins the browser may request: the app's, and the `127.0.0.1` / `localhost` twins of its port. */
export function allowedOrigins(url: string): string[] {
  const u = new URL(url);
  const origins = new Set([u.origin]);
  if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
    for (const host of ['127.0.0.1', 'localhost']) {
      origins.add(`${u.protocol}//${host}${u.port ? `:${u.port}` : ''}`);
    }
  }
  return [...origins];
}

export function browserDriver(opts: { ensureBrowser?: typeof ensureBrowser } = {}): Driver {
  const check = opts.ensureBrowser ?? ensureBrowser;
  return {
    name: 'browser',
    mcpServer(ctx: DriverContext): McpServerSpec {
      const url = ctx.env.url;
      if (!url) {
        throw new QaError(
          'driver_missing',
          `Profile "${ctx.profile.name}" uses the browser, so it needs \`environment.url\` (the address of the app to open).`,
        );
      }
      return {
        command: process.execPath,
        args: [
          mcpCliPath(),
          '--headless',
          '--isolated',
          '--block-service-workers',
          '--viewport-size',
          '1280x800',
          '--output-dir',
          ctx.evidenceDir,
          '--allowed-origins',
          allowedOrigins(url).join(';'),
        ],
      };
    },
    allowedTools: () => ['mcp__browser__*'],
    promptHint: (ctx) =>
      `You have a real browser (the mcp__browser__* tools), limited to the app under test${
        ctx.env.url ? ` at ${ctx.env.url.replace(/#.*$/, '')}` : ''
      }. Open the app's address, then act like a user: click, type, navigate. For each criterion take a screenshot as evidence and save it into ${ctx.evidenceDir} under a descriptive file name (give the screenshot tool the full path, for example "${ctx.evidenceDir}/home-new-run-button.png"; a bare name would be saved elsewhere). Check the browser console for errors before you decide.`,
    async preflight() {
      const r = await check();
      return r.ok ? null : r.message;
    },
  };
}
