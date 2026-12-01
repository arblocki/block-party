# Task 5: Browser driver and block-party's own profile

## Goal

Web projects get a real browser for the QA agent, limited to the app under test, with
screenshots saved as evidence. block-party gets a verify profile for itself, so a change to
its UI is tested by starting a throwaway block-party and using it.

## Context

- Tasks 1–4 (done): `Driver` / `DriverRegistry` / `defaultDrivers()` in
  `src/core/verify/drivers.ts`; placeholders `{port}`, `{secret}`, `{tmpDir}`, `{url}`;
  profile schema in `src/core/verify/config.ts`.
- New runtime dependency allowed: `@playwright/mcp`, pinned to an exact version. Read its
  `--help` (`node node_modules/@playwright/mcp/cli.js --help`) and its README for the real
  flag names; don't trust the names below blindly.
- block-party's CLI: `node dist/cli/index.js --no-open --port <n>` starts the home page.
  `BLOCK_PARTY_HOME` sets the data dir; `BLOCK_PARTY_TOKEN` sets the session token, and the
  UI accepts it in the URL fragment `#token=<token>`.

## Approach

1. **`browser` driver** in `src/core/verify/drivers/browser.ts`, registered in
   `defaultDrivers()`:
   - `mcpServer`: `process.execPath` with the resolved `@playwright/mcp` CLI path (resolve
     with `createRequire(import.meta.url).resolve`, so it works from `dist/`), args:
     headless, isolated (no persistent profile), output dir = `<evidenceDir>`, allowed
     origins = the origin of `env.url` (plus `127.0.0.1`/`localhost` twins of the same port),
     blocked service workers if the flag exists, viewport 1280x800. No `npx`, no network
     install at run time.
   - `allowedTools`: `mcp__browser__*`.
   - `promptHint`: open the URL, act like a user, take a screenshot as evidence for each
     criterion (saved into the evidence dir with a descriptive name), check the console for
     errors.
   - If no `env.url`: throw a `QaError('driver_missing')`-style config error at
     `mcpServer` time explaining the profile needs `environment.url`.
2. **Browser binary.** Playwright needs Chromium. Add `ensureBrowser(): Promise<{ ok: true } |
   { ok: false; message: string }>` that checks the browser Playwright MCP would use is
   installed (use playwright-core's registry / executable path API that ships with the
   package). If missing, verify is `blocked` with "The test browser isn't installed. Run:
   `npx playwright install chromium`" — never install automatically. Call it from the
   driver's setup (extend `Driver` with optional `preflight?(): Promise<string | null>`,
   returning an error message; task 3's verify stage must call it before starting the
   environment and block on a message — wire that in).
3. **block-party's profile** in this repo's `.block-party.yaml`:
   ```yaml
   verify:
     profiles:
       - name: web
         when: ["src/web/**", "src/server/**", "src/core/**"]
         environment:
           start: pnpm build && node dist/cli/index.js --no-open --port {port}
           env:
             BLOCK_PARTY_HOME: "{tmpDir}"
             BLOCK_PARTY_TOKEN: "{secret}"
           url: "http://127.0.0.1:{port}/#token={secret}"
           ready: { http: "http://127.0.0.1:{port}/" }
           timeoutMs: 240000
         drivers: [browser]
   ```
   Confirm the server listens on 127.0.0.1 with that port and that `/` answers before the
   token is used. If the CLI needs a flag to start without a PR argument, use it.
4. **Live smoke (not a unit test).** Start block-party's profile environment with
   `withEnvironment` from a small script under `scripts/` (e.g.
   `scripts/verify-smoke.ts`), start the Playwright MCP server the driver describes,
   connect to it with a minimal MCP stdio client (or just check it starts and lists tools),
   navigate to the URL, take one screenshot. Record the result in the report. If you can't
   run it (no Chromium), say so in the report; do not install browsers.

## Tests

- Driver args: headless, isolated, output dir, allowed origins derived from the URL (with
  port), no `npx`; `allowedTools`; missing URL error.
- `ensureBrowser` with an injected executable-path function: present / missing message.
- Verify stage blocks with the preflight message (pipeline test with a fake driver).
- `loadVerifyConfig` on this repo's `.block-party.yaml` parses, and `selectProfiles` picks
  `web` for `src/web/App.tsx` and nothing for `README.md`.

## Acceptance criteria

- [ ] The above, proven by tests, and the live smoke's result in the report.
- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build` pass.
