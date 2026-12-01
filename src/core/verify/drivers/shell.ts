import { unsafeBashCommand } from '../bash-rules.js';
import type { Driver, DriverContext } from '../drivers.js';
import { QaError } from '../errors.js';
import { expandPlaceholders } from '../placeholders.js';

/** The profile's listed commands, placeholders expanded, each checked to be one plain command. */
export function shellCommands(ctx: DriverContext): Array<{ name: string; command: string }> {
  return Object.entries(ctx.profile.commands).map(([name, raw]) => {
    let command: string;
    try {
      command = expandPlaceholders(raw, ctx.env.vars).trim();
    } catch (e) {
      throw new QaError(
        'driver_missing',
        `Profile "${ctx.profile.name}" command "${name}": ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const bad = unsafeBashCommand(command);
    if (bad) {
      throw new QaError(
        'driver_missing',
        `Profile "${ctx.profile.name}" command "${name}" ${bad}.`,
      );
    }
    return { name, command };
  });
}

/**
 * Exact commands, no MCP server. The rules are `Bash(<cmd>)` only (no ` *` form), so the agent
 * can run those commands as written and nothing else; the QA settings leave all other Bash unallowed.
 * The commands run in the worktree (the session's directory).
 */
export function shellDriver(): Driver {
  return {
    name: 'shell',
    mcpServer: () => null,
    allowedTools: (ctx) => shellCommands(ctx).map((c) => `Bash(${c.command})`),
    promptHint: (ctx) =>
      `You may run exactly these shell commands with the Bash tool, typed exactly as written (no extra arguments, redirects or pipes; they run in ${ctx.worktree}):\n${shellCommands(
        ctx,
      )
        .map((c) => `- ${c.name}: \`${c.command}\``)
        .join(
          '\n',
        )}\nAny other command is refused. To keep output as evidence, copy the relevant part into a note file in ${ctx.evidenceDir} with the Write tool (say which command it came from).`,
  };
}
