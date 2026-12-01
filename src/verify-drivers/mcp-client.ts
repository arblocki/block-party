/**
 * The mcp-client driver process, started by Claude Code for the QA agent. It is an MCP server
 * that relays to the server under test (an MCP client of it), and logs every call to a
 * transcript. Its target comes from the environment:
 *
 *   BP_TARGET_COMMAND, BP_TARGET_ARGS (JSON array), BP_TARGET_ENV (JSON object, added to a
 *   scrubbed copy of this process's environment), BP_TARGET_CWD, BP_TRANSCRIPT (JSONL file).
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { agentEnv } from '../core/agents/env.js';

const MAX_REPLY = 20 * 1024;
const STDERR_TAIL = 4 * 1024;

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
writeFileSync(transcriptPath, '');
let lines = 0;
/** Appends one entry; returns its 1-based line number. */
function log(entry: Record<string, unknown>): number {
  appendFileSync(transcriptPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  return ++lines;
}

let client: Client | null = null;
let stderrTail = '';

async function closeTarget(): Promise<void> {
  const c = client;
  client = null;
  if (c) await c.close().catch(() => {});
}

async function connect(): Promise<Client> {
  if (client) return client;
  stderrTail = '';
  const transport = new StdioClientTransport({
    command,
    args: targetArgs,
    env: targetEnv(),
    cwd,
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (d: Buffer) => {
    stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL);
  });
  const c = new Client({ name: 'block-party-qa', version: '1.0.0' });
  c.onclose = () => {
    if (client === c) client = null;
  };
  try {
    await c.connect(transport);
  } catch (e) {
    // Give the stderr pipe a moment to drain before reporting it.
    await new Promise((r) => setTimeout(r, 100));
    await c.close().catch(() => {});
    throw new Error(
      `Could not connect to the server under test (${command}): ${
        e instanceof Error ? e.message : String(e)
      }${stderrTail ? `\nIts stderr:\n${stderrTail}` : ''}`,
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
      content: [{ type: 'text', text: truncate(`${message}\n[transcript line ${n}]`) }],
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
  relay('list_tools', {}, (c) => c.listTools()),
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
      (c) => c.callTool({ name: input.name, arguments: input.arguments }),
      true,
    ),
);
server.registerTool(
  'list_resources',
  { description: 'List the resources of the server under test.' },
  () => relay('list_resources', {}, (c) => c.listResources()),
);
server.registerTool(
  'read_resource',
  { description: 'Read a resource of the server under test.', inputSchema: { uri: z.string() } },
  (input) => relay('read_resource', input, (c) => c.readResource({ uri: input.uri })),
);
server.registerTool(
  'list_prompts',
  { description: 'List the prompts of the server under test.' },
  () => relay('list_prompts', {}, (c) => c.listPrompts()),
);
server.registerTool(
  'get_prompt',
  {
    description: 'Get a prompt of the server under test.',
    inputSchema: { name: z.string(), arguments: z.record(z.string(), z.string()).optional() },
  },
  (input) =>
    relay('get_prompt', input, (c) =>
      c.getPrompt({ name: input.name, arguments: input.arguments }),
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
  await closeTarget();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.stdin.on('close', () => void shutdown());

await server.connect(new StdioServerTransport());
