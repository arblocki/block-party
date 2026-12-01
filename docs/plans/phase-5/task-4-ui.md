# Task 4: Verify results in the UI and the PR

## Goal

Someone watching a run sees it being tested, and afterwards sees, for each acceptance
criterion, whether it works, with the evidence one click away. The PR says what was tested.

## Context

- Tasks 1–3 (done): stage `verifying`, stage kinds `verify` / `verify-fix`,
  `RunStore.listVerifyResults(runId)` (rows: round, verified_sha, profile, position,
  criterion, result, evidence JSON, note). Evidence lives in
  `<runDir>/verify/round-N/<profile>/evidence/`.
- Run API: `src/server/runs-api.ts`. Auth and Host/Origin guard: `src/server/security.ts`.
- Web: run view `src/web/components/RunView*.tsx` (find the run page), progress strip in
  `src/web/lib/runView.ts` (`STRIP`), stage wording in `src/web/lib/stageLabel.ts`, event
  summaries wherever `review.result` is summarised.
- PR body: `renderPrBody` in `src/core/run/publish.ts` (called in `publishOnce` in the
  pipeline); `neutraliseMentions` for agent text.

## Approach

1. **API.**
   - `GET /api/runs/:id/verify` → `{ rounds: [{ round, sha, profiles: [{ profile, results:
     [{ criterion, result, note, evidence: [{ path, kind: 'image' | 'text' | 'other' }] }]
     }] }] }`, newest round first. 404 for an unknown run.
   - `GET /api/runs/:id/verify/evidence?round=N&profile=P&path=…` serves one file. The
     resolved path must be inside `<runDir>/verify/round-N/<profile>/evidence/` after
     `realpath`; reject `..`, absolute paths, NUL, symlinks, directories, and files over
     20 MB. Content type from the extension (png, jpg, webp, gif, txt, md, json, log, jsonl,
     html → `text/plain` so it never renders as HTML); `X-Content-Type-Options: nosniff`;
     `Content-Disposition: inline` for images, `attachment` otherwise.
2. **Wording.** `stageLabel('verifying')` → "Testing the change". Strip gets a "Test" step
   between review and publish (done when a verify stage succeeded on the current head;
   skipped-looking when verify was skipped). `verify-fix` turns read "Fixing what testing
   found". Events: `verify.skipped` → "Not tested: <reason>", `verify.result` →
   "Tested: N work, N don't, N couldn't be checked".
3. **Results panel** on the run view (shown once any verify round exists): per criterion a
   badge — "Works" (green), "Doesn't work" (red), "Couldn't check" (amber, never green) —
   the criterion text, the note, and evidence: image thumbnails (click to open full size)
   and links for other files. A round selector when there is more than one round; the latest
   is shown first, labelled with its short SHA. If results are for an older head than the
   run's current head, say "Tested an earlier version (abc1234)".
4. **PR body.** `PrBodyInput` gets `verify?: { sha, profiles: { profile, results }[] } |
   { skipped: string }`. `renderPrBody` adds a "## Tested" section: a table of criterion,
   result (✅ Works / ❌ Doesn't work / ⚠️ Couldn't check) and note, run through
   `neutraliseMentions`; or "Not tested: <reason>". No image links (they're local).
   The pipeline passes the latest results on the head being published.

## Tests

- API: shape and ordering; unknown run 404; evidence traversal (`..`, absolute, encoded
  `%2e%2e`, symlink out, directory) refused; image served with the right type; html served
  as text/plain with nosniff.
- Web unit tests for `stageLabel`, strip state, event summaries, the panel (render with
  fixture data: badges, older-head label, round selector).
- `renderPrBody` with results, with skipped, mentions neutralised.

## Acceptance criteria

- [ ] All of the above, proven by tests.
- [ ] Walk the run view as a newcomer (browser, with a fixture run that has results): the
      words make sense without knowing block-party's internals. Screenshot in the report.
- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build` pass.
