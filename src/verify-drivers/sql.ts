/**
 * The sql driver process, started by Claude Code for the QA agent: an MCP server over the
 * run's own throwaway Postgres. It takes no connection string from the agent. Environment:
 *
 *   BP_DATABASE_URL    the connection URL (loopback host only)
 *   BP_DATABASE_OWNED  must be "1": block-party created this database for this run
 *   BP_TRANSCRIPT      JSONL file every call is appended to
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import pg from 'pg';
import Cursor from 'pg-cursor';
import { z } from 'zod';
import {
  databaseUrlFromEnv,
  describeSchema,
  jsonSafe,
  listTables,
  runQuery,
  STATEMENT_TIMEOUT_MS,
  type SqlClient,
} from './sql-core.js';

const MAX_REPLY = 20 * 1024;

function fail(msg: string): never {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
}

let connectionString: string;
try {
  connectionString = databaseUrlFromEnv(process.env);
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
const transcriptPath = process.env.BP_TRANSCRIPT ?? fail('BP_TRANSCRIPT is not set');
const transcriptName = basename(transcriptPath);

mkdirSync(dirname(transcriptPath), { recursive: true });
// Appended to, never truncated: a restarted driver keeps the evidence it already wrote.
let lines = existsSync(transcriptPath)
  ? readFileSync(transcriptPath, 'utf8').split('\n').filter(Boolean).length
  : 0;
function log(entry: Record<string, unknown>): number {
  appendFileSync(transcriptPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  return ++lines;
}

let client: pg.Client | null = null;
let pending: Promise<pg.Client> | null = null;
function connect(): Promise<pg.Client> {
  if (client) return Promise.resolve(client);
  pending ??= (async () => {
    const c = new pg.Client({
      connectionString,
      statement_timeout: STATEMENT_TIMEOUT_MS,
      query_timeout: STATEMENT_TIMEOUT_MS + 5000,
      connectionTimeoutMillis: 10_000,
    });
    c.on('error', () => {
      client = null;
    });
    await c.connect();
    client = c;
    return c;
  })().finally(() => {
    pending = null;
  });
  return pending;
}

/** Wraps the connected client: one statement through a cursor, so rows are never all in memory. */
function sqlClient(c: pg.Client): SqlClient {
  return {
    query: (text, params) => c.query(text, params) as never,
    async readRows(text, params, max) {
      const cursor = c.query(new Cursor(text, params));
      try {
        const rows = await new Promise<Array<Record<string, unknown>>>((resolve, reject) =>
          cursor.read(max, (err, r) => (err ? reject(err) : resolve(r))),
        );
        const result = (cursor as unknown as { _result: pg.QueryResult })._result;
        return {
          rows,
          rowCount: result.rowCount ?? rows.length,
          fields: result.fields ?? [],
        };
      } finally {
        await new Promise<void>((r) => cursor.close(() => r()));
      }
    },
  };
}

async function call(op: string, input: unknown, fn: (c: SqlClient) => Promise<unknown>) {
  let text: string;
  let isError = false;
  let n: number;
  try {
    const result = await fn(sqlClient(await connect()));
    n = log({ op, input, result });
    text = JSON.stringify(result, null, 2);
  } catch (e) {
    isError = true;
    const message = e instanceof Error ? e.message : String(e);
    // A client-side timeout leaves the statement running on the server: dropping the
    // connection cancels it, and the next call connects afresh instead of queueing behind it.
    if (/query read timeout/i.test(message)) {
      const stuck = client;
      client = null;
      void stuck?.end().catch(() => {});
    }
    n = log({ op, input, error: message });
    text = message;
  }
  if (text.length > MAX_REPLY) {
    text = `${text.slice(0, MAX_REPLY)}\n[truncated: ${text.length - MAX_REPLY} more characters are in the transcript]`;
  }
  const marker = `[transcript line ${n}: ${transcriptName}#L${n}]`;
  return {
    content: [{ type: 'text' as const, text: `${text}\n${marker}` }],
    ...(isError ? { isError } : {}),
  };
}

const server = new McpServer({ name: 'sql', version: '1.0.0' });
server.registerTool(
  'query',
  {
    description:
      "Run one SQL statement against the run's test database. Returns at most 200 rows, the row count, and column names and types. `params` fill $1, $2, ...",
    inputSchema: { sql: z.string().min(1), params: z.array(z.unknown()).optional() },
  },
  (input) => call('query', input, (c) => runQuery(c, input.sql, input.params?.map(jsonSafe))),
);
server.registerTool(
  'describe_schema',
  {
    description:
      'Tables, columns (type, nullability, default), indexes and constraints of a schema (default "public").',
    inputSchema: { schema: z.string().optional() },
  },
  (input) => call('describe_schema', input, (c) => describeSchema(c, input.schema)),
);
server.registerTool(
  'list_tables',
  { description: 'List the tables and views outside the system schemas.' },
  () => call('list_tables', {}, (c) => listTables(c)),
);

async function shutdown(): Promise<void> {
  await client?.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.stdin.on('close', () => void shutdown());

await server.connect(new StdioServerTransport());
