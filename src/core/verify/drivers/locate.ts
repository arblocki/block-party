import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/**
 * The command line that starts a driver process (src/verify-drivers/<name>.ts): the compiled
 * file in `dist/verify-drivers/`, or the source under `node --import tsx` when running from `src/`.
 */
export function driverProcessCommand(name: string): { command: string; args: string[] } {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../../../verify-drivers');
  const dist = join(root, `${name}.js`);
  if (existsSync(dist)) return { command: process.execPath, args: [dist] };
  const tsx = createRequire(import.meta.url).resolve('tsx');
  return { command: process.execPath, args: ['--import', tsx, join(root, `${name}.ts`)] };
}
