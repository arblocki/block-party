/** A tiny MCP server for the mcp-client driver's tests: `echo { text }` and `fail`. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { spawn } from 'node:child_process';
import { z } from 'zod';

const server = new McpServer({ name: 'echo', version: '1.0.0' });
server.registerTool(
  'echo',
  { description: 'Returns its text', inputSchema: { text: z.string() } },
  ({ text }) => ({ content: [{ type: 'text', text }] }),
);
server.registerTool('fail', { description: 'Always fails' }, () => ({
  isError: true,
  content: [{ type: 'text', text: 'this tool always fails' }],
}));
server.registerTool('pid', { description: 'This process id' }, () => ({
  content: [{ type: 'text', text: String(process.pid) }],
}));
server.registerTool('info', { description: 'cwd and some env vars' }, () => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        cwd: process.cwd(),
        env: Object.fromEntries(
          [
            'FROM_PROFILE',
            'ANTHROPIC_API_KEY',
            'BLOCK_PARTY_TOKEN',
            'GITHUB_TOKEN',
            'BP_TRANSCRIPT',
          ].map((k) => [k, process.env[k] ?? null]),
        ),
      }),
    },
  ],
}));
server.registerTool('spawn_child', { description: 'Starts a sleeping child' }, () => {
  const child = spawn('sleep', ['300'], { stdio: 'ignore' });
  return { content: [{ type: 'text', text: String(child.pid) }] };
});
server.registerTool('crash', { description: 'Exits' }, () => {
  setTimeout(() => process.exit(7), 10);
  return { content: [{ type: 'text', text: 'bye' }] };
});
server.registerResource('greeting', 'test://greeting', {}, () => ({
  contents: [{ uri: 'test://greeting', text: 'hello' }],
}));
await server.connect(new StdioServerTransport());
