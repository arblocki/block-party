import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeResults } from './results.js';

let root: string;
let ev: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bp-results-'));
  ev = join(root, 'evidence');
  mkdirSync(ev);
  mkdirSync(join(ev, 'subdir'));
  writeFileSync(join(ev, 'a.png'), 'x');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rep = (criteria: unknown[]) => ({ summary: 'S', criteria });

describe('normalizeResults', () => {
  it('matches exactly and fuzzily, using the plan text, in plan order', () => {
    const out = normalizeResults(
      rep([
        { criterion: 'second thing works.', result: 'fail', note: 'broke' },
        { criterion: '`First` thing works', result: 'pass', evidence: ['a.png'] },
      ]),
      ['First thing works', 'Second thing works'],
      ev,
    );
    expect(out.summary).toBe('S');
    expect(out.results).toEqual([
      { criterion: 'First thing works', result: 'pass', evidence: ['a.png'], note: null },
      { criterion: 'Second thing works', result: 'fail', evidence: [], note: 'broke' },
    ]);
    expect(out.problems).toEqual([]);
  });

  it('marks a missing criterion unverified and notes an extra one', () => {
    const out = normalizeResults(
      rep([
        { criterion: 'Something else entirely unrelated', result: 'pass', evidence: ['a.png'] },
      ]),
      ['Only criterion here'],
      ev,
    );
    expect(out.results).toEqual([
      {
        criterion: 'Only criterion here',
        result: 'unverified',
        evidence: [],
        note: 'The tester did not report on this.',
      },
    ]);
    expect(out.problems.join('\n')).toContain('not in the plan');
  });

  it('makes everything unverified for an invalid or missing report', () => {
    for (const bad of [undefined, null, { summary: 1 }, 'text']) {
      const out = normalizeResults(bad, ['A', 'B'], ev);
      expect(out.results.map((r) => r.result)).toEqual(['unverified', 'unverified']);
      expect(out.problems).toHaveLength(1);
    }
  });

  it('drops unsafe evidence and says so', () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'f.txt'), 'x');
    symlinkSync(join(outside, 'f.txt'), join(ev, 'link.txt'));
    symlinkSync(outside, join(ev, 'linkdir'));
    writeFileSync(join(root, 'secret'), 'x');
    const out = normalizeResults(
      rep([
        {
          criterion: 'A',
          result: 'fail',
          evidence: [
            '../secret',
            join(root, 'secret'),
            'missing.png',
            'link.txt',
            'linkdir/f.txt',
            'subdir',
            'a.png',
            'a.png',
          ],
        },
      ]),
      ['A'],
      ev,
    );
    expect(out.results[0]!.evidence).toEqual(['a.png']);
    expect(out.problems).toHaveLength(6);
  });

  it('keeps a #fragment on evidence that exists, and drops it when the file does not', () => {
    const out = normalizeResults(
      rep([
        {
          criterion: 'A',
          result: 'pass',
          evidence: ['a.png#L12', 'gone.jsonl#L3', 'a.png#frag', 'a.png#L1-L3'],
        },
      ]),
      ['A'],
      ev,
    );
    expect(out.results[0]!.evidence).toEqual(['a.png#L12', 'a.png#L1-L3']);
    expect(out.problems).toHaveLength(2);
  });

  it('keeps a pass without evidence but notes it', () => {
    const out = normalizeResults(rep([{ criterion: 'A', result: 'pass' }]), ['A'], ev);
    expect(out.results[0]!.result).toBe('pass');
    expect(out.problems.join()).toContain('no evidence');
  });
});
