import { describe, expect, it } from 'vitest';
import { expandPlaceholders } from './placeholders.js';

const vars = {
  port: '4000',
  secret: 's3',
  tmpDir: '/t',
  databaseUrl: 'postgres://x',
  worktree: '/w',
  url: 'http://127.0.0.1:4000',
};

describe('expandPlaceholders', () => {
  it('expands every name', () => {
    expect(
      expandPlaceholders('{port} {secret} {tmpDir} {databaseUrl} {worktree} {url} {port}', vars),
    ).toBe('4000 s3 /t postgres://x /w http://127.0.0.1:4000 4000');
  });

  it('throws on an unknown name, including one the profile has no value for', () => {
    expect(() => expandPlaceholders('{prot}', vars)).toThrow('{prot}');
    expect(() => expandPlaceholders('{databaseUrl}', { port: '1' })).toThrow('{databaseUrl}');
  });

  it('leaves shell ${NAME} alone, known or not', () => {
    expect(expandPlaceholders('echo ${PORT} ${DATABASE_URL} {port}', vars)).toBe(
      'echo ${PORT} ${DATABASE_URL} 4000',
    );
  });

  it('treats {{ as a literal brace and leaves other braces alone', () => {
    expect(expandPlaceholders('{{port} {port}', vars)).toBe('{port} 4000');
    expect(expandPlaceholders('echo \'{"a":1}\'; { true; }', vars)).toBe(
      'echo \'{"a":1}\'; { true; }',
    );
  });
});
