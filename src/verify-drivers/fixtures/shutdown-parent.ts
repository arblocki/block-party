/** QA-like parent: keep the two-second group escalation armed while its driver shuts down. */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
const tsx = createRequire(import.meta.url).resolve('tsx');
const transport = new StdioClientTransport({
  command: process.execPath,
  stderr: 'pipe',
  args: ['--import', tsx, join(import.meta.dirname, '../mcp-client.ts')],
  env: {
    PATH: process.env.PATH ?? '',
    BP_TARGET_PROCESS_FILE: join(process.cwd(), 'mcp-target-process.json'),
    BP_TARGET_COMMAND: process.execPath,
    BP_TARGET_ARGS: JSON.stringify([
      '--import',
      tsx,
      join(import.meta.dirname, 'stubborn-server.ts'),
    ]),
    BP_TARGET_ENV: JSON.stringify({
      PID_FILE: process.env.PID_FILE,
      INITIALIZE_TARGET: process.env.INITIALIZE_TARGET,
    }),
    BP_TRANSCRIPT: join(process.cwd(), 'transcript.jsonl'),
  },
});
const client = new Client({ name: 'qa-parent', version: '1' });
await client.connect(transport);
await client
  .callTool({ name: 'list_tools', arguments: {} })
  .then(() => {
    process.stdout.write('CONNECTED\n');
    if (process.env.EXIT_QA_ON_CONNECT === '1') process.exit(0);
  })
  .catch(() => {});
