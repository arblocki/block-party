import type { VerifyRound } from '../types';

export type ResultKind = VerifyRound['profiles'][number]['results'][number]['result'];

/** How a result reads to a person; a result that could not be checked is never green. */
export const RESULT_BADGE: Record<
  ResultKind,
  { label: string; tone: 'success' | 'error' | 'warning' }
> = {
  pass: { label: 'Works', tone: 'success' },
  fail: { label: "Doesn't work", tone: 'error' },
  unverified: { label: "Couldn't check", tone: 'warning' },
};

export const shortSha = (sha: string): string => sha.slice(0, 7);

/** "Round 2 · abc1234" for the round selector. */
export const roundLabel = (round: VerifyRound): string =>
  `Round ${round.round} · ${shortSha(round.sha)}`;

/** Said when results are for a commit other than the run's current head; else null. */
export function earlierVersionNote(sha: string, head: string | null): string | null {
  return head !== null && head !== '' && head !== sha
    ? `Tested an earlier version (${shortSha(sha)})`
    : null;
}

/** Totals of a round's results, for its one-line summary. */
export function roundCounts(round: VerifyRound): Record<ResultKind, number> {
  const n = { pass: 0, fail: 0, unverified: 0 };
  for (const p of round.profiles) for (const r of p.results) n[r.result]++;
  return n;
}

/** "3 work, 1 doesn't work, 1 couldn't be checked"; zero parts are left out. */
export function countsLine(n: Record<ResultKind, number>): string {
  const parts = [`${n.pass} ${n.pass === 1 ? 'works' : 'work'}`];
  if (n.fail > 0) parts.push(`${n.fail} ${n.fail === 1 ? "doesn't" : "don't"} work`);
  if (n.unverified > 0) parts.push(`${n.unverified} couldn't be checked`);
  return parts.join(', ');
}

/** The API URL of one evidence file. */
export function evidenceUrl(runId: string, round: number, profile: string, path: string): string {
  // A `#L12` suffix points into the file; the file is what is fetched.
  const q = new URLSearchParams({ round: String(round), profile, path: path.replace(/#.*$/s, '') });
  return `/api/runs/${runId}/verify/evidence?${q}`;
}

/** The last path segment, for a link's text. */
export function evidenceName(path: string): string {
  const m = /^(.*?)#L(\d+)(?:-L?(\d+))?$/s.exec(path);
  const file = m ? m[1]! : path;
  const name = file.split('/').at(-1) || file;
  return m ? `${name} (line ${m[2]}${m[3] ? `-${m[3]}` : ''})` : name;
}
