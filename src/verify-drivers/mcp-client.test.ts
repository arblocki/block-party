import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnCli } from '../core/llm/spawn-cli.js';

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

async function start(
  target: { command: string; args: string[] },
  extraEnv: Record<string, string> = {},
  targetEnv: Record<string, string> = {},
): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', tsx, join(here, 'mcp-client.ts')],
    env: {
      PATH: process.env.PATH ?? '',
      ...extraEnv,
      BP_TARGET_COMMAND: target.command,
      BP_TARGET_ARGS: JSON.stringify(target.args),
      BP_TARGET_ENV: JSON.stringify({ FROM_PROFILE: '1', ...targetEnv }),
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
  it.each([false, true])(
    'kills a SIGTERM-deaf detached target and grandchild before the QA parent escalates (initialized: %s)',
    async (initialized) => {
      const pidFile = join(dir, 'stubborn-pids.json');
      const ctl = new AbortController();
      let stdout = '';
      let pids: { target: number; child: number } | undefined;
      const run = spawnCli({
        command: process.execPath,
        args: ['--import', tsx, join(here, 'fixtures/shutdown-parent.ts')],
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          PID_FILE: pidFile,
          INITIALIZE_TARGET: initialized ? '1' : '0',
        },
        signal: ctl.signal,
        timeoutMs: 10000,
        // This is the real QA launcher's default two-second TERM-to-KILL interval.
        onStdout: (s) => {
          stdout += s;
        },
      }).catch((e: unknown) => e);
      try {
        await vi.waitFor(
          () => {
            pids = JSON.parse(readFileSync(pidFile, 'utf8')) as typeof pids;
            expect(pids?.target).toBeGreaterThan(1);
            if (initialized) expect(stdout).toContain('CONNECTED');
          },
          { timeout: 5000 },
        );
        ctl.abort();
        expect(await run).toMatchObject({ kind: 'aborted' });
        expect(alive(pids!.target)).toBe(false);
        expect(alive(pids!.child)).toBe(false);
      } finally {
        ctl.abort();
        await run;
        // A failing regression must not leave the process group it exposed running.
        if (pids) {
          try {
            process.kill(-pids.target, 'SIGKILL');
          } catch {
            /* already gone */
          }
          try {
            process.kill(pids.child, 'SIGKILL');
          } catch {
            /* already gone */
          }
        }
      }
    },
    15000,
  );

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

  it('gives the target the profile env and cwd, without credentials or block-party variables', async () => {
    const c = await start(
      { command: process.execPath, args: ['--import', tsx, echo] },
      { ANTHROPIC_API_KEY: 'k', BLOCK_PARTY_TOKEN: 't', GITHUB_TOKEN: 'g' },
    );
    const r = await c.callTool({ name: 'call_tool', arguments: { name: 'info' } });
    const info = JSON.parse(text(r).split('\n')[0]!) as {
      cwd: string;
      env: Record<string, string | null>;
    };
    expect(info.env).toEqual({
      FROM_PROFILE: '1',
      ANTHROPIC_API_KEY: null,
      BLOCK_PARTY_TOKEN: null,
      GITHUB_TOKEN: null,
      BP_TRANSCRIPT: null,
    });
    expect(realpathSync(info.cwd)).toBe(realpathSync(dir));
  });

  it('starts one target for parallel first calls', async () => {
    const c = await start({ command: process.execPath, args: ['--import', tsx, echo] });
    const rs = await Promise.all(
      [1, 2, 3, 4].map(() => c.callTool({ name: 'call_tool', arguments: { name: 'pid' } })),
    );
    const pids = new Set(rs.map((r) => text(r).split('\n')[0]));
    expect(pids.size).toBe(1);
  });

  it('logs target_exited when the target dies, and reconnects on the next call', async () => {
    const c = await start({ command: process.execPath, args: ['--import', tsx, echo] });
    const before = text(await c.callTool({ name: 'call_tool', arguments: { name: 'pid' } })).split(
      '\n',
    )[0];
    await c.callTool({ name: 'call_tool', arguments: { name: 'crash' } });
    await vi.waitFor(() => expect(transcript().join('\n')).toContain('target_exited'));
    const after = text(await c.callTool({ name: 'call_tool', arguments: { name: 'pid' } })).split(
      '\n',
    )[0];
    expect(after).not.toBe(before);
  });

  it('stops the whole process group of the target on restart', async () => {
    const c = await start({ command: process.execPath, args: ['--import', tsx, echo] });
    const child = Number(
      text(await c.callTool({ name: 'call_tool', arguments: { name: 'spawn_child' } })).split(
        '\n',
      )[0],
    );
    expect(alive(child)).toBe(true);
    await c.callTool({ name: 'restart_target', arguments: {} });
    await vi.waitFor(() => expect(alive(child)).toBe(false));
  });

  describe('a target that leaves a child behind', () => {
    const orphan = join(here, 'fixtures/orphan-server.ts');
    const startOrphan = async () => {
      const c = await start(
        { command: process.execPath, args: ['--import', tsx, orphan] },
        {},
        { CHILD_PID_FILE: join(dir, 'child.pid') },
      );
      await c.callTool({ name: 'call_tool', arguments: { name: 'noop' } });
      const pid = Number(readFileSync(join(dir, 'child.pid'), 'utf8'));
      expect(alive(pid)).toBe(true);
      return { c, pid };
    };

    it('kills the child on restart_target', async () => {
      const { c, pid } = await startOrphan();
      await c.callTool({ name: 'restart_target', arguments: {} });
      await vi.waitFor(() => expect(alive(pid)).toBe(false));
    });

    it('kills the child when the driver shuts down', async () => {
      const { c, pid } = await startOrphan();
      await c.close();
      client = null;
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 8000 });
    });
  });

  it('appends to an existing transcript and numbers lines after it', async () => {
    mkdirSync(join(dir, 'ev'), { recursive: true });
    writeFileSync(join(dir, 'ev', 'mcp-transcript.jsonl'), '{"old":1}\n{"old":2}\n');
    const c = await start({ command: process.execPath, args: ['--import', tsx, echo] });
    const r = await c.callTool({ name: 'list_tools', arguments: {} });
    expect(text(r)).toContain('mcp-transcript.jsonl#L3');
    expect(transcript()).toHaveLength(3);
  });

  it('uses the same line marker on errors', async () => {
    const c = await start({ command: join(dir, 'no-such-command'), args: [] });
    const r = await c.callTool({ name: 'list_tools', arguments: {} });
    expect(text(r)).toContain('mcp-transcript.jsonl#L1');
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
