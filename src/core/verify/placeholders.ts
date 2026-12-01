/**
 * Replaces `{name}` with `vars[name]`. An unknown name throws, so a typo fails loudly.
 * `{{` is a literal `{`. `${NAME}` is shell syntax and is left alone. Braces that are not a `{name}` (shell blocks, JSON) pass through.
 */
export function expandPlaceholders(text: string, vars: Record<string, string>): string {
  return text.replace(
    /\{\{|(?<!\$)\{([A-Za-z][A-Za-z0-9]*)\}/g,
    (match, name: string | undefined) => {
      if (name === undefined) return '{';
      if (!Object.hasOwn(vars, name)) {
        throw new Error(
          `Unknown placeholder {${name}} (known: ${Object.keys(vars)
            .map((k) => `{${k}}`)
            .join(', ')})`,
        );
      }
      return vars[name]!;
    },
  );
}
