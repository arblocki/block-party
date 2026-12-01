/** A detached target and descendant that ignore both stdin EOF and SIGTERM. */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
const child = spawn(
  process.execPath,
  ['-e', "process.on('SIGTERM',()=>{}); console.log('READY'); setInterval(()=>{},1000)"],
  { stdio: ['ignore', 'pipe', 'ignore'] },
);
await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
writeFileSync(process.env.PID_FILE!, JSON.stringify({ target: process.pid, child: child.pid }));
if (process.env.INITIALIZE_TARGET === '1') {
  const server = new McpServer({ name: 'stubborn', version: '1' });
  server.registerTool('noop', {}, () => ({ content: [{ type: 'text', text: 'ok' }] }));
  await server.connect(new StdioServerTransport());
} else {
  process.stdin.resume();
}
