import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const tsx = createRequire(import.meta.url).resolve('tsx');
const here = import.meta.dirname;
const echo = join(here, 'fixtures/echo-server.ts');

let dir: string;
let client: Client | null = null;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-mcpc-'));
});
afterEach(async () => {
  await client?.close().catch(() => {});
  client = null;
  rmSync(dir, { recursive: true, force: true });
});

async function start(target: { command: string; args: string[] }): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', tsx, join(here, 'mcp-client.ts')],
    env: {
      PATH: process.env.PATH ?? '',
      BP_TARGET_COMMAND: target.command,
      BP_TARGET_ARGS: JSON.stringify(target.args),
      BP_TARGET_ENV: JSON.stringify({ FROM_PROFILE: '1' }),
      BP_TARGET_CWD: dir,
      BP_TRANSCRIPT: join(dir, 'ev', 'mcp-transcript.jsonl'),
    },
  });
  client = new Client({ name: 't', version: '1' });
  await client.connect(transport);
  return client;
}

const text = (r: unknown) =>
  ((r as { content: Array<{ text: string }> }).content ?? []).map((c) => c.text).join('\n');
const transcript = () =>
  readFileSync(join(dir, 'ev', 'mcp-transcript.jsonl'), 'utf8')
    .trim()
    .split('\n');

describe('mcp-client driver process', () => {
  it('relays to the target and keeps a transcript', async () => {
    const c = await start({ command: process.execPath, args: ['--import', tsx, echo] });
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(['list_tools', 'call_tool', 'restart_target', 'read_resource']),
    );

    const listed = await c.callTool({ name: 'list_tools', arguments: {} });
    expect(text(listed)).toContain('"echo"');
    expect(text(listed)).toContain('"fail"');

    const echoed = await c.callTool({
      name: 'call_tool',
      arguments: { name: 'echo', arguments: { text: 'hi there' } },
    });
    expect(echoed.isError).toBeFalsy();
    expect(text(echoed)).toContain('hi there');
    expect(text(echoed)).toContain('mcp-transcript.jsonl#L2');

    const failed = await c.callTool({ name: 'call_tool', arguments: { name: 'fail' } });
    expect(failed.isError).toBe(true);
    expect(text(failed)).toContain('this tool always fails');

    const res = await c.callTool({ name: 'read_resource', arguments: { uri: 'test://greeting' } });
    expect(text(res)).toContain('hello');

    const restarted = await c.callTool({ name: 'restart_target', arguments: {} });
    expect(restarted.isError).toBeFalsy();
    expect(text(restarted)).toContain('restarted');

    const lines = transcript().map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => l.op)).toEqual([
      'list_tools',
      'call_tool',
      'call_tool',
      'read_resource',
      'restart_target',
    ]);
    expect(lines[1]).toMatchObject({ input: { name: 'echo', arguments: { text: 'hi there' } } });
    expect(typeof lines[1]!.at).toBe('string');
  });

  it('returns a tool error with the target stderr when it cannot start', async () => {
    const c = await start({
      command: process.execPath,
      args: ['-e', 'console.error("boom: bad config"); process.exit(3)'],
    });
    const r = await c.callTool({ name: 'list_tools', arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('Could not connect');
    expect(text(r)).toContain('boom: bad config');
    expect(transcript()[0]).toContain('"error"');
    // The driver itself is still alive.
    const again = await c.callTool({ name: 'list_tools', arguments: {} });
    expect(again.isError).toBe(true);
  });

  it('returns a tool error for a command that does not exist', async () => {
    const c = await start({ command: join(dir, 'no-such-command'), args: [] });
    const r = await c.callTool({ name: 'list_tools', arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('Could not connect');
  });

  it('gives the target the profile env, without credentials or block-party variables', async () => {
    const c = await start({
      command: process.execPath,
      args: [
        '-e',
        'console.error(JSON.stringify([process.env.FROM_PROFILE, process.env.BP_TRANSCRIPT ?? null, process.cwd()])); process.exit(1)',
      ],
    });
    const r = await c.callTool({ name: 'list_tools', arguments: {} });
    expect(text(r)).toContain('["1",null,');
  });
});
