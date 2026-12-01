import type { EnvironmentHandle } from './environment.js';
import type { VerifyProfile } from './config.js';
import { browserDriver } from './drivers/browser.js';
import { mcpClientDriver } from './drivers/mcp-client.js';
import { sqlDriver } from './drivers/sql.js';
import { shellDriver } from './drivers/shell.js';

export type DriverName = 'browser' | 'mcp-client' | 'sql' | 'shell';

export interface DriverContext {
  env: EnvironmentHandle;
  profile: VerifyProfile;
  worktree: string;
  evidenceDir: string;
}

export interface McpServerSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface Driver {
  name: DriverName;
  /** The MCP server to give the agent (keyed by `name` in the MCP config), or null. */
  mcpServer(ctx: DriverContext): McpServerSpec | null;
  /** Permission rules the QA agent needs for this driver, e.g. `mcp__browser__*`. */
  allowedTools(ctx: DriverContext): string[];
  /** Rules denied even though a broader allow rule might cover them (a deny always wins). */
  disallowedTools?(ctx: DriverContext): string[];
  /** One paragraph for the prompt: what the tools are for and when to prefer them. */
  promptHint(ctx: DriverContext): string;
  /**
   * Checked before the environment starts: a plain message when the driver cannot work here
   * (a missing browser), or null when it can.
   */
  preflight?(): Promise<string | null>;
}

export type DriverRegistry = Partial<Record<DriverName, Driver>>;

/** The drivers block-party ships; later tasks add them. */
export function defaultDrivers(): DriverRegistry {
  return {
    browser: browserDriver(),
    'mcp-client': mcpClientDriver(),
    shell: shellDriver(),
    sql: sqlDriver(),
  };
}

/** The MCP server name of a driver: `mcp-client` becomes `mcp_client` (rules read `mcp__mcp_client__*`). */
export function mcpServerName(name: DriverName): string {
  return name.replace(/-/g, '_');
}
