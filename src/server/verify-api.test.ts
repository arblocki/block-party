import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore, type Store } from '../core/store/index.js';
import type { RunInput } from '../core/store/runs.js';
import { fakeGitHub } from '../core/testing/fakes.testutil.js';
import { createApp } from './app.js';
import { TOKEN_HEADER } from './security.js';
import { MAX_EVIDENCE_BYTES } from './verify-api.js';

const TOKEN = 'test-token';
const HOST = '127.0.0.1:4321';
const RUN = 'r20260101-aaaaaa';

let store: Store;
let root: string;
let runDir: string;
let evidence: string;
let app: ReturnType<typeof createApp>;

function get(path: string) {
  return app.request(path, { headers: { host: HOST, [TOKEN_HEADER]: TOKEN } });
}

beforeEach(() => {
  store = openStore(':memory:');
  root = mkdtempSync(join(tmpdir(), 'bp-verify-api-'));
  runDir = join(root, 'run');
  evidence = join(runDir, 'verify', 'round-1', 'web', 'evidence');
  mkdirSync(evidence, { recursive: true });
  const project = store.runs.upsertProject({
    owner: 'o',
    repo: 'r',
    localPath: '/src/r',
    defaultBase: 'main',
  });
  const input: RunInput = {
    id: RUN,
    projectId: project.id,
    title: 'Add a thing',
    stage: 'awaiting_review',
    stageNote: null,
    branch: 'bp/x',
    worktreePath: '/wt',
    runDir,
    baseRef: 'main',
    baseSha: 'b0',
    headSha: null,
    prNumber: null,
    planPath: '',
    planHash: 'h',
    implementer: null,
    rounds: {
      checkFix: 0,
      reviewFix: 0,
      ciFix: 0,
      feedback: 0,
      checkRuns: 0,
      verifyFix: 0,
      verifyRuns: 0,
    },
    ownerPid: null,
    ownerHost: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  store.runs.createRun(input);
  app = createApp({
    token: TOKEN,
    port: () => 4321,
    github: fakeGitHub(),
    store,
    streamTiming: { pollMs: 5, heartbeatMs: 1000 },
  });
});

afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

const record = (round: number, sha: string, profile: string, ...evidenceFiles: string[]) => {
  const stage = store.runs.startStage({ runId: RUN, kind: 'verify', round });
  store.runs.recordVerifyResults(RUN, stage, round, sha, profile, [
    { criterion: 'Page loads', result: 'pass', evidence: evidenceFiles, note: 'ok' },
    { criterion: 'Button works', result: 'fail', evidence: [], note: 'nothing happened' },
    { criterion: 'Mail is sent', result: 'unverified', evidence: [], note: null },
  ]);
};

describe('GET /api/runs/:id/verify', () => {
  it('lists rounds newest first with profiles, results and evidence kinds', async () => {
    record(1, 'aaa1111', 'web', 'shot.png', 'out.log', 'data.bin', 'out.log#L12');
    record(2, 'bbb2222', 'web');
    record(2, 'bbb2222', 'api');
    const res = await get(`/api/runs/${RUN}/verify`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      rounds: {
        round: number;
        sha: string;
        profiles: { profile: string; results: { result: string }[] }[];
      }[];
    };
    expect(body.rounds.map((r) => [r.round, r.sha])).toEqual([
      [2, 'bbb2222'],
      [1, 'aaa1111'],
    ]);
    expect(body.rounds[0]!.profiles.map((p) => p.profile)).toEqual(['web', 'api']);
    expect(body.rounds[1]!.profiles[0]!.results[0]).toEqual({
      criterion: 'Page loads',
      result: 'pass',
      note: 'ok',
      evidence: [
        { path: 'shot.png', kind: 'image' },
        { path: 'out.log', kind: 'text' },
        { path: 'data.bin', kind: 'other' },
        { path: 'out.log#L12', kind: 'text' },
      ],
    });
    expect(body.rounds[1]!.profiles[0]!.results.map((r) => r.result)).toEqual([
      'pass',
      'fail',
      'unverified',
    ]);
  });

  it('is empty without results, 404 for an unknown run and 400 for a bad id', async () => {
    expect(await (await get(`/api/runs/${RUN}/verify`)).json()).toEqual({ rounds: [] });
    expect((await get('/api/runs/r20260101-bbbbbb/verify')).status).toBe(404);
    expect((await get('/api/runs/nope/verify')).status).toBe(400);
  });
});

describe('GET /api/runs/:id/verify/evidence', () => {
  const url = (path: string, round = '1', profile = 'web') =>
    `/api/runs/${RUN}/verify/evidence?round=${round}&profile=${encodeURIComponent(profile)}&path=${encodeURIComponent(path)}`;

  it('serves an image inline with its type and nosniff', async () => {
    writeFileSync(join(evidence, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const res = await get(url('shot.png'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-disposition')).toMatch(/^inline/);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it('serves the file of a path with a #L12 line fragment', async () => {
    writeFileSync(join(evidence, 'mcp.jsonl'), 'line');
    const res = await get(url('mcp.jsonl#L12'));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('line');
  });

  it('serves html as plain text, as an attachment', async () => {
    writeFileSync(join(evidence, 'page.html'), '<script>alert(1)</script>');
    mkdirSync(join(evidence, 'sub'));
    writeFileSync(join(evidence, 'sub', 'out.log'), 'hello');
    const res = await get(url('page.html'));
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(await res.text()).toBe('<script>alert(1)</script>');
    expect(await (await get(url('sub/out.log'))).text()).toBe('hello');
  });

  it('serves unknown types as a download', async () => {
    writeFileSync(join(evidence, 'x.svg'), '<svg/>');
    const res = await get(url('x.svg'));
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment/);
  });

  it('refuses traversal, absolute and encoded paths, NUL and bad arguments', async () => {
    writeFileSync(join(runDir, 'verify', 'secret.txt'), 'secret');
    writeFileSync(join(evidence, 'ok.txt'), 'ok');
    for (const p of [
      '../../secret.txt',
      '../../../secret.txt',
      '/etc/passwd',
      join(runDir, 'verify', 'secret.txt'),
      'sub/../../x',
      'a\0b.txt',
      '',
    ]) {
      expect((await get(url(p))).status, p).toBe(400);
    }
    expect(
      (
        await get(
          `/api/runs/${RUN}/verify/evidence?round=1&profile=web&path=%2e%2e%2f%2e%2e%2fsecret.txt`,
        )
      ).status,
    ).toBe(400);
    expect(
      (await get(`/api/runs/${RUN}/verify/evidence?round=1&profile=web&path=%2e%2e`)).status,
    ).toBe(400);
    expect((await get(url('ok.txt', '1', '..'))).status).toBe(400);
    expect((await get(url('ok.txt', '1', 'a/b'))).status).toBe(400);
    expect((await get(url('ok.txt', '0'))).status).toBe(400);
    expect((await get(url('ok.txt', '1x'))).status).toBe(400);
    expect((await get(`/api/runs/${RUN}/verify/evidence?round=1&profile=web`)).status).toBe(400);
  });

  it('refuses a symlinked file, a symlinked directory, and a directory', async () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    symlinkSync(join(outside, 'secret.txt'), join(evidence, 'link.txt'));
    symlinkSync(outside, join(evidence, 'dirlink'));
    mkdirSync(join(evidence, 'sub'));
    expect((await get(url('link.txt'))).status).toBe(403);
    expect((await get(url('dirlink/secret.txt'))).status).toBe(403);
    expect((await get(url('sub'))).status).toBe(403);
  });

  it('refuses a link in the evidence, profile, round or verify directory', async () => {
    const outside = join(root, 'outside');
    mkdirSync(join(outside, 'evidence'), { recursive: true });
    writeFileSync(join(outside, 'evidence', 'a.txt'), 'x');
    // Evidence directory itself.
    mkdirSync(join(runDir, 'verify', 'round-2', 'web'), { recursive: true });
    symlinkSync(join(outside, 'evidence'), join(runDir, 'verify', 'round-2', 'web', 'evidence'));
    expect((await get(url('a.txt', '2'))).status).toBe(403);
    // Profile directory.
    mkdirSync(join(runDir, 'verify', 'round-3'), { recursive: true });
    symlinkSync(outside, join(runDir, 'verify', 'round-3', 'web'));
    expect((await get(url('a.txt', '3'))).status).toBe(403);
    // Round directory.
    mkdirSync(join(outside, 'web'), { recursive: true });
    symlinkSync(join(outside, 'evidence'), join(outside, 'web', 'evidence'));
    symlinkSync(outside, join(runDir, 'verify', 'round-4'));
    expect((await get(url('a.txt', '4'))).status).toBe(403);
  });

  it('refuses a verify directory that is itself a link', async () => {
    const outside = join(root, 'outside-verify');
    mkdirSync(join(outside, 'round-1', 'web', 'evidence'), { recursive: true });
    writeFileSync(join(outside, 'round-1', 'web', 'evidence', 'a.txt'), 'x');
    rmSync(join(runDir, 'verify'), { recursive: true });
    symlinkSync(outside, join(runDir, 'verify'));
    expect((await get(url('a.txt'))).status).toBe(403);
  });

  it('refuses a FIFO without hanging', async () => {
    try {
      execFileSync('mkfifo', [join(evidence, 'pipe.log')]);
    } catch {
      return;
    }
    expect((await get(url('pipe.log'))).status).toBe(403);
  });

  it('refuses a file over 20 MB and answers 404 for a missing one or run', async () => {
    writeFileSync(join(evidence, 'big.log'), Buffer.alloc(MAX_EVIDENCE_BYTES + 1));
    expect((await get(url('big.log'))).status).toBe(403);
    expect((await get(url('nope.txt'))).status).toBe(404);
    expect(
      (await get(`/api/runs/r20260101-bbbbbb/verify/evidence?round=1&profile=web&path=a`)).status,
    ).toBe(404);
  });
});
