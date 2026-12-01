import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Context, Hono } from 'hono';
import type { RunRow, RunStore } from '../core/store/runs.js';

/** The biggest evidence file the server will send. */
export const MAX_EVIDENCE_BYTES = 20 * 1024 * 1024;

export type EvidenceKind = 'image' | 'text' | 'other';

/** What the server sends for an extension; anything that could render as a page is plain text. */
const TYPES: Record<string, { type: string; kind: EvidenceKind }> = {
  '.png': { type: 'image/png', kind: 'image' },
  '.jpg': { type: 'image/jpeg', kind: 'image' },
  '.jpeg': { type: 'image/jpeg', kind: 'image' },
  '.webp': { type: 'image/webp', kind: 'image' },
  '.gif': { type: 'image/gif', kind: 'image' },
  '.txt': { type: 'text/plain; charset=utf-8', kind: 'text' },
  '.md': { type: 'text/plain; charset=utf-8', kind: 'text' },
  '.json': { type: 'text/plain; charset=utf-8', kind: 'text' },
  '.log': { type: 'text/plain; charset=utf-8', kind: 'text' },
  '.jsonl': { type: 'text/plain; charset=utf-8', kind: 'text' },
  '.html': { type: 'text/plain; charset=utf-8', kind: 'text' },
};

const OTHER = { type: 'application/octet-stream', kind: 'other' as const };

const typeOf = (path: string) => TYPES[extname(path).toLowerCase()] ?? OTHER;

/** An evidence path without its `#L12` line fragment: the file it names. */
export const evidenceFile = (path: string): string => path.replace(/#.*$/s, '');

export const evidenceKind = (path: string): EvidenceKind => typeOf(evidenceFile(path)).kind;

/** One round of GET /api/runs/:id/verify. */
export interface VerifyRound {
  round: number;
  sha: string;
  profiles: {
    profile: string;
    results: {
      criterion: string;
      result: 'pass' | 'fail' | 'unverified';
      note: string | null;
      evidence: { path: string; kind: EvidenceKind }[];
    }[];
  }[];
}

/** Stored verify rows grouped by round (newest first), then profile in recorded order. */
export function verifyRounds(rows: ReturnType<RunStore['listVerifyResults']>): VerifyRound[] {
  const rounds = new Map<number, VerifyRound>();
  for (const r of rows) {
    let round = rounds.get(r.round);
    if (!round) {
      round = { round: r.round, sha: r.verifiedSha, profiles: [] };
      rounds.set(r.round, round);
    }
    let profile = round.profiles.find((p) => p.profile === r.profile);
    if (!profile) {
      profile = { profile: r.profile, results: [] };
      round.profiles.push(profile);
    }
    profile.results.push({
      criterion: r.criterion,
      result: r.result,
      note: r.note,
      evidence: r.evidence.map((path) => ({ path, kind: evidenceKind(path) })),
    });
  }
  return [...rounds.values()].sort((a, b) => b.round - a.round);
}

const bad = (c: Context, status: 400 | 403 | 404, error: string) => c.json({ error }, status);

/** A single path segment: no separators, NUL, or dot names. */
const plainName = (s: string): boolean => s !== '' && s !== '.' && s !== '..' && !/[\\/\0]/.test(s);

export function registerVerifyApi(
  app: Hono,
  runs: RunStore,
  runOf: (c: Context) => RunRow | Response,
): void {
  app.get('/api/runs/:id/verify', (c) => {
    const run = runOf(c);
    if (run instanceof Response) return run;
    return c.json({ rounds: verifyRounds(runs.listVerifyResults(run.id)) });
  });

  app.get('/api/runs/:id/verify/evidence', (c) => {
    const run = runOf(c);
    if (run instanceof Response) return run;
    const roundRaw = c.req.query('round') ?? '';
    const profile = c.req.query('profile') ?? '';
    const path = evidenceFile(c.req.query('path') ?? '');
    if (!/^[1-9]\d{0,8}$/.test(roundRaw)) return bad(c, 400, 'invalid round');
    if (!plainName(profile)) return bad(c, 400, 'invalid profile');
    if (path === '' || path.includes('\0') || isAbsolute(path) || /^[a-zA-Z]:/.test(path)) {
      return bad(c, 400, 'invalid path');
    }
    if (path.split(/[\\/]/).some((s) => s === '..')) return bad(c, 400, 'invalid path');
    try {
      // Every directory on the way must be a real one: no link in verify/, round, profile or evidence.
      const verifyRoot = join(realpathSync(run.runDir), 'verify');
      if (realpathSync(verifyRoot) !== verifyRoot) return bad(c, 403, 'not a regular file');
      const base = realpathSync(join(verifyRoot, `round-${roundRaw}`, profile, 'evidence'));
      if (base !== join(verifyRoot, `round-${roundRaw}`, profile, 'evidence')) {
        return bad(c, 403, 'not a regular file');
      }
      const wanted = resolve(base, path);
      const rel = relative(base, wanted);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return bad(c, 400, 'invalid path');
      if (realpathSync(dirname(wanted)) !== dirname(wanted))
        return bad(c, 403, 'not a regular file');
      let fd: number;
      try {
        // O_NOFOLLOW refuses a link as the file itself; the fd is then checked and read, so the
        // file cannot change between the check and the read.
        fd = openSync(wanted, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ELOOP') return bad(c, 403, 'not a regular file');
        throw e;
      }
      let data: Buffer;
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) return bad(c, 403, 'not a regular file');
        if (st.size > MAX_EVIDENCE_BYTES) return bad(c, 403, 'file too large');
        data = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
      const real = wanted;
      const { type, kind } = typeOf(real);
      const name = real
        .split(sep)
        .at(-1)!
        .replace(/[^\w.-]/g, '_');
      return c.body(new Uint8Array(data), 200, {
        'Content-Type': type,
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `${kind === 'image' ? 'inline' : 'attachment'}; filename="${name}"`,
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, no-store',
      });
    } catch {
      return bad(c, 404, 'evidence not found');
    }
  });
}
