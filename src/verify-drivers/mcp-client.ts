/**
 * The mcp-client driver process, started by Claude Code for the QA agent. It is an MCP server
 * that relays to the server under test (an MCP client of it), and logs every call to a
 * transcript. Its target comes from the environment:
 *
 *   BP_TARGET_COMMAND, BP_TARGET_ARGS (JSON array), BP_TARGET_ENV (JSON object, added to a
 *   scrubbed copy of this process's environment), BP_TARGET_CWD, BP_TRANSCRIPT (JSONL file).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { agentEnv } from '../core/agents/env.js';
import { trackVerifyProcess } from '../core/verify/process-groups.js';

const MAX_REPLY = 20 * 1024;
const STDERR_TAIL = 4 * 1024;
/** Calls to the target may take a while (a slow tool): five minutes. */
const REQUEST = { timeout: 5 * 60 * 1000 };

type Content = { type: 'text'; text: string };
interface Reply {
  [k: string]: unknown;
  content: Content[];
  isError?: boolean;
}

function fail(msg: string): never {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
}

const command = process.env.BP_TARGET_COMMAND ?? fail('BP_TARGET_COMMAND is not set');
const transcriptPath = process.env.BP_TRANSCRIPT ?? fail('BP_TRANSCRIPT is not set');
const cwd = process.env.BP_TARGET_CWD || undefined;
const processFile =
  process.env.BP_TARGET_PROCESS_FILE ??
  join(dirname(dirname(transcriptPath)), 'mcp-target-process.json');
function jsonEnv<T>(name: string, fallback: T): T {
  const raw = process.env[name];
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fail(`${name} is not valid JSON`);
  }
}
const targetArgs = jsonEnv<string[]>('BP_TARGET_ARGS', []);
const profileEnv = jsonEnv<Record<string, string>>('BP_TARGET_ENV', {});

/** The target's environment: no credentials, no block-party variables, plus the profile's own. */
function targetEnv(): Record<string, string> {
  const base = agentEnv(process.env);
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) delete base[k];
  for (const k of Object.keys(base))
    if (k.startsWith('BP_TARGET_') || k === 'BP_TRANSCRIPT') delete base[k];
  const out: Record<string, string> = { ...getDefaultEnvironment() };
  for (const [k, v] of Object.entries(base)) if (v !== undefined) out[k] = v;
  return { ...out, ...profileEnv };
}

mkdirSync(dirname(transcriptPath), { recursive: true });
// Appended to, never truncated: a restarted driver keeps the evidence it already wrote.
let lines = existsSync(transcriptPath)
  ? readFileSync(transcriptPath, 'utf8').split('\n').filter(Boolean).length
  : 0;
/** Appends one entry; returns its 1-based line number. */
function log(entry: Record<string, unknown>): number {
  appendFileSync(transcriptPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  return ++lines;
}

/**
 * Like the SDK's stdio client transport, but the target runs in its own process group so the
 * whole tree (a `pnpm` wrapper, its children) can be stopped.
 */
class GroupTransport implements Transport {
  onclose?: () => void;
  onerror?: (e: Error) => void;
  onmessage?: (m: JSONRPCMessage) => void;
  stderrTail = '';
  private proc: ChildProcess | null = null;
  /** The process group id (the target's pid), kept after the process has exited. */
  private pgid: number | undefined;
  private buffer = new ReadBuffer();
  private closing: Promise<void> | null = null;
  private reap: (() => Promise<void>) | undefined;

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = spawn(command, targetArgs, {
        env: targetEnv(),
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
        shell: false,
      });
      this.proc = proc;
      this.pgid = proc.pid;
      if (proc.pid) this.reap = trackVerifyProcess(processFile, proc.pid);
      proc.on('error', (e) => {
        reject(e);
        this.onerror?.(e);
      });
      proc.on('spawn', () => resolve());
      // The top process is gone: whatever it left in its group goes too.
      proc.on('exit', () => {
        this.killNow('SIGKILL');
        void this.reap?.();
      });
      proc.on('close', () => {
        this.proc = null;
        this.onclose?.();
      });
      proc.stdin?.on('error', (e) => this.onerror?.(e));
      proc.stdout?.on('data', (d: Buffer) => {
        this.buffer.append(d);
        for (;;) {
          try {
            const m = this.buffer.readMessage();
            if (m === null) break;
            this.onmessage?.(m);
          } catch (e) {
            this.onerror?.(e as Error);
            break;
          }
        }
      });
      proc.stderr?.on('data', (d: Buffer) => {
        this.stderrTail = (this.stderrTail + d.toString()).slice(-STDERR_TAIL);
      });
    });
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.proc?.stdin;
      if (!stdin) return reject(new Error('Not connected'));
      stdin.write(serializeMessage(message), (e) => (e ? reject(e) : resolve()));
    });
  }

  /** Kills the whole group now (no waiting): used on exit. */
  killNow(signal: NodeJS.Signals = 'SIGTERM'): void {
    const pid = this.pgid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch {
      // Already gone.
    }
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      const proc = this.proc;
      if (!proc) return;
      const exited = new Promise<void>((r) => proc.once('close', () => r()));
      proc.stdin?.end();
      this.killNow('SIGTERM');
      // The QA parent escalates at two seconds; detached targets must be gone first.
      const hard = setTimeout(() => this.killNow('SIGKILL'), 750);
      try {
        await exited;
      } finally {
        clearTimeout(hard);
        this.killNow('SIGKILL');
        await this.reap?.();
      }
    })();
    return this.closing;
  }
}

let client: Client | null = null;
let transport: GroupTransport | null = null;
let pending: Promise<Client> | null = null;
/** Clients closed on purpose: their `onclose` is not a crash. */
const closing = new WeakSet<Client>();

async function closeTarget(): Promise<void> {
  const t = transport;
  const c = client;
  client = null;
  if (c) closing.add(c);
  // Close the transport before waiting for initialization, which may never answer.
  await t?.close().catch(() => {});
  await pending?.catch(() => {});
  if (c) await c.close().catch(() => {});
  if (transport === t) transport = null;
}

/** One connection at a time: parallel first calls share the pending connect. */
function connect(): Promise<Client> {
  if (client) return Promise.resolve(client);
  pending ??= doConnect().finally(() => {
    pending = null;
  });
  return pending;
}

async function doConnect(): Promise<Client> {
  const t = new GroupTransport();
  // Tracked from the start, so a shutdown during the connect stops it too.
  transport = t;
  const c = new Client({ name: 'block-party-qa', version: '1.0.0' });
  c.onclose = () => {
    // Only an established connection that was not closed on purpose is a crash; a failed
    // connect is reported to the caller instead.
    const established = client === c;
    if (established) client = null;
    if (established && !closing.has(c)) log({ op: 'target_exited', stderrTail: t.stderrTail });
  };
  try {
    await c.connect(t, REQUEST);
  } catch (e) {
    // Give the stderr pipe a moment to drain before reporting it.
    await new Promise((r) => setTimeout(r, 100));
    closing.add(c);
    await c.close().catch(() => {});
    t.killNow('SIGKILL');
    throw new Error(
      `Could not connect to the server under test (${command}): ${
        e instanceof Error ? e.message : String(e)
      }${t.stderrTail ? `\nIts stderr:\n${t.stderrTail}` : ''}`,
      { cause: e },
    );
  }
  client = c;
  return c;
}

function truncate(text: string): string {
  return text.length > MAX_REPLY
    ? `${text.slice(0, MAX_REPLY)}\n[truncated: ${text.length - MAX_REPLY} more characters are in the transcript]`
    : text;
}

/** Runs `fn`, logs the call and its outcome, and shapes the reply. */
async function relay(
  op: string,
  input: unknown,
  fn: (c: Client) => Promise<unknown>,
  asIs = false,
): Promise<Reply> {
  let result: unknown;
  try {
    result = await fn(await connect());
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const n = log({ op, input, error: message });
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: truncate(`${message}\n[transcript line ${n}: mcp-transcript.jsonl#L${n}]`),
        },
      ],
    };
  }
  const n = log({ op, input, result });
  const marker: Content = {
    type: 'text',
    text: `[transcript line ${n}: mcp-transcript.jsonl#L${n}]`,
  };
  const r = result as { content?: unknown; isError?: boolean; structuredContent?: unknown };
  if (asIs && Array.isArray(r.content)) {
    let budget = MAX_REPLY;
    const content: Content[] = [];
    for (const part of r.content as Array<Record<string, unknown>>) {
      const text =
        part.type === 'text' && typeof part.text === 'string' ? part.text : JSON.stringify(part);
      const keep = Math.max(budget, 0);
      budget -= text.length;
      content.push({
        type: 'text',
        text:
          text.length > keep
            ? `${text.slice(0, keep)}\n[truncated; the full text is in the transcript]`
            : text,
      });
    }
    if (r.structuredContent !== undefined) {
      content.push({
        type: 'text',
        text: truncate(`structuredContent: ${JSON.stringify(r.structuredContent)}`),
      });
    }
    content.push(marker);
    return r.isError ? { content, isError: true } : { content };
  }
  return { content: [{ type: 'text', text: truncate(JSON.stringify(result, null, 2)) }, marker] };
}

const server = new McpServer({ name: 'mcp-client', version: '1.0.0' });
const args = z.record(z.string(), z.unknown()).optional();

server.registerTool('list_tools', { description: 'List the tools of the server under test.' }, () =>
  relay('list_tools', {}, (c) => c.listTools(undefined, REQUEST)),
);
server.registerTool(
  'call_tool',
  {
    description:
      'Call a tool of the server under test. Its result is returned as-is, errors included.',
    inputSchema: { name: z.string(), arguments: args },
  },
  (input) =>
    relay(
      'call_tool',
      input,
      (c) => c.callTool({ name: input.name, arguments: input.arguments }, undefined, REQUEST),
      true,
    ),
);
server.registerTool(
  'list_resources',
  { description: 'List the resources of the server under test.' },
  () => relay('list_resources', {}, (c) => c.listResources(undefined, REQUEST)),
);
server.registerTool(
  'read_resource',
  { description: 'Read a resource of the server under test.', inputSchema: { uri: z.string() } },
  (input) => relay('read_resource', input, (c) => c.readResource({ uri: input.uri }, REQUEST)),
);
server.registerTool(
  'list_prompts',
  { description: 'List the prompts of the server under test.' },
  () => relay('list_prompts', {}, (c) => c.listPrompts(undefined, REQUEST)),
);
server.registerTool(
  'get_prompt',
  {
    description: 'Get a prompt of the server under test.',
    inputSchema: { name: z.string(), arguments: z.record(z.string(), z.string()).optional() },
  },
  (input) =>
    relay('get_prompt', input, (c) =>
      c.getPrompt({ name: input.name, arguments: input.arguments }, REQUEST),
    ),
);
server.registerTool(
  'restart_target',
  { description: 'Stop the server under test and start a fresh one (to test startup behaviour).' },
  async () => {
    await closeTarget();
    return relay('restart_target', {}, async (c) => ({
      restarted: true,
      server: c.getServerVersion() ?? null,
    }));
  },
);

async function shutdown(): Promise<void> {
  // Synchronously first: the process may be about to be killed itself.
  transport?.killNow('SIGTERM');
  await closeTarget();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.stdin.on('close', () => void shutdown());

await server.connect(new StdioServerTransport());
