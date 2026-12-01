import { describe, expect, it } from 'vitest';
import type { VerifyRound } from '../types';
import {
  countsLine,
  earlierVersionNote,
  evidenceName,
  evidenceUrl,
  RESULT_BADGE,
  roundCounts,
  roundLabel,
} from './verify';

const round: VerifyRound = {
  round: 2,
  sha: 'abcdef1234567890',
  profiles: [
    {
      profile: 'web',
      results: [
        { criterion: 'a', result: 'pass', note: null, evidence: [] },
        { criterion: 'b', result: 'fail', note: 'broken', evidence: [] },
        { criterion: 'c', result: 'unverified', note: null, evidence: [] },
        { criterion: 'd', result: 'pass', note: null, evidence: [] },
      ],
    },
  ],
};

describe('verify view helpers', () => {
  it('names the three results in plain words and never makes unchecked green', () => {
    expect(RESULT_BADGE.pass).toEqual({ label: 'Works', tone: 'success' });
    expect(RESULT_BADGE.fail).toEqual({ label: "Doesn't work", tone: 'error' });
    expect(RESULT_BADGE.unverified).toEqual({ label: "Couldn't check", tone: 'warning' });
  });

  it('labels a round with its short commit', () => {
    expect(roundLabel(round)).toBe('Round 2 · abcdef1');
  });

  it('notes results for an older head, and nothing when the head matches or is unknown', () => {
    expect(earlierVersionNote('abcdef1234', 'fffffff000')).toBe(
      'Tested an earlier version (abcdef1)',
    );
    expect(earlierVersionNote('abcdef1234', 'abcdef1234')).toBeNull();
    expect(earlierVersionNote('abcdef1234', null)).toBeNull();
  });

  it('counts and words a round', () => {
    expect(roundCounts(round)).toEqual({ pass: 2, fail: 1, unverified: 1 });
    expect(countsLine(roundCounts(round))).toBe("2 work, 1 doesn't work, 1 couldn't be checked");
    expect(countsLine({ pass: 3, fail: 2, unverified: 0 })).toBe("3 work, 2 don't work");
    expect(countsLine({ pass: 1, fail: 0, unverified: 0 })).toBe('1 works');
  });

  it('builds the evidence URL with the path encoded', () => {
    expect(evidenceUrl('r1', 2, 'web', 'shots/a b.png')).toBe(
      '/api/runs/r1/verify/evidence?round=2&profile=web&path=shots%2Fa+b.png',
    );
    expect(evidenceName('shots/a b.png')).toBe('a b.png');
    expect(evidenceName('mcp-transcript.jsonl#L12')).toBe('mcp-transcript.jsonl (line 12)');
    expect(evidenceUrl('r1', 2, 'web', 'mcp-transcript.jsonl#L12')).toBe(
      '/api/runs/r1/verify/evidence?round=2&profile=web&path=mcp-transcript.jsonl',
    );
  });
});
