# Task 6: MCP-client and shell drivers

## Goal

MCP server projects get a QA driver that is itself an MCP client pointed at the server under
test: list its tools, call them with real and edge-case inputs, and keep a transcript as
evidence. CLI/API projects get exact, listed shell commands.

## Context

- Tasks 1–5 (done): `Driver`, `defaultDrivers()`, browser driver in
  `src/core/verify/drivers/browser.ts` (follow its shape); profile fields `mcpServer:
  { command, args, env }` and `commands: Record<string, string>`; placeholders.
- New runtime dependency allowed: `@modelcontextprotocol/sdk`, exact version.
- The driver runs as a separate node process started by Claude Code from the MCP config, so
  it must be a built file under `dist/` (it is compiled by `tsc -p tsconfig.node.json`
  like the CLI). Locate it at run time relative to the module that builds the config
  (works from `src/` under tsx in tests and from `dist/`).
- Exact Bash rules: see how check commands become `Bash(<cmd>)` and `Bash(<cmd> *)` in
  `src/core/agents/claude-config.ts`.

## Approach

1. **`src/verify-drivers/mcp-client.ts`** (the driver process; add it to the node build):
   - Reads its target from env: `BP_TARGET_COMMAND`, `BP_TARGET_ARGS` (JSON array),
     `BP_TARGET_ENV` (JSON object), `BP_TARGET_CWD`, and `BP_TRANSCRIPT` (a file path).
   - Exposes over stdio: `list_tools`, `call_tool { name, arguments }`, `list_resources`,
     `read_resource { uri }`, `list_prompts`, `get_prompt { name, arguments }`, and
     `restart_target` (fresh connection, for testing startup behaviour).
   - Connects lazily on first use with `StdioClientTransport`; connection failure is
     returned as a tool error with the target's stderr tail, not a crash.
   - Every call and its result (or error) is appended to the transcript as JSONL with a
     timestamp; results are truncated at 20 KB in the reply (full text in the transcript).
   - `call_tool` returns the target's result as-is, including `isError` results, so the QA
     agent can check error handling.
   - Closes the target on exit (SIGTERM/stdin close).
2. **`mcp-client` driver** in `src/core/verify/drivers/mcp-client.ts`: MCP server = `node
   <dist path>` with the env above from the expanded `profile.mcpServer`, cwd = worktree,
   transcript = `<evidenceDir>/mcp-transcript.jsonl`. `allowedTools`:
   `mcp__mcp_client__*`. Hint: list tools first; call each tool the criteria involve with
   valid input and at least one invalid input; cite transcript line numbers as evidence
   (`mcp-transcript.jsonl#L12`; `normalizeResults` must accept a `#…` suffix: strip it
   for the existence check, keep it in the stored path).
3. **`shell` driver** in `src/core/verify/drivers/shell.ts`: no MCP server. `allowedTools`:
   for each expanded `commands` value, `Bash(<cmd>)` (exact, no ` *` suffix). The QA agent's
   settings must allow these and still deny all other Bash; check how task 2's QA settings
   deny Bash and make the exact rules win (Claude Code: deny beats allow, so deny other Bash
   by not allowing it, under the `dontAsk`-style mode, rather than a `Bash` deny). Hint:
   lists the named commands and says output should be saved into `evidence/` by redirecting
   (`<cmd> > evidence/<name>.txt` is not an exact match: instead, the hint asks the agent to
   copy relevant output into a note file with Write).
4. **Fixture MCP server** for tests: `src/verify-drivers/fixtures/echo-server.ts`, a tiny MCP
   server with `echo { text }` and `fail` tools.

## Tests

- Driver process end to end (this is allowed: it spawns only node): start the mcp-client
  driver with the echo fixture as target, connect with an SDK client, `list_tools` shows
  `echo` and `fail`; `call_tool echo` returns the text; `fail` comes back as `isError`; the
  transcript has a line per call; a bad target command returns a tool error with stderr.
- Driver spec: env vars from an expanded profile; transcript path; allowed tools.
- Shell driver: exact rules; QA settings allow exactly these and no other Bash.
- `normalizeResults` keeps `file#L12` when `file` exists.

## Acceptance criteria

- [ ] The above, proven by tests.
- [ ] `pnpm build` puts the driver in `dist/verify-drivers/mcp-client.js` and the driver
      spec points at it when running from `dist/`.
- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build` pass.
