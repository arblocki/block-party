import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { matchCriteria } from '../acceptance-match.js';

export const VerifyReportSchema = z.object({
  summary: z.string(),
  criteria: z.array(
    z.object({
      criterion: z.string(),
      result: z.enum(['pass', 'fail', 'unverified']),
      evidence: z.array(z.string()).default([]),
      note: z.string().optional(),
      steps: z.string().optional(),
    }),
  ),
});
export type VerifyReport = z.infer<typeof VerifyReportSchema>;

export interface CriterionResult {
  /** The plan's text, not the agent's. */
  criterion: string;
  result: 'pass' | 'fail' | 'unverified';
  /** Relative to the evidence dir, verified to exist inside it. */
  evidence: string[];
  note: string | null;
}

export interface NormalizedResults {
  results: CriterionResult[];
  summary: string;
  problems: string[];
}

const NOT_REPORTED = 'The tester did not report on this.';

/** Whether `p` is a path under `evidenceDir` that exists and goes through no symlink. */
function evidenceProblem(p: string, evidenceDir: string): string | null {
  if (p.trim() === '' || p.includes('\0')) return 'is empty or invalid';
  if (isAbsolute(p)) return 'is an absolute path';
  const root = resolve(evidenceDir);
  const full = resolve(root, p);
  const rel = relative(root, full);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return 'is outside the evidence directory';
  }
  let cur = root;
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return 'does not exist';
    }
    if (st.isSymbolicLink()) return 'goes through a symlink';
    if (cur === full && !st.isFile()) return 'is not a regular file';
  }
  try {
    const real = realpathSync(full);
    const realRoot = realpathSync(root);
    const r = relative(realRoot, real);
    if (r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r)) {
      return 'is outside the evidence directory';
    }
  } catch {
    return 'does not exist';
  }
  return null;
}

/**
 * Turns what the QA agent wrote into one result per plan criterion, in plan order. Never
 * throws: a bad or missing report leaves every criterion `unverified` with the reason in
 * `problems`.
 */
export function normalizeResults(
  report: unknown,
  criteria: readonly string[],
  evidenceDir: string,
): NormalizedResults {
  const unverified = (note: string): CriterionResult[] =>
    criteria.map((criterion) => ({ criterion, result: 'unverified', evidence: [], note }));
  const parsed = VerifyReportSchema.safeParse(report);
  if (!parsed.success) {
    const why =
      report === undefined || report === null
        ? 'The tester wrote no report.'
        : `The tester's report is invalid: ${parsed.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join('.') || '(root)'} ${i.message}`)
            .join('; ')}`;
    return {
      results: unverified('The tester did not produce a usable report.'),
      summary: '',
      problems: [why],
    };
  }
  const { summary, criteria: reported } = parsed.data;
  const problems: string[] = [];
  const matches = matchCriteria(
    criteria,
    reported.map((r) => r.criterion),
  );
  const used = new Set(matches.values());
  reported.forEach((r, j) => {
    if (!used.has(j))
      problems.push(`The report has a criterion not in the plan: "${r.criterion}".`);
  });
  const results = criteria.map((criterion, i): CriterionResult => {
    const j = matches.get(i);
    if (j === undefined) {
      problems.push(`No result was reported for: "${criterion}".`);
      return { criterion, result: 'unverified', evidence: [], note: NOT_REPORTED };
    }
    const r = reported[j]!;
    const evidence: string[] = [];
    for (const p of r.evidence) {
      // `file#L12` points into a file (a transcript line): the file is what must exist.
      const frag = /^(.*?)(#L\d+(?:-L?\d+)?)?$/s.exec(p)!;
      const bad = evidenceProblem(frag[1]!, evidenceDir);
      if (bad) problems.push(`Evidence "${p}" for "${criterion}" was dropped: it ${bad}.`);
      else if (!evidence.includes(p)) evidence.push(p);
    }
    if (r.result === 'pass' && evidence.length === 0) {
      problems.push(`"${criterion}" passed with no evidence.`);
    }
    return { criterion, result: r.result, evidence, note: r.note?.trim() ? r.note : null };
  });
  return { results, summary, problems };
}
