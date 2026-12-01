import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { join, resolve, sep } from 'node:path';
import { agentEnv } from '../agents/env.js';
import type { VerifyProfile } from './config.js';
import { expandPlaceholders } from './placeholders.js';

export interface DatabaseHandle {
  url: string;
  stop(): Promise<void>;
}
export interface DatabaseProvider {
  create(opts: { runId: string; image: string; signal?: AbortSignal }): Promise<DatabaseHandle>;
}

export interface EnvironmentHandle {
  profile: VerifyProfile;
  /** The placeholder values: port, secret, tmpDir, worktree, and url / databaseUrl when set. */
  vars: Record<string, string>;
  /** The expanded `environment.url`. */
  url: string | null;
  /** Combined stdout and stderr of `start`. */
  logPath: string;
  /**
   * Resolves when the started process exits (a crash after ready, or the end of `stop`);
   * never rejects. Stays pending when the profile has no `start`.
   */
  exited: Promise<{ code: number | null; signal: string | null }>;
  /** Idempotent and safe to call concurrently. */
  stop(): Promise<void>;
}

export class EnvironmentError extends Error {
  readonly logTail: string;
  readonly logPath: string;
  constructor(message: string, logTail: string, logPath: string) {
    super(message);
    this.name = 'EnvironmentError';
    this.logTail = logTail;
    this.logPath = logPath;
  }
}

export interface StartEnvironmentOptions {
  runId: string;
  profile: VerifyProfile;
  worktree: string;
  /** `<runDir>/verify/round-N/<profile>` */
  dir: string;
  baseEnv?: NodeJS.ProcessEnv;
  database?: DatabaseProvider;
  signal?: AbortSignal;
  /** Time between SIGTERM and SIGKILL of the process group (default 5000; tests shorten it). */
  killGraceMs?: number;
}

const LOG_TAIL_LINES = 60;
const PID_FILE = 'env.pid';
const POLL_MS = 100;
const QUIET_START_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolvePort(port));
    });
  });
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signalGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    // the group is already gone
  }
}

async function waitGroupGone(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (groupAlive(pid)) {
    if (Date.now() >= end) return false;
    await sleep(20);
  }
  return true;
}

function tcpOpen(port: number): Promise<boolean> {
  return new Promise((r) => {
    const s = connect({ port, host: '127.0.0.1' });
    s.once('connect', () => {
      s.destroy();
      r(true);
    });
    s.once('error', () => {
      s.destroy();
      r(false);
    });
  });
}

async function httpOpen(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: 'manual' });
    await res.body?.cancel();
    return res.status < 500;
  } catch {
    return false;
  }
}

function tailOf(logPath: string): string {
  try {
    return readFileSync(logPath, 'utf8')
      .replace(/\n$/, '')
      .split('\n')
      .slice(-LOG_TAIL_LINES)
      .join('\n');
  } catch {
    return '';
  }
}

/** Explicit run values shared by the app, QA shell commands and inherited driver processes. */
export function verificationEnv(
  profile: VerifyProfile,
  vars: Record<string, string>,
): NodeJS.ProcessEnv {
  return {
    ...(vars.port ? { PORT: vars.port } : {}),
    ...(vars.databaseUrl ? { DATABASE_URL: vars.databaseUrl } : {}),
    ...Object.fromEntries(
      Object.entries(profile.environment.env ?? {}).map(([k, v]) => [
        k,
        expandPlaceholders(v, vars),
      ]),
    ),
  };
}

export async function startEnvironment(o: StartEnvironmentOptions): Promise<EnvironmentHandle> {
  const { profile, signal } = o;
  const env = profile.environment;
  const grace = o.killGraceMs ?? 5000;
  mkdirSync(o.dir, { recursive: true });
  const logPath = join(o.dir, 'environment.log');
  const pidFile = join(o.dir, PID_FILE);
  writeFileSync(logPath, '');
  signal?.throwIfAborted();

  let db: DatabaseHandle | null = null;
  let pid: number | null = null;
  let exited: EnvironmentHandle['exited'] = new Promise(() => {});
  let stopping: Promise<void> | null = null;

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      try {
        if (pid !== null && groupAlive(pid)) {
          signalGroup(pid, 'SIGTERM');
          if (!(await waitGroupGone(pid, grace))) {
            signalGroup(pid, 'SIGKILL');
            await waitGroupGone(pid, 5000);
          }
        }
        rmSync(pidFile, { force: true });
      } finally {
        await db?.stop();
      }
    })();
    return stopping;
  };

  const fail = async (err: unknown): Promise<never> => {
    await stop().catch(() => {});
    throw err;
  };

  try {
    const cwd = env.cwd ? resolve(o.worktree, env.cwd) : o.worktree;
    if (cwd !== resolve(o.worktree) && !cwd.startsWith(resolve(o.worktree) + sep)) {
      throw new EnvironmentError(`environment.cwd leaves the worktree: ${env.cwd}`, '', logPath);
    }
    const tmpDir = join(o.dir, 'tmp');
    rmSync(tmpDir, { recursive: true, force: true });
    mkdirSync(tmpDir, { recursive: true });
    const vars: Record<string, string> = {
      port: String(await freePort()),
      secret: randomBytes(32).toString('base64url'),
      tmpDir,
      worktree: o.worktree,
    };

    if (profile.environment.database) {
      if (!o.database) {
        throw new EnvironmentError(
          'The profile needs a database but none is available',
          '',
          logPath,
        );
      }
      try {
        db = await o.database.create({
          runId: o.runId,
          image: profile.environment.database.image,
          signal,
        });
      } catch (err) {
        if (signal?.aborted) throw signal.reason;
        throw new EnvironmentError(
          `The database did not start: ${(err as Error).message}`,
          '',
          logPath,
        );
      }
      vars.databaseUrl = db.url;
    }
    signal?.throwIfAborted();

    const url = env.url ? expandPlaceholders(env.url, vars) : null;
    if (url) vars.url = url;
    const childEnv: NodeJS.ProcessEnv = {
      ...(o.baseEnv ?? agentEnv(process.env)),
      ...verificationEnv(profile, vars),
    };
    const readyHttp =
      env.ready && 'http' in env.ready ? expandPlaceholders(env.ready.http, vars) : null;

    const handle: EnvironmentHandle = { profile, vars, url, logPath, exited, stop };

    if (env.start) {
      const start = expandPlaceholders(env.start, vars);
      const child = spawn('sh', ['-c', start], {
        cwd,
        env: childEnv,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      pid = child.pid ?? null;
      if (pid !== null) writeFileSync(pidFile, String(pid));
      const lineWatchers = new Set<(line: string) => void>();
      // One line buffer per stream, so interleaved chunks never mix. The unterminated tail is
      // tested too: a prompt such as "ready> " has no newline.
      const onData = (): ((chunk: Buffer) => void) => {
        let buf = '';
        return (chunk) => {
          appendFileSync(logPath, chunk);
          buf += chunk.toString('utf8');
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const l of [...lines, buf]) {
            const line = l.replace(/\r/g, '');
            for (const w of lineWatchers) w(line);
          }
        };
      };
      child.stdout.on('data', onData());
      child.stderr.on('data', onData());
      let exitedNow!: () => void;
      const earlyExit = new Promise<void>((r) => {
        exitedNow = r;
      });
      exited = new Promise((res) => {
        child.once('exit', (code, sig) => {
          exitedNow();
          // let the last output chunks reach the log before callers read it
          setTimeout(() => res({ code, signal: sig }), 50);
        });
        child.once('error', (err) => {
          appendFileSync(logPath, `${err.message}\n`);
          exitedNow();
          res({ code: null, signal: null });
        });
      });
      handle.exited = exited;

      await waitReady({
        profile,
        port: Number(vars.port),
        readyHttp,
        earlyExit,
        lineWatchers,
        signal,
        logPath,
        timeoutMs: env.timeoutMs,
      });
    } else if (env.ready) {
      await waitReady({
        profile,
        port: Number(vars.port),
        readyHttp,
        earlyExit: null,
        lineWatchers: new Set(),
        signal,
        logPath,
        timeoutMs: env.timeoutMs,
      });
    }
    return handle;
  } catch (err) {
    return fail(err);
  }
}

interface WaitReadyOptions {
  profile: VerifyProfile;
  port: number;
  readyHttp: string | null;
  /** Settles the moment the process exits (no delay), so a dead process is never "ready". */
  earlyExit: Promise<void> | null;
  lineWatchers: Set<(line: string) => void>;
  signal: AbortSignal | undefined;
  logPath: string;
  timeoutMs: number;
}

async function waitReady(w: WaitReadyOptions): Promise<void> {
  const ready = w.profile.environment.ready;
  const hasProcess = w.earlyExit !== null;
  const stopWaiting = new AbortController();
  const done = stopWaiting.signal;

  const settled = (reason: 'ready' | 'exit' | 'timeout' | 'abort'): void => {
    result(reason);
  };
  let result: (r: 'ready' | 'exit' | 'timeout' | 'abort') => void = () => {};
  const outcome = new Promise<'ready' | 'exit' | 'timeout' | 'abort'>((r) => {
    result = r;
  });

  const timer = setTimeout(() => settled('timeout'), w.timeoutMs);
  const onAbort = (): void => settled('abort');
  w.signal?.addEventListener('abort', onAbort, { once: true });
  if (w.signal?.aborted) settled('abort');
  void w.earlyExit?.then(() => settled('exit'));

  if (ready && 'log' in ready) {
    let re: RegExp;
    try {
      re = new RegExp(ready.log);
    } catch (err) {
      clearTimeout(timer);
      w.signal?.removeEventListener('abort', onAbort);
      throw new EnvironmentError(
        `ready.log is not a valid regular expression: ${(err as Error).message}`,
        '',
        w.logPath,
      );
    }
    w.lineWatchers.add((line) => {
      if (re.test(line)) settled('ready');
    });
  } else if (ready) {
    const probe = 'tcp' in ready ? () => tcpOpen(w.port) : () => httpOpen(w.readyHttp!);
    void (async () => {
      while (!done.aborted) {
        if (await probe()) return settled('ready');
        await sleep(POLL_MS);
      }
    })();
  } else if (hasProcess) {
    setTimeout(() => settled('ready'), QUIET_START_MS).unref();
  } else {
    settled('ready');
  }

  const reason = await outcome;
  clearTimeout(timer);
  w.signal?.removeEventListener('abort', onAbort);
  stopWaiting.abort();
  if (reason === 'ready') return;
  if (reason === 'abort') throw w.signal!.reason;
  const what = ready
    ? 'log' in ready
      ? `the log line /${ready.log}/`
      : 'http' in ready
        ? `${w.readyHttp} to answer`
        : `port ${w.port} to accept connections`
    : 'the process to stay up';
  const message =
    reason === 'exit'
      ? `The environment exited before it was ready (waiting for ${what})`
      : `The environment was not ready after ${w.timeoutMs} ms (waiting for ${what})`;
  if (reason === 'exit') await sleep(60); // the last output chunks may still be in flight
  throw new EnvironmentError(message, tailOf(w.logPath), w.logPath);
}

export async function withEnvironment<T>(
  o: StartEnvironmentOptions,
  fn: (h: EnvironmentHandle) => Promise<T>,
  /** Starts the environment (tests inject a fake; the lifecycle around it is the real one). */
  start: (o: StartEnvironmentOptions) => Promise<EnvironmentHandle> = startEnvironment,
): Promise<T> {
  const h = await start(o);
  let result: T;
  try {
    result = await fn(h);
  } catch (err) {
    // keep the callback's error; the stop failure goes to the log
    await h.stop().catch((e: Error) => {
      appendFileSync(h.logPath, `\nstop failed: ${e.message}\n`);
    });
    throw err;
  }
  await h.stop();
  return result;
}

/**
 * Kills the process group an earlier block-party server left behind (its `env.pid` file in
 * `dir`): SIGTERM, then SIGKILL after a grace period. Returns true when a group was alive.
 * The file is removed either way.
 */
export async function killStaleEnvironment(dir: string, killGraceMs = 5000): Promise<boolean> {
  const file = join(dir, PID_FILE);
  let pid: number;
  try {
    pid = Number(readFileSync(file, 'utf8').trim());
  } catch {
    return false;
  }
  let killed = false;
  if (Number.isInteger(pid) && pid > 1 && groupAlive(pid)) {
    killed = true;
    signalGroup(pid, 'SIGTERM');
    if (!(await waitGroupGone(pid, killGraceMs))) {
      signalGroup(pid, 'SIGKILL');
      await waitGroupGone(pid, 5000);
    }
  }
  rmSync(file, { force: true });
  return killed;
}
