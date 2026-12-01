/**
 * The pure parts of the verify stage (testing the change in a running environment): which
 * profiles apply to a diff, the findings a failed criterion becomes, and the one-line summary
 * the final review shows. The stage itself runs in `pipeline.ts`, next to the other stages.
 */
import type { Finding } from '../reviewer/findings.js';
import type { CriterionResult } from '../verify/results.js';
import { selectProfiles, type VerifyConfig, type VerifyProfile } from '../verify/config.js';
import type { VerifyResultRow } from '../store/runs.js';
import type { Ctx } from './context.js';
import type { PrBodyInput } from './publish.js';

/**
 * Findings of a failed verify round are stored under `VERIFY_ROUND_BASE + <verify round>`:
 * a review round's findings are replaced per round number, so the two must never share one.
 */
export const VERIFY_ROUND_BASE = 1000;

/** Whether a finding round number belongs to the verify stage (not to a Codex review). */
export const isVerifyRound = (round: number): boolean => round > VERIFY_ROUND_BASE;

/** The longest finding title (the title line of the UI and the PR table is one line). */
const MAX_TITLE = 160;

/** Why verify does not apply to a head, or the profiles and criteria it tests with. */
export type VerifyPlan =
  | { applies: false; reason: string; configured: boolean }
  | { applies: true; profiles: VerifyProfile[]; criteria: string[] };

export function planVerify(
  config: VerifyConfig,
  changedFiles: readonly string[],
  criteria: readonly string[],
): VerifyPlan {
  if (config.profiles.length === 0) {
    return { applies: false, reason: 'no verify profiles are configured', configured: false };
  }
  const profiles = selectProfiles(config, changedFiles);
  if (profiles.length === 0) {
    return { applies: false, reason: 'no test setup matches this change', configured: true };
  }
  if (criteria.length === 0) {
    return { applies: false, reason: 'the plan has no acceptance criteria', configured: true };
  }
  return { applies: true, profiles, criteria: [...criteria] };
}

/** `git diff --stat`-like text from per-file counts, for the QA agent's prompt. */
export function diffSummary(
  title: string,
  files: readonly { path: string; added: number; deleted: number }[],
): string {
  const lines = files.map((f) => ` ${f.path} | +${f.added} -${f.deleted}`);
  const added = files.reduce((n, f) => n + f.added, 0);
  const deleted = files.reduce((n, f) => n + f.deleted, 0);
  return [
    `Change: ${title}`,
    ...lines,
    ` ${files.length} file${files.length === 1 ? '' : 's'} changed, ${added} insertions(+), ${deleted} deletions(-)`,
  ].join('\n');
}

export function countResults(results: readonly Pick<CriterionResult, 'result'>[]) {
  const n = { pass: 0, fail: 0, unverified: 0 };
  for (const r of results) n[r.result]++;
  return n;
}

/** The finding title for a failed criterion, cut to the title limit. */
export function failureTitle(criterion: string): string {
  const title = `Doesn't work: ${criterion}`;
  return title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1)}…` : title;
}

/** The profile a verify finding was raised for (its body's last line). */
export function findingProfile(body: string): string | undefined {
  return /\nProfile: (.+)$/.exec(body)?.[1];
}

/** One `e2e` P1 finding per failed criterion, ready for `recordFindings` and the fix brief. */
export function verifyFindings(
  results: readonly CriterionResult[],
  profile: string,
  headSha: string,
  idPrefix: string,
): Finding[] {
  const failed = results.filter((r) => r.result === 'fail');
  return failed.map((r, i) => {
    const title = failureTitle(r.criterion);
    const evidence = r.evidence.length > 0 ? `\nEvidence: ${r.evidence.join(', ')}` : '';
    return {
      id: `${idPrefix}_${i + 1}`,
      reviewedSha: headSha,
      severity: 'P1',
      category: 'e2e',
      title,
      body: `${r.note ?? 'The tester saw this not work.'}${evidence}\nProfile: ${profile}`,
      location: null,
      confidence: 'high',
      suggestedFix: null,
      repeatOf: null,
    };
  });
}

interface StageLike {
  kind: string;
  state: string;
  input: unknown;
}

/** Profile names whose `verify` stage succeeded on `head` (all criteria pass or unverified). */
export function verifiedProfiles(stages: readonly StageLike[], head: string): string[] {
  const names: string[] = [];
  for (const s of stages) {
    if (s.kind !== 'verify' || s.state !== 'succeeded') continue;
    const input =
      s.input && typeof s.input === 'object' ? (s.input as Record<string, unknown>) : {};
    if (input.headSha === head && typeof input.profile === 'string') names.push(input.profile);
  }
  return names;
}

/** The latest round's result rows of each profile that were tested on `head`. */
function latestOnHead(rows: readonly VerifyResultRow[], head: string): VerifyResultRow[] {
  const onHead = rows.filter((r) => r.verifiedSha === head);
  const latest = new Map<string, number>();
  for (const r of onHead) latest.set(r.profile, Math.max(latest.get(r.profile) ?? 0, r.round));
  return onHead.filter((r) => r.round === latest.get(r.profile));
}

/**
 * The final review's line about testing: what was tested on `head` and how it went, or why
 * nothing was. Null when it applied but nothing was stored (no database).
 */
export function testedLine(
  rows: readonly VerifyResultRow[],
  head: string,
  plan: VerifyPlan,
): string | null {
  const tested = latestOnHead(rows, head);
  if (tested.length > 0) {
    const n = countResults(tested);
    const parts = [`${n.pass} ${n.pass === 1 ? 'works' : 'work'}`];
    if (n.fail > 0) parts.push(`${n.fail} don't work`);
    if (n.unverified > 0) parts.push(`${n.unverified} couldn't be checked`);
    return `Tested: ${parts.join(', ')}.`;
  }
  if (!plan.applies) return `Not tested: ${notTestedReason(plan)}.`;
  return null;
}

/** Why a head was not tested, in words for a person. */
export function notTestedReason(plan: Extract<VerifyPlan, { applies: false }>): string {
  return plan.configured ? plan.reason : 'this project has no automatic testing set up';
}

/**
 * The PR's "Tested" section input: the latest results on `head`, or why nothing was tested.
 * Undefined when it applied but nothing was stored (no database).
 */
export function testedForPr(
  rows: readonly VerifyResultRow[],
  head: string,
  plan: VerifyPlan,
): PrBodyInput['verify'] {
  const tested = latestOnHead(rows, head);
  if (tested.length > 0) {
    const profiles: { profile: string; results: VerifyResultRow[] }[] = [];
    for (const r of tested) {
      const p = profiles.find((x) => x.profile === r.profile);
      if (p) p.results.push(r);
      else profiles.push({ profile: r.profile, results: [r] });
    }
    return { sha: head, profiles };
  }
  return plan.applies ? undefined : { skipped: notTestedReason(plan) };
}

/** What verify does with `head`: the plan (or why it is skipped) and the files the diff touches. */
export async function verifyPlanFor(
  ctx: Pick<Ctx, 'deps' | 'st' | 'plan' | 'verifyConfig'>,
  head: string,
): Promise<{ plan: VerifyPlan; files: { path: string; added: number; deleted: number }[] }> {
  // Nothing configured: no need to look at the diff.
  if (ctx.verifyConfig.profiles.length === 0) {
    return { plan: planVerify(ctx.verifyConfig, [], ctx.plan.acceptanceCriteria), files: [] };
  }
  const { files } = await ctx.deps.git.diffFiles(ctx.st.worktreePath, ctx.st.baseSha, head);
  return {
    plan: planVerify(
      ctx.verifyConfig,
      files.map((f) => f.path),
      ctx.plan.acceptanceCriteria,
    ),
    files,
  };
}
