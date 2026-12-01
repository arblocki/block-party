import { join } from 'node:path';
import type { Driver, DriverContext, McpServerSpec } from '../drivers.js';
import { QaError } from '../errors.js';
import { driverProcessCommand } from './locate.js';

export const SQL_TOOLS = ['query', 'describe_schema', 'list_tables'].map((t) => `mcp__sql__${t}`);
export const SQL_TRANSCRIPT_FILE = 'sql-transcript.jsonl';

/** The run's own database URL: only ever from the environment's variables, never profile text. */
function databaseUrl(ctx: DriverContext): string {
  const url = ctx.env.vars.databaseUrl;
  if (!url) {
    throw new QaError(
      'driver_missing',
      `Profile "${ctx.profile.name}" uses the sql driver, so it needs \`environment.database\` (a test database to query).`,
    );
  }
  return url;
}

export function sqlDriver(): Driver {
  return {
    name: 'sql',
    mcpServer(ctx): McpServerSpec {
      const proc = driverProcessCommand('sql');
      return {
        command: proc.command,
        args: proc.args,
        // The URL holds the random password of an ephemeral, loopback-only container; it is the
        // only credential written to the MCP config.
        env: {
          BP_DATABASE_URL: databaseUrl(ctx),
          BP_DATABASE_OWNED: '1',
          BP_TRANSCRIPT: join(ctx.evidenceDir, SQL_TRANSCRIPT_FILE),
        },
      };
    },
    allowedTools: () => [...SQL_TOOLS],
    promptHint: () =>
      `You can query the run's own throwaway Postgres database (the mcp__sql__* tools: query, describe_schema, list_tables). Inspect the schema with describe_schema before and after a migration. Run the migration commands from the shell list: up, then down, then up again, and check the schema each time. Seed data and query it to check constraints, defaults and that values survive the migration. Rows are capped at 200 and each statement at 30 seconds. Every call is logged to "${SQL_TRANSCRIPT_FILE}" in the evidence directory; each reply ends with its transcript line. Cite evidence as "${SQL_TRANSCRIPT_FILE}#L<line>".`,
  };
}
