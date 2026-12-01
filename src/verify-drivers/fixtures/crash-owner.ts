/** Stand-in server whose headless QA session outlives its abrupt SIGKILL. */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createHeadlessClaude } from '../../core/agents/claude-headless.js';

const dir = process.env.PROFILE_DIR!;
const tsx = createRequire(import.meta.url).resolve('tsx');
const qa = createHeadlessClaude({
  claudeBin: process.execPath,
  spawnFn: (command, args, opts) => {
    const child = spawn(
      command,
      ['--import', tsx, join(import.meta.dirname, 'shutdown-parent.ts'), ...args],
      {
        ...opts,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    writeFileSync(join(dir, 'qa-fixture.pid'), String(child.pid));
    return child;
  },
});
await qa.start({
  runId: 'crash',
  role: 'qa',
  cwd: dir,
  runDir: dir,
  prompt: 'test',
  model: 'sonnet',
  agentsPath: join(dir, 'agents.json'),
  settingsPath: join(dir, 'settings.json'),
  eventsPath: join(dir, 'events.jsonl'),
  reportPath: join(dir, 'verify.json'),
  permissionMode: 'dontAsk',
  allowedTools: [],
  disallowedTools: [],
  timeoutMs: 60000,
  env: { PID_FILE: process.env.PID_FILE, INITIALIZE_TARGET: '1' },
});
