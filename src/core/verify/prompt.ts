import { z } from 'zod';
import { VerifyReportSchema } from './results.js';

export interface QaPromptInput {
  criteria: readonly string[];
  /** Driver hints in profile order. */
  hints: readonly { name: string; hint: string }[];
  profileName: string;
  envUrl: string | null;
  envStart: string | null;
  diffSummary: string;
  planPath: string | null;
  worktree: string;
  evidenceDir: string;
  reportPath: string;
}

/** The JSON Schema of `verify.json`, as given to the agent. */
export function verifyReportJsonSchema(): unknown {
  return z.toJSONSchema(VerifyReportSchema, { io: 'input' });
}

export function buildQaPrompt(i: QaPromptInput): string {
  const lines: string[] = [];
  lines.push(
    '# Test a change you did not write',
    '',
    'You are an independent tester. Someone else changed this project and is not available: ' +
      'you cannot ask them anything. Your job is to find out, by using the running ' +
      'application, whether each acceptance criterion below actually holds. Do not modify the ' +
      "project's files.",
    '',
    '## The environment',
    '',
    `Profile: \`${i.profileName}\`. Project checkout (read-only for you): \`${i.worktree}\`.`,
    i.envUrl
      ? `The application is running at ${i.envUrl}.`
      : 'The application has no URL; use the tools below to reach it.',
    i.envStart
      ? `It was started with: \`${i.envStart}\`.`
      : 'It was not started by block-party; it is already available to the tools below.',
    '',
    '## What changed',
    '',
    i.diffSummary.trim() || '(no summary available)',
    '',
    i.planPath
      ? `The plan the change followed is at \`${i.planPath}\`; read it if a criterion is unclear.`
      : 'There is no plan file for this change.',
    '',
    '## Acceptance criteria',
    '',
    ...i.criteria.map((c, n) => `${n + 1}. ${c}`),
    '',
    '## Your tools',
    '',
  );
  if (i.hints.length === 0) lines.push('(none)', '');
  else {
    lines.push(
      'Prefer the first tool that can observe a criterion; fall back to the next only when it cannot.',
      '',
    );
    i.hints.forEach((h, n) => lines.push(`${n + 1}. **${h.name}**: ${h.hint.trim()}`, ''));
  }
  lines.push(
    '## How to work',
    '',
    'For each criterion: write a short test plan, run it, save evidence (screenshots, ' +
      `transcripts, output) as files under \`${i.evidenceDir}\`, and record one result:`,
    '',
    '- `pass`: you observed the criterion hold.',
    '- `fail`: you observed it not hold; say what you saw.',
    '- `unverified`: you could not observe it; say why.',
    '',
    'Never mark `pass` without having observed it yourself. When in doubt, use `unverified`.',
    '',
    '## The report',
    '',
    `When done, write \`${i.reportPath}\` as JSON matching this JSON Schema. Copy each ` +
      'criterion verbatim into `criterion`. List evidence as paths relative to the evidence ' +
      'directory (for example `shot-1.png`).',
    '',
    '```json',
    JSON.stringify(verifyReportJsonSchema(), null, 2),
    '```',
    '',
  );
  return lines.join('\n');
}
