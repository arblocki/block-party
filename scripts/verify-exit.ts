/**
 * Live Phase 5 exit checks. Requires a built UI, Docker, Chromium and authenticated Claude.
 * Uses only throwaway data. Runs real QA agents (subscription usage):
 *   pnpm build && pnpm tsx scripts/verify-exit.ts [--sql | --web] [--drivers-only] [--out <directory>]
 * --drivers-only performs deterministic live driver checks without a Claude QA result.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHeadlessClaude } from '../src/core/agents/claude-headless.js';
import { defaultSpawn } from '../src/core/llm/spawn-cli.js';
import { resolveVerifyConfig, type VerifyProfile } from '../src/core/verify/config.js';
import { createDockerPostgres, RUN_LABEL } from '../src/core/verify/docker-postgres.js';
import { type DriverContext, defaultDrivers } from '../src/core/verify/drivers.js';
import { verificationEnv, withEnvironment } from '../src/core/verify/environment.js';
import { runQaAgent, type QaOutcome } from '../src/core/verify/qa-agent.js';

const exec = promisify(execFile);
const repo = resolve(import.meta.dirname, '..');
const outIndex = process.argv.indexOf('--out');
const out = resolve(
  outIndex < 0 ? mkdtempSync(join(tmpdir(), 'bp-phase5-evidence-')) : process.argv[outIndex + 1]!,
);
const scratch = mkdtempSync(join(tmpdir(), 'bp-phase5-exit-'));
const drivers = defaultDrivers();
const driversOnly = process.argv.includes('--drivers-only');
mkdirSync(out, { recursive: true });

function profile(raw: unknown): VerifyProfile {
  return resolveVerifyConfig({ profiles: [raw] }).profiles[0]!;
}

/** Evidence archives need observations, never expired throwaway credentials. */
function redactArchive(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) redactArchive(path);
    else if (/\.(?:json|jsonl|md|log|txt)$/.test(entry.name)) {
      const text = readFileSync(path, 'utf8');
      writeFileSync(
        path,
        text
          .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/g, '[redacted ephemeral database URL]')
          .replace(/([#?&]token=)[A-Za-z0-9_-]+/g, '$1[redacted]'),
      );
    }
  }
}

function checkReport(result: QaOutcome, criteria: string[], dir: string): void {
  assert.deepEqual(result.problems, [], 'QA report must validate without dropped evidence');
  assert.equal(result.results.length, criteria.length);
  for (const row of result.results) {
    assert.equal(row.result, 'pass', JSON.stringify(row));
    assert.ok(row.evidence.length > 0, `No evidence for ${row.criterion}`);
    for (const evidence of row.evidence) {
      assert.ok(statSync(join(dir, 'evidence', evidence.split('#')[0]!)).size > 0);
    }
  }
}

async function qa(
  p: VerifyProfile,
  worktree: string,
  criteria: string[],
  diffSummary: string,
  database = false,
) {
  const dir = join(scratch, p.name);
  const runId = `exit-${p.name}-${Date.now()}`;
  let result: QaOutcome | undefined;
  let appUrl: string | null = null;
  try {
    await withEnvironment(
      {
        runId,
        profile: p,
        worktree,
        dir,
        ...(database ? { database: createDockerPostgres() } : {}),
      },
      async (env) => {
        appUrl = env.url;
        if (database) {
          // Exercise the actual stdio driver before Claude, with its own independent evidence.
          const evidenceDir = join(dir, 'driver-sanity');
          mkdirSync(evidenceDir, { recursive: true });
          const spec = drivers.sql!.mcpServer({ env, profile: p, worktree, evidenceDir })!;
          const client = new Client({ name: 'phase5-exit', version: '1' });
          await client.connect(new StdioClientTransport({ ...spec, stderr: 'inherit' }));
          try {
            const cap = await client.callTool({
              name: 'query',
              arguments: { sql: 'SELECT generate_series(1, 250) AS n' },
            });
            assert.ok(!cap.isError);
            const rejected = await client.callTool({
              name: 'query',
              arguments: { sql: 'SELECT 1; SELECT 2' },
            });
            assert.equal(rejected.isError, true);
            const lines = readFileSync(join(evidenceDir, 'sql-transcript.jsonl'), 'utf8')
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line));
            assert.equal(lines[0].result.rows.length, 200);
            assert.equal(lines[0].result.truncated, true);
            assert.match(lines[1].error, /one|single|multiple|statement/i);
          } finally {
            await client.close();
          }
        }
        if (driversOnly) {
          const evidenceDir = join(dir, 'evidence');
          mkdirSync(evidenceDir, { recursive: true });
          await directChecks({ env, profile: p, worktree, evidenceDir }, database);
          writeFileSync(
            join(dir, 'driver-results.json'),
            JSON.stringify(
              { mode: 'drivers-only', passed: true, criteria, agentQa: 'not run' },
              null,
              2,
            ),
          );
          console.log(`${p.name}: deterministic live driver checks passed (Claude QA not run)`);
          return;
        }
        console.log(`${p.name}: environment ready; starting real Claude QA`);
        result = await runQaAgent({
          adapter: createHeadlessClaude(),
          runId,
          profile: p,
          env,
          drivers,
          criteria,
          diffSummary,
          planPath: null,
          worktree,
          dir,
          headSha: 'phase-5-exit',
          model: 'sonnet',
          timeoutMs: 8 * 60_000,
        });
        checkReport(result, criteria, dir);
        if (database) {
          const transcript = readFileSync(join(dir, 'evidence/sql-transcript.jsonl'), 'utf8');
          assert.match(transcript, /describe_schema/);
          assert.match(transcript, /display_name/);
          assert.match(transcript, /error/);
        } else {
          assert.ok(readdirSync(join(dir, 'evidence')).some((f) => f.endsWith('.png')));
        }
        console.log(
          `${p.name}: ${result.results.length}/${criteria.length} criteria passed with evidence`,
        );
      },
    );
  } finally {
    assert.equal(existsSync(join(dir, 'env.pid')), false, 'Environment PID file must be removed');
    cpSync(dir, join(out, p.name), { recursive: true });
    redactArchive(join(out, p.name));
    if (database) {
      const { stdout } = await exec('docker', [
        'ps',
        '-aq',
        '--filter',
        `label=${RUN_LABEL}=${runId}`,
      ]);
      writeFileSync(
        join(out, p.name, 'cleanup.json'),
        JSON.stringify(
          { runId, remainingContainers: stdout.trim().split('\n').filter(Boolean) },
          null,
          2,
        ),
      );
      assert.equal(stdout.trim(), '', 'The throwaway database container must be removed');
    } else if (appUrl) {
      const reachable = await fetch(appUrl, { signal: AbortSignal.timeout(1000) }).then(
        () => true,
        () => false,
      );
      assert.equal(reachable, false, 'The isolated web server must stop');
      writeFileSync(
        join(out, p.name, 'cleanup.json'),
        JSON.stringify({ serverReachable: reachable, pidFileExists: false }, null, 2),
      );
    }
  }
  if (!driversOnly) assert.ok(result);
  return result;
}

async function directChecks(ctx: DriverContext, database: boolean): Promise<void> {
  const spec = drivers[database ? 'sql' : 'browser']!.mcpServer(ctx)!;
  const client = new Client({ name: 'phase5-live-direct', version: '1' });
  await client.connect(new StdioClientTransport({ ...spec, stderr: 'inherit' }));
  writeFileSync(
    join(ctx.evidenceDir, 'tools.json'),
    JSON.stringify(await client.listTools(), null, 2),
  );
  const calls: Array<{ name: string; reply: unknown }> = [];
  const call = async (name: string, args: Record<string, unknown> = {}, error = false) => {
    const reply = await client.callTool({ name, arguments: args });
    calls.push({ name, reply });
    assert.equal(Boolean(reply.isError), error, JSON.stringify(reply));
    return (reply.content as Array<{ type: string; text?: string }>)
      .map((item) => item.text ?? '')
      .join('\n');
  };
  try {
    if (database) {
      const query = (sql: string, error = false) => call('query', { sql }, error);
      const baseline = await call('describe_schema');
      assert.ok(!baseline.includes('display_name'));
      const outputs: string[] = [];
      const migrate = async (action: string) => {
        const result = await exec(process.execPath, [join(ctx.worktree, 'migrate.cjs'), action], {
          cwd: ctx.worktree,
          env: { ...process.env, ...verificationEnv(ctx.profile, ctx.env.vars) },
        });
        outputs.push(`${action}: ${result.stdout.trim()}`);
      };
      // Probe both production env boundaries without spending Claude quota: replace only
      // the Claude executable with the actual migration process. No QA report is fabricated.
      const probeDir = join(dirname(ctx.evidenceDir), 'adapter-env-probe');
      const inherited = process.env.DATABASE_URL;
      process.env.DATABASE_URL = 'postgres://never-connect.invalid/inherited-sentinel';
      try {
        await assert.rejects(
          runQaAgent({
            adapter: createHeadlessClaude({
              spawnFn: (command, _args, opts) => {
                assert.equal(command, 'claude');
                assert.equal(opts.env?.DATABASE_URL, ctx.env.vars.databaseUrl);
                return defaultSpawn(
                  process.execPath,
                  [join(ctx.worktree, 'migrate.cjs'), 'up'],
                  opts,
                );
              },
            }),
            runId: 'adapter-env-probe',
            profile: ctx.profile,
            env: ctx.env,
            drivers,
            criteria: ['Environment wiring probe only'],
            diffSummary: 'No Claude QA is run by this probe.',
            planPath: null,
            worktree: ctx.worktree,
            dir: probeDir,
            headSha: 'probe',
            model: 'sonnet',
            timeoutMs: 30_000,
          }),
          /without a report/,
        );
      } finally {
        if (inherited === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = inherited;
      }
      assert.match(readFileSync(join(probeDir, 'agent/stream-1.jsonl'), 'utf8'), /up applied/);
      outputs.push(
        'up: up applied (bare command launched through production QA/headless env boundaries; Claude executable replaced by migration process for this wiring probe)',
      );
      writeFileSync(
        join(ctx.evidenceDir, 'adapter-env-probe.json'),
        JSON.stringify(
          {
            ownDatabaseUrlPassed: true,
            hostileInheritedDatabaseUrlOverridden: true,
            realMigrationExecuted: true,
            claudeQaRun: false,
            missingQaReportRejected: true,
          },
          null,
          2,
        ),
      );
      const schema = await call('describe_schema');
      assert.match(schema, /display_name/);
      assert.match(schema, /Guest/);
      assert.match(schema, /CHECK/);
      assert.match(
        await query('SELECT email, display_name FROM customers WHERE id = 1'),
        /before@example.test/,
      );
      assert.match(await query('SELECT email, display_name FROM customers WHERE id = 1'), /Guest/);
      await query("INSERT INTO customers (id, email) VALUES (2, 'default@example.test')");
      assert.match(await query('SELECT display_name FROM customers WHERE id = 2'), /Guest/);
      await query("INSERT INTO customers VALUES (3, 'custom@example.test', 'Ada')");
      assert.match(await query('SELECT display_name FROM customers WHERE id = 3'), /Ada/);
      assert.match(
        await query("INSERT INTO customers VALUES (4, 'empty@example.test', '')", true),
        /check constraint/,
      );
      assert.match(
        await query("INSERT INTO customers VALUES (4, 'null@example.test', NULL)", true),
        /not-null|null value/,
      );
      await migrate('down');
      assert.ok(!(await call('describe_schema')).includes('display_name'));
      assert.match(await query('SELECT email FROM customers WHERE id = 1'), /before@example.test/);
      await migrate('up');
      assert.match(await call('describe_schema'), /display_name/);
      assert.match(await query('SELECT display_name FROM customers WHERE id = 1'), /Guest/);
      await query("INSERT INTO customers VALUES (4, 'still-empty@example.test', '')", true);
      writeFileSync(join(ctx.evidenceDir, 'migration-commands.txt'), outputs.join('\n') + '\n');
    } else {
      await call('browser_navigate', { url: ctx.env.url! });
      await call('browser_wait_for', { text: 'Add a Save button to the settings page' });
      let snapshot = await call('browser_snapshot');
      writeFileSync(join(ctx.evidenceDir, 'home-snapshot.json'), snapshot);
      const ref =
        /(?:button|link) "[^"\n]*Add a Save button to the settings page[^\n]*?\[ref=([a-z0-9]+)\]/.exec(
          snapshot,
        )?.[1] ??
        /Add a Save button to the settings page[^\n]*?\[ref=([a-z0-9]+)\]/.exec(snapshot)?.[1];
      assert.ok(ref, 'Seeded run must have a clickable UI control; see home-snapshot.json');
      await call('browser_click', { element: 'seeded run', target: ref });
      await call('browser_wait_for', { text: 'Testing results' });
      const inspect = () =>
        call('browser_evaluate', {
          function: `() => { const panel = document.querySelector('section[aria-labelledby="tested"]'); return { text: panel?.textContent, selected: panel?.querySelector('select')?.value, badges: [...(panel?.querySelectorAll('[data-result]') || [])].map(e => e.getAttribute('data-result')), images: [...(panel?.querySelectorAll('img') || [])].map(e => ({ complete: e.complete, width: e.naturalWidth })) }; }`,
        });
      const latest = await inspect();
      const panelData = (text: string) =>
        JSON.parse(/^### Result\n([\s\S]*?)(?:\n###|$)/.exec(text)![1]!) as {
          selected: string;
          badges: string[];
          text: string;
        };
      assert.equal(panelData(latest).selected, '2');
      assert.deepEqual(panelData(latest).badges, ['pass', 'pass', 'unverified']);
      assert.match(panelData(latest).text, /no mail server/);
      await call('browser_take_screenshot', {
        filename: 'latest-testing-results.png',
        element: 'Testing results panel',
        target: 'section[aria-labelledby="tested"]',
      });
      snapshot = await call('browser_snapshot');
      const select = /combobox[^\n]*?\[ref=([a-z0-9]+)\]/.exec(snapshot)?.[1];
      assert.ok(select);
      await call('browser_select_option', {
        element: 'Testing results round',
        target: select,
        values: ['1'],
      });
      const previous = await inspect();
      assert.equal(panelData(previous).selected, '1');
      assert.deepEqual(panelData(previous).badges, ['pass', 'fail', 'unverified']);
      assert.match(panelData(previous).text, /earlier version/);
      assert.match(panelData(previous).text, /Clicking Save did nothing/);
      await call('browser_take_screenshot', {
        filename: 'earlier-testing-results.png',
        element: 'Earlier Testing results panel',
        target: 'section[aria-labelledby="tested"]',
      });
      snapshot = await call('browser_snapshot');
      const logRef = /button "console.log"[^\n]*?\[ref=([a-z0-9]+)\]/.exec(snapshot)?.[1];
      assert.ok(logRef, 'console.log evidence button must appear');
      await call('browser_click', { element: 'console.log evidence', target: logRef });
      await call('browser_tabs', { action: 'select', index: 1 });
      await call('browser_wait_for', { text: 'Uncaught TypeError: save is not a function' });
      await call('browser_take_screenshot', { filename: 'console-evidence.png' });
      await call('browser_tabs', { action: 'select', index: 0 });
      snapshot = await call('browser_snapshot');
      const imageRef = /img "Screenshot: save-button.png"[^\n]*?\[ref=([a-z0-9]+)\]/.exec(
        snapshot,
      )?.[1];
      assert.ok(imageRef);
      await call('browser_click', { element: 'save-button.png evidence', target: imageRef });
      await call('browser_tabs', { action: 'select', index: 2 });
      const image = await call('browser_evaluate', {
        function:
          '() => [...document.images].map(e => ({ complete: e.complete, width: e.naturalWidth, height: e.naturalHeight }))',
      });
      assert.match(image, /320/);
      assert.match(image, /180/);
      await call('browser_take_screenshot', { filename: 'image-evidence.png' });
      await call('browser_tabs', { action: 'select', index: 0 });
      const errors = await call('browser_console_messages', { level: 'error' });
      assert.match(errors, /Errors: 0/);
    }
  } finally {
    writeFileSync(join(ctx.evidenceDir, 'driver-calls.json'), JSON.stringify(calls, null, 2));
    await client.close();
  }
}

if (!process.argv.includes('--web')) {
  const fixture = join(scratch, 'migration-fixture');
  mkdirSync(fixture);
  writeFileSync(
    join(fixture, 'baseline.sql'),
    "CREATE TABLE customers (id integer PRIMARY KEY, email text NOT NULL UNIQUE); INSERT INTO customers VALUES (1, 'before@example.test');\n",
  );
  writeFileSync(
    join(fixture, 'up.sql'),
    "ALTER TABLE customers ADD COLUMN display_name text NOT NULL DEFAULT 'Guest' CHECK (length(display_name) > 0);\n",
  );
  writeFileSync(join(fixture, 'down.sql'), 'ALTER TABLE customers DROP COLUMN display_name;\n');
  const pg = createRequire(import.meta.url).resolve('pg');
  writeFileSync(
    join(fixture, 'migrate.cjs'),
    `const { Client } = require(${JSON.stringify(pg)});\nconst { readFileSync } = require('node:fs');\nconst { join } = require('node:path');\n(async () => {\nconst action = process.argv[2];\nif (!['baseline', 'up', 'down'].includes(action)) throw new Error('Unknown action');\nconst client = new Client({ connectionString: process.argv[3] || process.env.DATABASE_URL });\nawait client.connect();\nawait client.query(readFileSync(join(__dirname, action + '.sql'), 'utf8'));\nawait client.end();\nconsole.log(action + ' applied');\nif (action === 'baseline') { console.log('fixture ready'); setInterval(() => {}, 1000); }\n})().catch((e) => { console.error(e); process.exit(1); });\n`,
  );
  cpSync(fixture, join(out, 'migration-fixture'), { recursive: true });
  await qa(
    profile({
      name: 'sql-migration',
      when: ['*.sql'],
      environment: {
        start: `node ${join(fixture, 'migrate.cjs')} baseline`,
        ready: { log: 'fixture ready' },
        database: { engine: 'postgres' },
      },
      drivers: ['sql', 'shell'],
      commands: {
        up: `node ${join(fixture, 'migrate.cjs')} up`,
        down: `node ${join(fixture, 'migrate.cjs')} down`,
      },
    }),
    fixture,
    [
      'The baseline customers table has id and email but no display_name; applying up adds display_name as text NOT NULL with default Guest and a nonempty CHECK constraint.',
      'After up, the existing before@example.test customer survives with display_name Guest; a new customer omitting display_name gets Guest, a custom display_name round-trips, and empty or NULL display_name inserts are rejected.',
      'After down, display_name is absent and the original customer email survives; applying up again restores display_name and its default and constraints. Save the exact up/down/up command outputs as evidence.',
    ],
    'A real reversible SQL migration adds a nonempty display_name column to customers. baseline.sql is the prior schema and seed; up.sql and down.sql are the proposed migration. The environment applied baseline automatically. You must run the listed up, down, up commands and observe the database through the real SQL driver.',
    true,
  );
}

if (!process.argv.includes('--sql')) {
  const preflight = await drivers.browser!.preflight!();
  assert.equal(preflight, null);
  await qa(
    profile({
      name: 'web-results',
      when: ['src/web/**'],
      environment: {
        start: `node --import tsx scripts/verify-demo.ts --port {port}`,
        env: { BLOCK_PARTY_HOME: '{tmpDir}', BLOCK_PARTY_TOKEN: '{secret}' },
        url: 'http://127.0.0.1:{port}/#token={secret}',
        ready: { http: 'http://127.0.0.1:{port}/' },
      },
      drivers: ['browser'],
    }),
    repo,
    [
      'Opening the seeded run Add a Save button to the settings page shows Testing results with Round 2 selected as latest, two Works results, zero failures, and one Couldn’t check result with the no-mail-server explanation. Save a screenshot of the panel.',
      'Selecting Round 1 shows one Works result, one Doesn’t work result for keeping changes after reload, one Couldn’t check result, and a notice that these results are from an earlier version. Save a screenshot of this earlier-round panel.',
      'The earlier-round console.log evidence opens and shows Uncaught TypeError: save is not a function, and save-button.png evidence displays as an image. Observe the evidence through the UI, save screenshots, and check the browser console for unexpected app errors.',
    ],
    'Phase 5 adds the real Testing results panel, round selection, version warning, status badges and authenticated evidence viewer. The isolated fixture seeds a run with actual persisted result rows for two commits. Its screenshots are test data; your screenshots must show the real new UI. Do not start or edit any runs.',
  );
}
writeFileSync(
  join(out, 'complete.json'),
  JSON.stringify(
    {
      finishedAt: new Date().toISOString(),
      mode: driversOnly ? 'drivers-only (no Claude QA)' : 'real Claude QA',
      scratch,
      modes: process.argv.includes('--sql')
        ? ['sql']
        : process.argv.includes('--web')
          ? ['web']
          : ['sql', 'web'],
    },
    null,
    2,
  ),
);
console.log(`Phase 5 live exit evidence: ${out}`);
