/** A tiny MCP server for the mcp-client driver's tests: `echo { text }` and `fail`. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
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
server.registerResource('greeting', 'test://greeting', {}, () => ({
  contents: [{ uri: 'test://greeting', text: 'hello' }],
}));
await server.connect(new StdioServerTransport());
