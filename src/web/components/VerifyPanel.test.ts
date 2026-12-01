import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { VerifyRound } from '../types';
import { VerifyPanel } from './VerifyPanel';

const round = (n: number, sha: string): VerifyRound => ({
  round: n,
  sha,
  profiles: [
    {
      profile: 'web',
      results: [
        { criterion: 'Page loads', result: 'pass', note: 'looked fine', evidence: [] },
        {
          criterion: 'Button works',
          result: 'fail',
          note: 'nothing happened',
          evidence: [
            { path: 'shot.png', kind: 'image' },
            { path: 'out.log', kind: 'text' },
          ],
        },
        { criterion: 'Mail is sent', result: 'unverified', note: 'no mail server', evidence: [] },
      ],
    },
  ],
});

const html = (rounds: VerifyRound[] | null, head: string | null) =>
  renderToStaticMarkup(
    createElement(VerifyPanel, { runId: 'r20260101-aaaaaa', rounds, headSha: head }),
  );

describe('VerifyPanel', () => {
  it('renders nothing until a round exists', () => {
    expect(html(null, 'h')).toBe('');
    expect(html([], 'h')).toBe('');
  });

  it('shows a badge, criterion and note per result, and links the evidence', () => {
    const out = html([round(1, 'abcdef1234')], 'abcdef1234');
    expect(out).toContain('Testing results');
    expect(out).toContain('data-result="pass">Works<');
    expect(out).toContain('data-result="fail">Doesn&#x27;t work<');
    expect(out).toContain('data-result="unverified">Couldn&#x27;t check<');
    expect(out).toContain('bg-warning-soft text-warning');
    expect(out).toContain('Button works');
    expect(out).toContain('nothing happened');
    expect(out).toContain('Screenshot: shot.png');
    expect(out).toContain('out.log');
    expect(out).toContain('1 works, 1 doesn&#x27;t work, 1 couldn&#x27;t be checked');
    expect(out).not.toContain('earlier version');
    expect(out).not.toContain('<select');
  });

  it('says when the results are for an older version of the change', () => {
    expect(html([round(1, 'abcdef1234')], 'fffffff999')).toContain(
      'Tested an earlier version (abcdef1)',
    );
  });

  it('offers a round selector, latest first, with each round labelled by its commit', () => {
    const out = html([round(2, 'bbbbbbb222'), round(1, 'aaaaaaa111')], 'bbbbbbb222');
    expect(out).toContain('<select');
    expect(out.indexOf('Round 2 · bbbbbbb')).toBeLessThan(out.indexOf('Round 1 · aaaaaaa'));
    expect(out).toContain('(latest)');
  });
});
