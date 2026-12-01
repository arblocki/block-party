/**
 * Live smoke of the browser driver against block-party's own verify profile. Spends no Claude
 * usage unless `--qa` is given (one short QA-agent run with the sonnet model).
 *
 *   pnpm tsx scripts/verify-smoke.ts [--qa] [--out <evidence dir>]
 */
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHeadlessClaude } from '../src/core/agents/claude-headless.js';
import { loadVerifyConfig } from '../src/core/verify/config.js';
import { browserDriver, ensureBrowser } from '../src/core/verify/drivers/browser.js';
import { withEnvironment } from '../src/core/verify/environment.js';
import { runQaAgent } from '../src/core/verify/qa-agent.js';

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const repo = resolve(import.meta.dirname, '..');
const outDir = resolve(arg('--out') ?? join(repo, '.superpowers/sdd/phase-5/task-5-smoke'));
mkdirSync(outDir, { recursive: true });

const browser = await ensureBrowser();
console.log('ensureBrowser:', browser);
if (!browser.ok) process.exit(1);

const profile = loadVerifyConfig(repo).profiles[0]!;
const driver = browserDriver();
const dir = mkdtempSync(join(tmpdir(), 'bp-smoke-'));

await withEnvironment({ runId: 'smoke', profile, worktree: repo, dir }, async (env) => {
  console.log('environment ready at', env.url?.replace(/token=.*/, 'token=…'));
  if (process.argv.includes('--qa')) {
    const runDir = join(dir, 'qa');
    mkdirSync(runDir, { recursive: true });
    const out = await runQaAgent({
      adapter: createHeadlessClaude(),
      runId: 'smoke',
      profile,
      env,
      drivers: { browser: driver },
      criteria: ['The home page shows a New run button'],
      diffSummary: 'Smoke test: no code change.',
      planPath: null,
      worktree: repo,
      dir: runDir,
      headSha: 'smoke',
      model: 'sonnet',
      timeoutMs: 5 * 60 * 1000,
    });
    console.log(JSON.stringify(out, null, 2));
    console.log('evidence:', readdirSync(join(runDir, 'evidence')));
    return;
  }
  const spec = driver.mcpServer({ env, profile, worktree: repo, evidenceDir: outDir })!;
  const client = new Client({ name: 'smoke', version: '0' });
  await client.connect(
    new StdioClientTransport({ command: spec.command, args: spec.args, stderr: 'inherit' }),
  );
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name);
    const text = (r: unknown) =>
      (typeof r === 'string' ? r : JSON.stringify((r as { content: unknown[] }).content)).slice(
        0,
        400,
      );
    console.log('run_code_unsafe listed:', tools.includes('browser_run_code_unsafe'));
    console.log(
      'run_code_unsafe call:',
      text(
        await client
          .callTool({ name: 'browser_run_code_unsafe', arguments: { code: '1' } })
          .catch((e: Error) => e.message),
      ),
    );
    console.log('tools:', tools.length, tools.slice(0, 6).join(', '), '…');
    console.log(
      'navigate:',
      text(await client.callTool({ name: 'browser_navigate', arguments: { url: env.url! } })),
    );
    console.log(
      'snapshot:',
      text(await client.callTool({ name: 'browser_snapshot', arguments: {} })),
    );
    console.log(
      'screenshot:',
      text(
        await client.callTool({
          name: 'browser_take_screenshot',
          arguments: { filename: 'home.png' },
        }),
      ),
    );
    console.log(
      'screenshot (no name):',
      text(await client.callTool({ name: 'browser_take_screenshot', arguments: {} })),
    );
    for (const filename of ['../../x.png', join(repo, 'smoke-escape.png')]) {
      console.log(
        `screenshot to ${filename}:`,
        text(await client.callTool({ name: 'browser_take_screenshot', arguments: { filename } })),
      );
    }
    console.log(
      'user agent:',
      text(
        await client.callTool({
          name: 'browser_evaluate',
          arguments: { function: '() => navigator.userAgent' },
        }),
      ),
    );
    console.log(
      'other origin:',
      text(
        await client.callTool({
          name: 'browser_navigate',
          arguments: { url: 'https://example.com/' },
        }),
      ),
    );
    console.log('files:', readdirSync(outDir));
  } finally {
    await client.close();
  }
});
console.log('done');
