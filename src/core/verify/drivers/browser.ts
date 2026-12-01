import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { QaError } from '../errors.js';
import type { Driver, DriverContext, McpServerSpec } from '../drivers.js';

const INSTALL_HINT = "The test browser isn't installed. Run: `npx playwright install chromium`";

/** Where the pinned Playwright MCP keeps its CLI, resolved so it works from `src/` and `dist/`. */
function mcpCliPath(): string {
  return join(
    dirname(createRequire(import.meta.url).resolve('@playwright/mcp/package.json')),
    'cli.js',
  );
}

/**
 * The launcher that wraps the MCP server (see src/verify-drivers/browser-launcher.ts), as the
 * command line to start it: compiled next to this file's `dist/` tree, or the source under tsx.
 */
function launcherCommand(): { command: string; args: string[] } {
  const here = dirname(fileURLToPath(import.meta.url));
  const dist = join(here, '../../../verify-drivers/browser-launcher.js');
  if (existsSync(dist)) return { command: process.execPath, args: [dist] };
  const tsx = createRequire(import.meta.url).resolve('tsx');
  return {
    command: process.execPath,
    args: ['--import', tsx, join(here, '../../../verify-drivers/browser-launcher.ts')],
  };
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

/**
 * What the QA agent may do in the browser. Not a wildcard: `browser_run_code_unsafe` runs code
 * outside the page (it can fetch any origin and reach the process), and file upload / drop read
 * local files. `browser_evaluate` is allowed: it only runs inside the page, under the origin
 * list and the page's own permissions.
 */
export const BROWSER_TOOLS = [
  'browser_navigate',
  'browser_navigate_back',
  'browser_click',
  'browser_drag',
  'browser_hover',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_press_key',
  'browser_handle_dialog',
  'browser_wait_for',
  'browser_snapshot',
  'browser_find',
  'browser_take_screenshot',
  'browser_console_messages',
  'browser_network_requests',
  'browser_network_request',
  'browser_evaluate',
  'browser_tabs',
  'browser_resize',
  'browser_close',
].map((t) => `mcp__browser__${t}`);

export function browserDriver(
  opts: { ensureBrowser?: typeof ensureBrowser; executablePath?: () => string } = {},
): Driver {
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
      const launcher = launcherCommand();
      return {
        command: launcher.command,
        args: [
          ...launcher.args,
          ctx.evidenceDir,
          mcpCliPath(),
          '--executable-path',
          (opts.executablePath ?? chromiumExecutablePath)(),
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
    allowedTools: () => [...BROWSER_TOOLS],
    disallowedTools: () => ['mcp__browser__browser_run_code_unsafe'],
    promptHint: (ctx) =>
      `You have a real browser (the mcp__browser__* tools), limited to the app under test${
        ctx.env.url ? ` at ${ctx.env.url.replace(/#.*$/, '')}` : ''
      }. Open the app's address, then act like a user: click, type, navigate. For each criterion take a screenshot as evidence and save it with a descriptive file name such as "home-new-run-button.png" (a bare name is saved into ${ctx.evidenceDir}; other places are refused). Check the browser console for errors before you decide.`,
    async preflight() {
      const r = await check();
      return r.ok ? null : r.message;
    },
  };
}
