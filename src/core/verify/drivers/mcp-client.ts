import { join } from 'node:path';
import type { Driver, DriverContext, McpServerSpec } from '../drivers.js';
import { QaError } from '../errors.js';
import { expandPlaceholders } from '../placeholders.js';
import { driverProcessCommand } from './locate.js';

/** The tools of the driver process (src/verify-drivers/mcp-client.ts), listed one by one. */
export const MCP_CLIENT_TOOLS = [
  'list_tools',
  'call_tool',
  'list_resources',
  'read_resource',
  'list_prompts',
  'get_prompt',
  'restart_target',
].map((t) => `mcp__mcp_client__${t}`);

export const TRANSCRIPT_FILE = 'mcp-transcript.jsonl';

function target(ctx: DriverContext) {
  const server = ctx.profile.mcpServer;
  if (!server) {
    throw new QaError(
      'driver_missing',
      `Profile "${ctx.profile.name}" uses the mcp-client driver, so it needs \`mcpServer\` (how to start the server under test).`,
    );
  }
  const vars = ctx.env.vars;
  try {
    return {
      command: expandPlaceholders(server.command, vars),
      args: server.args.map((a) => expandPlaceholders(a, vars)),
      env: Object.fromEntries(
        Object.entries(server.env).map(([k, v]) => [k, expandPlaceholders(v, vars)]),
      ),
    };
  } catch (e) {
    throw new QaError(
      'driver_missing',
      `Profile "${ctx.profile.name}" \`mcpServer\`: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

export function mcpClientDriver(): Driver {
  return {
    name: 'mcp-client',
    mcpServer(ctx): McpServerSpec {
      const t = target(ctx);
      const proc = driverProcessCommand('mcp-client');
      return {
        command: proc.command,
        args: proc.args,
        // The profile's variables only: the process adds them to a scrubbed environment itself,
        // so no credential is written to the MCP config.
        env: {
          BP_TARGET_PROCESS_FILE: join(ctx.evidenceDir, '..', 'mcp-target-process.json'),
          BP_TARGET_COMMAND: t.command,
          BP_TARGET_ARGS: JSON.stringify(t.args),
          BP_TARGET_ENV: JSON.stringify(t.env),
          BP_TARGET_CWD: ctx.worktree,
          BP_TRANSCRIPT: join(ctx.evidenceDir, TRANSCRIPT_FILE),
        },
      };
    },
    allowedTools: () => [...MCP_CLIENT_TOOLS],
    promptHint: () =>
      `You are an MCP client of the server under test (the mcp__mcp_client__* tools). List its tools first (list_tools). For each tool the criteria involve, call it (call_tool) with valid input and with at least one invalid or edge-case input, and check that errors are reported as errors. Use list_resources / read_resource and list_prompts / get_prompt if the criteria involve them, and restart_target to test startup behaviour. Every call is logged to "${TRANSCRIPT_FILE}" in the evidence directory; each reply ends with its transcript line. Cite evidence as "${TRANSCRIPT_FILE}#L<line>" (for example "${TRANSCRIPT_FILE}#L12").`,
  };
}
