/**
 * Seeds a fixture run that has testing results, then serves the built UI (`pnpm build` first)
 * so the "Testing results" panel can be looked at. Uses $BLOCK_PARTY_HOME for its database and
 * the run's files, so point that at a throwaway directory.
 *
 *   BLOCK_PARTY_HOME=/tmp/bp-demo pnpm tsx scripts/verify-demo.ts [--port 5176]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { dataDir, dbPath } from '../src/core/paths.js';
import { openStore } from '../src/core/store/index.js';
import { fakeGitHub } from '../src/core/testing/fakes.testutil.js';
import { startServer } from '../src/server/index.js';

const RUN = 'r20260101-abcdef';
const FIRST = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const HEAD = 'f00dcafe1234567890abcdef1234567890abcdef';

/** A solid-colour PNG, so a thumbnail has something to show. */
function png(w: number, h: number, [r, g, b]: [number, number, number]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat()),
  ]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const port = Number(process.argv[process.argv.indexOf('--port') + 1]) || 0;
const store = openStore(dbPath());
const runs = store.runs;
const runDir = join(dataDir(), 'runs', RUN);
const planPath = join(runDir, 'plans', 'v1.md');
mkdirSync(join(runDir, 'plans'), { recursive: true });
writeFileSync(
  planPath,
  '# Add a Save button to the settings page\n\n## Acceptance criteria\n\n- The settings page shows a Save button\n- Clicking Save keeps the changes after a reload\n- An email confirms the change\n',
);
const evidence = (round: number) => join(runDir, 'verify', `round-${round}`, 'web', 'evidence');
mkdirSync(evidence(1), { recursive: true });
mkdirSync(evidence(2), { recursive: true });
writeFileSync(join(evidence(1), 'save-button.png'), png(320, 180, [180, 70, 70]));
writeFileSync(join(evidence(1), 'console.log'), 'Uncaught TypeError: save is not a function\n');
writeFileSync(join(evidence(2), 'save-button.png'), png(320, 180, [70, 160, 110]));

const project = runs.upsertProject({
  owner: 'octocat',
  repo: 'hello-world',
  localPath: '/src/hello',
  defaultBase: 'main',
});
const at = '2026-01-01T10:00:00.000Z';
runs.createRun({
  id: RUN,
  projectId: project.id,
  title: 'Add a Save button to the settings page',
  stage: 'awaiting_review',
  stageNote: null,
  branch: 'bp/add-a-save-button-abcdef',
  worktreePath: '/wt/demo',
  runDir,
  baseRef: 'main',
  baseSha: 'b0',
  headSha: HEAD,
  prNumber: null,
  planPath,
  planHash: 'h',
  implementer: null,
  rounds: {
    checkFix: 0,
    reviewFix: 0,
    ciFix: 0,
    feedback: 0,
    checkRuns: 1,
    verifyFix: 1,
    verifyRuns: 2,
  },
  ownerPid: null,
  ownerHost: null,
  createdAt: at,
  updatedAt: at,
});
const stage = (
  kind: Parameters<typeof runs.startStage>[0]['kind'],
  state: 'succeeded' | 'failed',
  round = 1,
  input?: unknown,
) => {
  const id = runs.startStage({ runId: RUN, kind, round, ...(input ? { input } : {}) });
  runs.endStage(id, { state });
  return id;
};
stage('implement', 'succeeded');
stage('checks', 'succeeded', 1, { headSha: FIRST });
stage('review', 'succeeded', 1, { reviewedSha: FIRST });
const v1 = stage('verify', 'failed', 1, { headSha: FIRST, profile: 'web' });
runs.recordVerifyResults(RUN, v1, 1, FIRST, 'web', [
  {
    criterion: 'The settings page shows a Save button',
    result: 'pass',
    evidence: [],
    note: 'The button is at the bottom of the form.',
  },
  {
    criterion: 'Clicking Save keeps the changes after a reload',
    result: 'fail',
    evidence: ['save-button.png', 'console.log'],
    note: 'Clicking Save did nothing; the page showed the old values after a reload.',
  },
  {
    criterion: 'An email confirms the change',
    result: 'unverified',
    evidence: [],
    note: 'The test setup has no mail server to receive the email.',
  },
]);
stage('verify-fix', 'succeeded', 1);
const v2 = stage('verify', 'succeeded', 2, { headSha: HEAD, profile: 'web' });
runs.recordVerifyResults(RUN, v2, 2, HEAD, 'web', [
  { criterion: 'The settings page shows a Save button', result: 'pass', evidence: [], note: null },
  {
    criterion: 'Clicking Save keeps the changes after a reload',
    result: 'pass',
    evidence: ['save-button.png'],
    note: 'The new value was still there after a reload.',
  },
  {
    criterion: 'An email confirms the change',
    result: 'unverified',
    evidence: [],
    note: 'The test setup has no mail server to receive the email.',
  },
]);
const ev = (type: string, payload: unknown) =>
  runs.appendEvent({ runId: RUN, ts: at, type, payload });
ev('stage', { stage: 'verifying', note: 'round 1' });
ev('verify.result', { profile: 'web', round: 1, head: FIRST, pass: 1, fail: 1, unverified: 1 });
ev('stage', { stage: 'fixing', note: 'verify-fix 1' });
ev('stage', { stage: 'verifying', note: 'round 2' });
ev('verify.result', { profile: 'web', round: 2, head: HEAD, pass: 2, fail: 0, unverified: 1 });

const server = await startServer({ port, github: fakeGitHub(), store });
console.log(`http://127.0.0.1:${server.port}/#token=${server.token}`);
console.log(`run: http://127.0.0.1:${server.port}/#token=${server.token}  (open run ${RUN})`);
