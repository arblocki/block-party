/**
 * A target that leaves a child behind: it starts `sleep`, announces its pid in a file, then
 * behaves like the echo server but exits as soon as its stdin closes (so only a group kill
 * can stop the child).
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const child = spawn('sleep', ['300'], { stdio: 'ignore' });
writeFileSync(process.env.CHILD_PID_FILE!, String(child.pid));
const server = new McpServer({ name: 'orphan', version: '1.0.0' });
server.registerTool('noop', { description: 'Does nothing' }, () => ({
  content: [{ type: 'text', text: 'ok' }],
}));
await server.connect(new StdioServerTransport());
process.stdin.on('close', () => process.exit(0));
