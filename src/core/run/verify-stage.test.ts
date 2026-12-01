import { describe, expect, it } from 'vitest';
import { FindingSchema } from '../reviewer/findings.js';
import { planVerify, testedForPr, testedLine, verifyFindings } from './verify-stage.js';
import { resolveVerifyConfig } from '../verify/config.js';

describe('verifyFindings', () => {
  it('makes one valid e2e P1 finding per failed criterion, truncating long titles', () => {
    const long = 'x'.repeat(400);
    const out = verifyFindings(
      [
        { criterion: 'Works', result: 'pass', evidence: [], note: null },
        { criterion: long, result: 'fail', evidence: ['a.png', 'b.png'], note: 'Blank page' },
        { criterion: 'Other', result: 'fail', evidence: [], note: null },
      ],
      'web',
      'a'.repeat(40),
      'e2e_web',
    );
    expect(out.map((f) => f.id)).toEqual(['e2e_web_1', 'e2e_web_2']);
    for (const f of out) expect(FindingSchema.safeParse(f).success).toBe(true);
    expect(out[0]!.title.length).toBeLessThanOrEqual(160);
    expect(out[0]).toMatchObject({ severity: 'P1', category: 'e2e', location: null });
    expect(out[0]!.body).toBe('Blank page\nEvidence: a.png, b.png\nProfile: web');
  });
});

describe('planVerify and testedLine', () => {
  const config = resolveVerifyConfig({
    profiles: [{ name: 'web', when: ['src/**'], drivers: ['shell'], commands: { a: 'true' } }],
  });

  it('explains why verify does not apply', () => {
    expect(planVerify(resolveVerifyConfig(undefined), ['a.ts'], ['c'])).toMatchObject({
      applies: false,
      configured: false,
    });
    expect(planVerify(config, ['docs/a.md'], ['c'])).toMatchObject({
      applies: false,
      reason: 'no test setup matches this change',
    });
    expect(planVerify(config, ['src/a.ts'], [])).toMatchObject({
      applies: false,
      reason: 'the plan has no acceptance criteria',
    });
    expect(planVerify(config, ['src/a.ts'], ['c'])).toMatchObject({ applies: true });
  });

  it('counts only the latest round of each profile on the head', () => {
    const row = (round: number, result: 'pass' | 'fail' | 'unverified', sha = 'h') => ({
      runId: 'r',
      stageId: 1,
      round,
      verifiedSha: sha,
      profile: 'web',
      position: 0,
      criterion: 'c',
      result,
      evidence: [],
      note: null,
    });
    const plan = planVerify(config, ['src/a.ts'], ['c']);
    expect(
      testedLine([row(1, 'fail', 'old'), row(2, 'pass'), row(2, 'unverified')], 'h', plan),
    ).toBe("Tested: 1 works, 1 couldn't be checked.");
    expect(testedLine([row(1, 'fail')], 'h', plan)).toBe("Tested: 0 work, 1 don't work.");
    expect(testedLine([], 'h', plan)).toBeNull();
  });

  it('gives the PR the latest results on the head, or why nothing was tested', () => {
    const row = (profile: string, round: number, result: 'pass' | 'fail', sha = 'h') => ({
      runId: 'r',
      stageId: 1,
      round,
      verifiedSha: sha,
      profile,
      position: 0,
      criterion: 'c',
      result,
      evidence: [],
      note: null,
    });
    const plan = planVerify(config, ['src/a.ts'], ['c']);
    const out = testedForPr(
      [
        row('web', 1, 'fail'),
        row('web', 2, 'pass'),
        row('api', 2, 'pass'),
        row('web', 3, 'pass', 'x'),
      ],
      'h',
      plan,
    );
    expect(out).toMatchObject({ sha: 'h' });
    expect(
      (out as { profiles: { profile: string; results: { result: string }[] }[] }).profiles,
    ).toEqual([
      expect.objectContaining({
        profile: 'web',
        results: [expect.objectContaining({ result: 'pass' })],
      }),
      expect.objectContaining({ profile: 'api' }),
    ]);
    expect(testedForPr([], 'h', plan)).toBeUndefined();
    expect(testedForPr([], 'h', planVerify(config, ['docs/a.md'], ['c']))).toEqual({
      skipped: 'no test setup matches this change',
    });
    expect(testedForPr([], 'h', planVerify(resolveVerifyConfig(undefined), [], ['c']))).toEqual({
      skipped: 'this project has no automatic testing set up',
    });
  });
});
