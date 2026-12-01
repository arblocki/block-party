/**
 * The two rewrites the browser launcher applies to the JSON-RPC lines between Claude Code and
 * the Playwright MCP server. Pure, so they can be tested without a process.
 */

/** Tools the QA agent never gets, whatever the permission rules say. */
export const HIDDEN_TOOLS: ReadonlySet<string> = new Set(['browser_run_code_unsafe']);

export interface ClientLine {
  /** What to send on to the server, or null to send nothing. */
  forward: string | null;
  /** What to answer the client directly, or null. */
  reply: string | null;
}

function parse(line: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(line);
    return v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * A line from the client. `initialize` loses `capabilities.roots`, so the server falls back to
 * its working directory (the evidence directory) as its workspace instead of the project; a call
 * to a hidden tool is answered with an error and never reaches the server.
 */
export function fromClient(line: string): ClientLine {
  const msg = parse(line);
  if (!msg) return { forward: line, reply: null };
  const params = msg.params as Record<string, unknown> | undefined;
  if (msg.method === 'initialize' && params && typeof params.capabilities === 'object') {
    const caps = { ...(params.capabilities as Record<string, unknown>) };
    delete caps.roots;
    return {
      forward: JSON.stringify({ ...msg, params: { ...params, capabilities: caps } }),
      reply: null,
    };
  }
  if (
    msg.method === 'tools/call' &&
    typeof params?.name === 'string' &&
    HIDDEN_TOOLS.has(params.name)
  ) {
    if (msg.id === undefined) return { forward: null, reply: null };
    return {
      forward: null,
      reply: JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Tool ${params.name} is not available.` },
      }),
    };
  }
  return { forward: line, reply: null };
}

/** A line from the server: hidden tools are removed from `tools/list` results. */
export function fromServer(line: string): string {
  const msg = parse(line);
  const result = msg?.result as Record<string, unknown> | undefined;
  if (!msg || !result || !Array.isArray(result.tools)) return line;
  const tools = (result.tools as { name?: unknown }[]).filter(
    (t) => !(typeof t.name === 'string' && HIDDEN_TOOLS.has(t.name)),
  );
  return JSON.stringify({ ...msg, result: { ...result, tools } });
}
