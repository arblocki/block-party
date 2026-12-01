import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const VERIFY_PROCESS_FILES = ['qa-process.json', 'mcp-target-process.json'] as const;
interface ProcessRecord {
  pid: number;
  identity: string;
  marker?: string;
}

function ps(pid: number, field: string): string {
  return execFileSync('ps', ['-o', `${field}=`, '-p', String(pid)], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 1000,
    env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
  }).trim();
}

/** The OS start identity, hashed so metadata never stores command-line credentials. */
function identity(pid: number): string {
  const started = ps(pid, 'lstart');
  if (!started) throw new Error(`No start identity for process ${pid}`);
  return createHash('sha256').update(started).digest('hex');
}

function read(file: string): ProcessRecord | null {
  try {
    const r = JSON.parse(readFileSync(file, 'utf8')) as ProcessRecord;
    return Number.isInteger(r.pid) && r.pid > 1 && typeof r.identity === 'string' ? r : null;
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    /* already gone */
  }
}
async function gone(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (alive(pid)) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}
function removeOwn(file: string, record: ProcessRecord): void {
  const current = read(file);
  if (current?.pid === record.pid && current.identity === record.identity)
    rmSync(file, { force: true });
}

/** Records an owned group and returns its normal teardown; only call for a real spawned pid. */
export function trackVerifyProcess(
  file: string,
  pid: number,
  marker?: string,
): () => Promise<void> {
  let record: ProcessRecord;
  try {
    record = { pid, identity: identity(pid), ...(marker ? { marker } : {}) };
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(record));
  } catch (e) {
    signal(pid, 'SIGKILL');
    throw e;
  }
  return async () => {
    // This closure owns this freshly launched group, even after its leader has exited.
    signal(pid, 'SIGKILL');
    if (await gone(pid, 2000)) removeOwn(file, record);
  };
}

/** Reclaims a dead owner's group only if its persisted OS identity still matches. */
export async function killTrackedVerifyProcess(file: string): Promise<boolean> {
  const record = read(file);
  let matches = false;
  if (record && record.pid !== process.pid) {
    try {
      matches =
        identity(record.pid) === record.identity &&
        (!record.marker || ps(record.pid, 'command').includes(record.marker));
    } catch {
      /* the leader is already gone */
    }
  }
  if (!record || !matches) {
    rmSync(file, { force: true });
    return false;
  }
  signal(record.pid, 'SIGTERM');
  if (!(await gone(record.pid, 750))) {
    signal(record.pid, 'SIGKILL');
    await gone(record.pid, 2000);
  }
  if (!alive(record.pid)) removeOwn(file, record);
  return true;
}
