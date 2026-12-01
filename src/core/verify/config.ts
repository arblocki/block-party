import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { unsafeBashCommand } from './bash-rules.js';
import { matchGlob } from '../risk/glob.js';
import { REPO_CONFIG_FILES } from '../risk/repo-config.js';

const DRIVERS = ['browser', 'mcp-client', 'sql', 'shell'] as const;

const ReadySchema = z.union([
  z.strictObject({
    log: z
      .string()
      .min(1)
      .refine((r) => {
        try {
          new RegExp(r);
          return true;
        } catch {
          return false;
        }
      }, 'is not a valid regular expression'),
  }),
  z.strictObject({ http: z.string().min(1) }),
  z.strictObject({ tcp: z.literal(true) }),
]);

const EnvironmentSchema = z.strictObject({
  start: z.string().min(1).optional(),
  cwd: z
    .string()
    .min(1)
    .refine(
      (p) => !isAbsolute(p) && !p.split(/[\\/]/).includes('..'),
      'must be relative and stay inside the worktree',
    )
    .optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().min(1).optional(),
  ready: ReadySchema.optional(),
  timeoutMs: z.number().int().positive().default(120_000),
  database: z
    .strictObject({
      engine: z.literal('postgres'),
      image: z
        .string()
        .regex(/^[a-z0-9][\w./:@-]*$/i, 'is not a valid image name')
        .default('postgres:16-alpine'),
    })
    .optional(),
});

const McpServerSchema = z.strictObject({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});

const ProfileSchema = z
  .strictObject({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'must be lowercase letters, digits and dashes'),
    when: z.array(z.string().min(1)).min(1),
    environment: EnvironmentSchema.prefault({}),
    drivers: z.array(z.enum(DRIVERS)).min(1),
    mcpServer: McpServerSchema.optional(),
    commands: z.record(z.string(), z.string().min(1)).default({}),
  })
  .superRefine((p, ctx) => {
    if (p.drivers.includes('mcp-client') && !p.mcpServer) {
      ctx.addIssue({
        code: 'custom',
        path: ['mcpServer'],
        message: 'is required when drivers include mcp-client',
      });
    }
    if (p.drivers.includes('shell') && Object.keys(p.commands).length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['commands'],
        message: 'must not be empty when drivers include shell',
      });
    }
    if (p.drivers.includes('shell')) {
      for (const [name, cmd] of Object.entries(p.commands)) {
        const bad = unsafeBashCommand(cmd);
        if (bad) ctx.addIssue({ code: 'custom', path: ['commands', name], message: bad });
      }
    }
    if (p.drivers.includes('sql') && !p.environment.database) {
      ctx.addIssue({
        code: 'custom',
        path: ['environment', 'database'],
        message: 'is required when drivers include sql',
      });
    }
  });

export const VerifyConfigSchema = z
  .strictObject({
    profiles: z.array(ProfileSchema).default([]),
    maxVerifyRounds: z.number().int().min(0).default(2),
    model: z.string().min(1).default('sonnet'),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .default(30 * 60 * 1000),
  })
  .superRefine((c, ctx) => {
    const seen = new Set<string>();
    c.profiles.forEach((p, i) => {
      if (seen.has(p.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['profiles', i, 'name'],
          message: `duplicate profile name "${p.name}"`,
        });
      }
      seen.add(p.name);
    });
  });

export type VerifyConfig = z.infer<typeof VerifyConfigSchema>;
export type VerifyProfile = VerifyConfig['profiles'][number];

/** The raw top-level `verify:` section of the repo's `.block-party.yaml` (undefined when absent). */
export function readVerifySection(repoDir: string): unknown {
  for (const file of REPO_CONFIG_FILES) {
    let text: string;
    try {
      text = readFileSync(join(repoDir, file), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new Error(`Could not read ${file}: ${(err as Error).message}`, { cause: err });
    }
    let raw: unknown;
    try {
      raw = parseYaml(text);
    } catch (err) {
      throw new Error(`${file}: invalid YAML: ${(err as Error).message.split('\n')[0]}`, {
        cause: err,
      });
    }
    return typeof raw === 'object' && raw !== null
      ? (raw as { verify?: unknown }).verify
      : undefined;
  }
  return undefined;
}

/** Parses the `verify:` section (defaults fill gaps); throws an error that names the bad field. */
export function resolveVerifyConfig(section: unknown): VerifyConfig {
  const parsed = VerifyConfigSchema.safeParse(section ?? {});
  if (!parsed.success) {
    throw new Error(
      `Invalid verify: config: ${parsed.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

export function loadVerifyConfig(repoDir: string): VerifyConfig {
  return resolveVerifyConfig(readVerifySection(repoDir));
}

/** Profiles with at least one `when` glob matching at least one changed file, in file order. */
export function selectProfiles(
  config: VerifyConfig,
  changedFiles: readonly string[],
): VerifyProfile[] {
  return config.profiles.filter((p) => changedFiles.some((f) => matchGlob(p.when, f)));
}
