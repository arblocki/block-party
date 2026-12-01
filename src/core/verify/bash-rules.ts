/**
 * Characters that make a shell command more than one command, redirect it, or substitute into it.
 * Claude Code splits compound commands before matching permission rules, so an exact rule that
 * contains them would not mean what it says. `*` is a wildcard in a rule, and `(` `)` are its
 * delimiters.
 */
const UNSAFE = /[;&|<>`*()\n\r]|\$\(/;

/** Why `cmd` cannot be allowed as one exact Bash rule, or null when it can. */
export function unsafeBashCommand(cmd: string): string | null {
  if (cmd.trim() === '') return 'is empty';
  const m = UNSAFE.exec(cmd);
  if (!m) return null;
  const shown = m[0] === '\n' || m[0] === '\r' ? 'a line break' : `\`${m[0]}\``;
  return `contains ${shown}, so it cannot be allowed as one exact command (use a single plain command, or put the steps in a script file and list that)`;
}
