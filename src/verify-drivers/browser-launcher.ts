/**
 * Stdio wrapper around the Playwright MCP server, spawned by Claude Code for the QA agent:
 *
 *   node browser-launcher.js <evidenceDir> <playwright cli.js> [playwright args...]
 *
 * It runs the server with the evidence directory as its working directory and hides the
 * client's workspace roots from it, so a `filename` can only ever name a file in the evidence
 * directory; it also hides the run-arbitrary-code tool (see browser-proxy.ts).
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fromClient, fromServer } from './browser-proxy.js';

const [evidenceDir, cli, ...rest] = process.argv.slice(2);
if (!evidenceDir || !cli) {
  process.stderr.write('usage: browser-launcher <evidenceDir> <cli.js> [args...]\n');
  process.exit(2);
}
mkdirSync(evidenceDir, { recursive: true });

const child = spawn(process.execPath, [cli, ...rest], {
  cwd: evidenceDir,
  stdio: ['pipe', 'pipe', 'inherit'],
});
child.on('error', (e) => {
  process.stderr.write(`could not start the browser server: ${e.message}\n`);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 1));

createInterface({ input: child.stdout }).on('line', (line) => {
  process.stdout.write(`${fromServer(line)}\n`);
});
createInterface({ input: process.stdin })
  .on('line', (line) => {
    const { forward, reply } = fromClient(line);
    if (reply) process.stdout.write(`${reply}\n`);
    if (forward !== null) child.stdin.write(`${forward}\n`);
  })
  .on('close', () => child.stdin.end());
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => child.kill(sig));
