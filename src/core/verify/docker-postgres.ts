import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { DatabaseHandle, DatabaseProvider } from './environment.js';

/** Runs a command and resolves with its stdout; rejects with the stderr text on a failure. */
export type CommandRunner = (
  cmd: string,
  args: string[],
  opts?: { env?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number },
) => Promise<string>;

export const VERIFY_LABEL = 'block-party.verify';
export const RUN_LABEL = 'block-party.run';
/** The pid of the block-party process that created the container (a sweep keeps live owners'). */
export const PID_LABEL = 'block-party.pid';

export const DOCKER_DOWN = "Docker isn't running; the database test needs it.";
const READY_TIMEOUT_MS = 60_000;
const POLL_MS = 500;
const CALL_TIMEOUT_MS = 10_000;
const RM_TIMEOUT_MS = 30_000;

/** The real runner: `execFile` with the parent environment plus `opts.env`. */
export const execRunner: CommandRunner = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        encoding: 'utf8',
        timeout: opts.timeoutMs ?? 10 * 60_000,
        env: { ...process.env, ...opts.env },
        ...(opts.signal ? { signal: opts.signal } : {}),
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const code = (err as NodeJS.ErrnoException).code;
        const e = new Error(
          code === 'ENOENT' ? 'docker: command not found' : stderr.trim() || err.message,
          { cause: err },
        );
        reject(e);
      },
    );
  });

/** Whether an error from `docker` means there is no Docker (not installed, or the daemon is down). */
function dockerDown(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  return /command not found|cannot connect to the docker daemon|is the docker daemon running|error during connect|docker daemon is not running/i.test(
    m,
  );
}

export interface DockerPostgresOptions {
  run?: CommandRunner;
  /** Tests inject these; the defaults are real time. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  readyTimeoutMs?: number;
  pollMs?: number;
}

function realSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * `docker port` prints one line per mapping (`127.0.0.1:49153`); every one must be on loopback,
 * and the first port is taken.
 */
export function parseHostPort(out: string): number {
  const lines = out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const maps = lines.map((l) => /^(.*):(\d+)$/.exec(l));
  if (maps.length === 0 || maps.some((m) => !m)) {
    throw new Error(`Could not read the database port from docker: ${out.trim()}`);
  }
  for (const m of maps) {
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(m![1]!)) {
      throw new Error(`The database port is published on ${m![1]}, not on loopback only`);
    }
  }
  return Number(maps[0]![2]);
}

/**
 * A throwaway Postgres in a Docker container, published on a random loopback port only, with a
 * random password. The container is labelled so a sweep can find leftovers after a crash.
 */
export function createDockerPostgres(opts: DockerPostgresOptions = {}): DatabaseProvider {
  const run = opts.run ?? execRunner;
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? Date.now;
  const timeout = opts.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const poll = opts.pollMs ?? POLL_MS;

  const rm = async (id: string): Promise<void> => {
    try {
      await run('docker', ['rm', '-f', id], { timeoutMs: RM_TIMEOUT_MS });
    } catch (e) {
      if (/no such container/i.test(errText(e))) return;
      console.error(
        `Could not remove the test database container ${id.slice(0, 12)}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  };

  return {
    async create({ runId, image, signal }): Promise<DatabaseHandle> {
      const password = randomBytes(24).toString('base64url');
      const name = `bp-verify-${runId}-${randomBytes(4).toString('hex')}`;
      let id: string;
      try {
        id = (
          await run(
            'docker',
            [
              'run',
              '-d',
              '--name',
              name,
              '--label',
              `${RUN_LABEL}=${runId}`,
              '--label',
              `${VERIFY_LABEL}=1`,
              '--label',
              `${PID_LABEL}=${process.pid}`,
              // The value comes from the environment, so it is not on the command line.
              '-e',
              'POSTGRES_PASSWORD',
              '-e',
              'POSTGRES_DB=verify',
              '-p',
              '127.0.0.1::5432',
              image,
            ],
            { env: { POSTGRES_PASSWORD: password }, ...(signal ? { signal } : {}) },
          )
        ).trim();
      } catch (e) {
        // A killed or aborted `docker run` may still have created the container.
        await rm(name);
        if (signal?.aborted) throw signal.reason;
        throw new Error(dockerDown(e) ? DOCKER_DOWN : `docker run failed: ${errText(e)}`, {
          cause: e,
        });
      }
      if (!id) throw new Error('docker run printed no container id');
      let stopped: Promise<void> | null = null;
      const stop = (): Promise<void> => (stopped ??= rm(id));
      try {
        const port = parseHostPort(
          await run('docker', ['port', id, '5432/tcp'], { timeoutMs: CALL_TIMEOUT_MS }),
        );
        // The 60 s cap starts now: the image pull (the slow part) is over.
        const deadline = now() + timeout;
        for (;;) {
          signal?.throwIfAborted();
          try {
            // Over TCP: the init-time server only listens on a socket, and is not the real one.
            await run(
              'docker',
              ['exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'verify'],
              { timeoutMs: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
            );
            break;
          } catch (e) {
            if (signal?.aborted) throw signal.reason;
            const exited = await run('docker', ['inspect', '-f', '{{.State.Running}}', id], {
              timeoutMs: CALL_TIMEOUT_MS,
            }).then(
              (o) => o.trim() === 'false',
              () => false,
            );
            if (exited || now() >= deadline) {
              const logs = await run('docker', ['logs', '--tail', '30', id], {
                timeoutMs: CALL_TIMEOUT_MS,
              }).catch(() => '');
              throw new Error(
                `${exited ? 'The database container exited' : `The database was not ready after ${Math.round(timeout / 1000)} s`} (${errText(e)})${logs.trim() ? `\nIts log:\n${logs.trim()}` : ''}`,
                { cause: e },
              );
            }
          }
          await sleep(poll, signal);
        }
        return { url: `postgres://postgres:${password}@127.0.0.1:${port}/verify`, stop };
      } catch (e) {
        await stop();
        throw e;
      }
    },
  };
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Removes the labelled test databases of runs that are not live: what a crashed server left.
 * `isLive(runId, ownerPid)` says whether a run (and the process that created its container)
 * still needs its container. Docker absent or its daemon down: nothing to do. Returns the
 * ids it removed.
 */
export async function sweepVerifyContainers(
  isLive: (runId: string, ownerPid: number | null) => boolean | Promise<boolean>,
  run: CommandRunner = execRunner,
): Promise<string[]> {
  let out: string;
  try {
    out = await run(
      'docker',
      [
        'ps',
        '-a',
        '--no-trunc',
        '--filter',
        `label=${VERIFY_LABEL}=1`,
        '--format',
        `{{.ID}}\t{{.Label "${RUN_LABEL}"}}\t{{.Label "${PID_LABEL}"}}`,
      ],
      { timeoutMs: CALL_TIMEOUT_MS },
    );
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const line of out.split('\n')) {
    const [id, runId = '', pidText = ''] = line.trim().split('\t');
    if (!id) continue;
    const pid = /^\d+$/.test(pidText) ? Number(pidText) : null;
    if (await isLive(runId, pid)) continue;
    try {
      await run('docker', ['rm', '-f', id], { timeoutMs: RM_TIMEOUT_MS });
      removed.push(id);
    } catch (e) {
      if (/no such container/i.test(errText(e))) continue;
      console.error(
        `Could not remove the leftover test database ${id.slice(0, 12)}: ${errText(e)}`,
      );
    }
  }
  return removed;
}
