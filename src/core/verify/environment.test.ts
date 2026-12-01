import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveVerifyConfig, type VerifyProfile } from './config.js';
import {
  EnvironmentError,
  killStaleEnvironment,
  startEnvironment,
  withEnvironment,
  type DatabaseProvider,
  type StartEnvironmentOptions,
} from './environment.js';

let root = '';
let worktree = '';
const spawnedPids: number[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bp-env-'));
  worktree = join(root, 'wt');
  mkdirSync(worktree);
});

afterEach(() => {
  // Safety net: no test may leave a process behind.
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  // Whatever a failed assertion left running: kill every recorded process group.
  for (const f of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!f.endsWith('env.pid')) continue;
    try {
      process.kill(-Number(readFileSync(join(root, f), 'utf8')), 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  rmSync(root, { recursive: true, force: true });
});

function profile(environment: Record<string, unknown>): VerifyProfile {
  return resolveVerifyConfig({
    profiles: [{ name: 'p', when: ['**'], drivers: ['browser'], environment }],
  }).profiles[0]!;
}

function script(name: string, body: string): string {
  writeFileSync(join(worktree, name), body);
  return `${JSON.stringify(process.execPath)} ${name}`;
}

/** Spawns a grandchild (optionally deaf to SIGTERM) and records its pid in $PIDFILE. */
const GRANDCHILD = `
const { spawn } = require('node:child_process');
const deaf = process.env.DEAF === '1';
const body = (deaf ? "process.on('SIGTERM',()=>{});" : '') + 'setInterval(()=>{},1000)';
const c = spawn(process.execPath, ['-e', body], { stdio: 'ignore' });
require('node:fs').writeFileSync(process.env.PIDFILE, String(c.pid));
if (deaf) process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`;

function opts(
  p: VerifyProfile,
  extra: Partial<StartEnvironmentOptions> = {},
): StartEnvironmentOptions {
  return {
    runId: 'r1',
    profile: p,
    worktree,
    dir: join(root, 'verify', 'round-1', 'p'),
    killGraceMs: 300,
    ...extra,
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function grandchildPid(file: string): Promise<number> {
  await waitFor(() => existsSync(file) && readFileSync(file, 'utf8') !== '');
  const pid = Number(readFileSync(file, 'utf8'));
  spawnedPids.push(pid);
  return pid;
}

describe('startEnvironment readiness', () => {
  it('log probe', async () => {
    const start = script(
      's.js',
      `console.log('booting'); setTimeout(()=>console.log('listening on 1'), 100); setInterval(()=>{},1000)`,
    );
    await withEnvironment(
      opts(profile({ start, ready: { log: 'listening on \\d' } })),
      async (h) => {
        expect(readFileSync(h.logPath, 'utf8')).toContain('booting');
      },
    );
  });

  it('http probe (a 404 counts, the port comes from {port})', async () => {
    const start = script(
      's.js',
      `setTimeout(()=>require('node:http').createServer((q,r)=>{r.statusCode=404;r.end()}).listen(+process.env.PORT,'127.0.0.1'),200)`,
    );
    await withEnvironment(
      opts(
        profile({
          start,
          ready: { http: 'http://127.0.0.1:{port}/health' },
          url: 'http://127.0.0.1:{port}',
        }),
      ),
      async (h) => {
        expect(h.url).toBe(`http://127.0.0.1:${h.vars.port}`);
        expect(h.vars.url).toBe(h.url);
        const res = await fetch(`${h.url}/x`);
        expect(res.status).toBe(404);
      },
    );
  });

  it('http probe does not accept a 500', async () => {
    const start = script(
      's.js',
      `require('node:http').createServer((q,r)=>{r.statusCode=500;r.end()}).listen(+process.env.PORT,'127.0.0.1')`,
    );
    await expect(
      startEnvironment(
        opts(profile({ start, timeoutMs: 700, ready: { http: 'http://127.0.0.1:{port}/' } })),
      ),
    ).rejects.toBeInstanceOf(EnvironmentError);
  });

  it('tcp probe', async () => {
    const start = script(
      's.js',
      `setTimeout(()=>require('node:net').createServer().listen(+process.env.PORT,'127.0.0.1'),200)`,
    );
    await withEnvironment(opts(profile({ start, ready: { tcp: true } })), async (h) => {
      expect(Number(h.vars.port)).toBeGreaterThan(0);
    });
  });

  it('no probe: ready after 1 s up; immediately with no start', async () => {
    const start = script('s.js', `setInterval(()=>{},1000)`);
    const t0 = Date.now();
    await withEnvironment(opts(profile({ start })), async () => {});
    expect(Date.now() - t0).toBeGreaterThanOrEqual(950);
    const t1 = Date.now();
    await withEnvironment(opts(profile({})), async (h) => {
      expect(h.url).toBeNull();
    });
    expect(Date.now() - t1).toBeLessThan(500);
  });

  it('exits before ready: EnvironmentError with the log tail', async () => {
    const start = script('s.js', `console.log('line one'); console.error('boom'); process.exit(3)`);
    const err = await startEnvironment(opts(profile({ start, ready: { tcp: true } }))).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(EnvironmentError);
    expect(err.message).toContain('exited before it was ready');
    expect(err.logTail).toContain('line one');
    expect(err.logTail).toContain('boom');
    expect(readFileSync(err.logPath, 'utf8')).toContain('boom');
  });

  it('keeps only the last 60 log lines in the tail', async () => {
    const start = script('s.js', `for (let i=0;i<100;i++) console.log('L'+i); process.exit(1)`);
    const err = await startEnvironment(opts(profile({ start, ready: { tcp: true } }))).catch(
      (e) => e,
    );
    expect(err.logTail.split('\n')).toHaveLength(60);
    expect(err.logTail).toContain('L99');
    expect(err.logTail).not.toContain('L10\n');
  });

  it('reports a crash after ready through exited', async () => {
    const start = script('s.js', `console.log('up'); setTimeout(()=>process.exit(7),300)`);
    const h = await startEnvironment(opts(profile({ start, ready: { log: '^up$' } })));
    expect(await h.exited).toEqual({ code: 7, signal: null });
    await h.stop();
  });

  it('expands placeholders in env and start, and profile env wins over PORT', async () => {
    writeFileSync(join(worktree, 'cfg.txt'), '');
    const start = script(
      's.js',
      `console.log(JSON.stringify({port:process.env.PORT,a:process.env.A,b:process.env.B,cwd:process.cwd()}));setInterval(()=>{},1000)`,
    );
    await withEnvironment(
      opts(
        profile({
          start,
          ready: { log: '^\\{' },
          env: { A: 'x-{secret}', B: '{{port}', PORT: '1234' },
        }),
      ),
      async (h) => {
        const line = JSON.parse(readFileSync(h.logPath, 'utf8').split('\n')[0]!);
        expect(line.a).toBe(`x-${h.vars.secret}`);
        expect(line.b).toBe('{port}');
        expect(line.port).toBe('1234');
        expect(readFileSync(h.logPath, 'utf8')).toContain(worktree.replace(/^\/private/, ''));
        expect(h.vars.tmpDir).toBe(join(root, 'verify', 'round-1', 'p', 'tmp'));
        expect(existsSync(h.vars.tmpDir!)).toBe(true);
      },
    );
  });

  it('runs in cwd inside the worktree and rejects a cwd that escapes', async () => {
    mkdirSync(join(worktree, 'sub'));
    writeFileSync(
      join(worktree, 'sub', 's.js'),
      `console.log('cwd=' + require('node:path').basename(process.cwd()));setInterval(()=>{},1000)`,
    );
    const start = `${JSON.stringify(process.execPath)} s.js`;
    await withEnvironment(
      opts(profile({ start, cwd: 'sub', ready: { log: 'cwd=sub' } })),
      async () => {},
    );
    const p = profile({ start });
    p.environment.cwd = '../escape';
    await expect(startEnvironment(opts(p))).rejects.toBeInstanceOf(EnvironmentError);
  });

  it('fails loudly on an unknown placeholder', async () => {
    await expect(startEnvironment(opts(profile({ start: 'echo {prot}' })))).rejects.toThrow(
      '{prot}',
    );
  });

  it('does not pass GITHUB_TOKEN from the default environment', async () => {
    const start = script(
      's.js',
      `console.log('tok=' + (process.env.GITHUB_TOKEN ?? 'none') + ' home=' + (process.env.PATH ? 'y' : 'n'));setInterval(()=>{},1000)`,
    );
    process.env.GITHUB_TOKEN = 'ghp_secret';
    try {
      await withEnvironment(opts(profile({ start, ready: { log: 'tok=' } })), async (h) => {
        const log = readFileSync(h.logPath, 'utf8');
        expect(log).toContain('tok=none');
        expect(log).toContain('home=y');
        expect(log).not.toContain('ghp_secret');
      });
    } finally {
      delete process.env.GITHUB_TOKEN;
    }
  });
});

describe('teardown', () => {
  it('a never-ready environment times out and the whole process group is gone', async () => {
    const pidFile = join(root, 'gc.pid');
    const start = script('s.js', GRANDCHILD);
    const err = await startEnvironment(
      opts(profile({ start, timeoutMs: 800, ready: { log: 'never' }, env: { PIDFILE: pidFile } })),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(EnvironmentError);
    expect(err.message).toContain('not ready after 800 ms');
    const gc = await grandchildPid(pidFile);
    await waitFor(() => !alive(gc), 2000);
  });

  it('stop kills a process that ignores SIGTERM, grandchild included', async () => {
    const pidFile = join(root, 'gc.pid');
    const start = script('s.js', `${GRANDCHILD}\nconsole.log('ready');`);
    const h = await startEnvironment(
      opts(profile({ start, ready: { log: '^ready$' }, env: { PIDFILE: pidFile, DEAF: '1' } })),
    );
    const gc = await grandchildPid(pidFile);
    expect(alive(gc)).toBe(true);
    await h.stop();
    expect(alive(gc)).toBe(false);
    expect(await h.exited).toMatchObject({ signal: 'SIGKILL' });
  });

  it('stop is idempotent and safe to call concurrently', async () => {
    const pidFile = join(root, 'gc.pid');
    const start = script('s.js', `${GRANDCHILD}\nconsole.log('ready');`);
    const h = await startEnvironment(
      opts(profile({ start, ready: { log: '^ready$' }, env: { PIDFILE: pidFile } })),
    );
    const gc = await grandchildPid(pidFile);
    await Promise.all([h.stop(), h.stop()]);
    await h.stop();
    expect(alive(gc)).toBe(false);
  });

  it('abort during start stops everything and throws the signal reason', async () => {
    const pidFile = join(root, 'gc.pid');
    const start = script('s.js', GRANDCHILD);
    const ac = new AbortController();
    const reason = new Error('user cancelled');
    const p = startEnvironment(
      opts(profile({ start, ready: { log: 'never' }, env: { PIDFILE: pidFile } }), {
        signal: ac.signal,
      }),
    );
    const gc = await grandchildPid(pidFile);
    ac.abort(reason);
    await expect(p).rejects.toBe(reason);
    await waitFor(() => !alive(gc), 2000);
  });

  it('an already-aborted signal starts nothing', async () => {
    const ac = new AbortController();
    ac.abort(new Error('nope'));
    await expect(
      startEnvironment(opts(profile({ start: 'echo hi' }), { signal: ac.signal })),
    ).rejects.toThrow('nope');
  });

  it('withEnvironment stops the environment when the callback throws', async () => {
    const pidFile = join(root, 'gc.pid');
    const start = script('s.js', `${GRANDCHILD}\nconsole.log('ready');`);
    await expect(
      withEnvironment(
        opts(profile({ start, ready: { log: '^ready$' }, env: { PIDFILE: pidFile } })),
        async () => {
          throw new Error('agent crashed');
        },
      ),
    ).rejects.toThrow('agent crashed');
    const gc = await grandchildPid(pidFile);
    expect(alive(gc)).toBe(false);
  });

  it('a crash that leaves a grandchild behind is still cleaned up by stop', async () => {
    const pidFile = join(root, 'gc.pid');
    const start = script(
      's.js',
      `${GRANDCHILD}\nconsole.log('ready'); setTimeout(()=>process.exit(1),300);`,
    );
    const h = await startEnvironment(
      opts(profile({ start, ready: { log: '^ready$' }, env: { PIDFILE: pidFile } })),
    );
    const gc = await grandchildPid(pidFile);
    await h.exited;
    expect(alive(gc)).toBe(true);
    await h.stop();
    expect(alive(gc)).toBe(false);
  });
});

describe('database', () => {
  function fakeDb(): DatabaseProvider & { created: unknown[]; stops: number } {
    const f = {
      created: [] as unknown[],
      stops: 0,
      async create(o: { runId: string; image: string }) {
        f.created.push(o);
        return {
          url: 'postgres://u:p@127.0.0.1:5999/db',
          stop: async () => {
            f.stops++;
          },
        };
      },
    };
    return f;
  }
  const db = { engine: 'postgres' };

  it('puts the URL in DATABASE_URL and {databaseUrl}, and stops it after success', async () => {
    const database = fakeDb();
    const start = script(
      's.js',
      `console.log('db=' + process.env.DATABASE_URL + ' x=' + process.env.X);setInterval(()=>{},1000)`,
    );
    await withEnvironment(
      opts(profile({ start, database: db, ready: { log: 'db=' }, env: { X: '{databaseUrl}' } }), {
        database,
      }),
      async (h) => {
        expect(h.vars.databaseUrl).toBe('postgres://u:p@127.0.0.1:5999/db');
        const log = readFileSync(h.logPath, 'utf8');
        expect(log).toContain(
          'db=postgres://u:p@127.0.0.1:5999/db x=postgres://u:p@127.0.0.1:5999/db',
        );
        expect(database.stops).toBe(0);
      },
    );
    expect(database.created).toEqual([
      { runId: 'r1', image: 'postgres:16-alpine', signal: undefined },
    ]);
    expect(database.stops).toBe(1);
  });

  it('stops the database when start fails, and when create fails nothing starts', async () => {
    const database = fakeDb();
    const start = script('s.js', `process.exit(2)`);
    await expect(
      startEnvironment(opts(profile({ start, database: db, ready: { tcp: true } }), { database })),
    ).rejects.toBeInstanceOf(EnvironmentError);
    expect(database.stops).toBe(1);

    const broken: DatabaseProvider = {
      create: async () => {
        throw new Error('docker is not running');
      },
    };
    const marker = join(root, 'started');
    const err = await startEnvironment(
      opts(profile({ start: `touch ${JSON.stringify(marker)}`, database: db }), {
        database: broken,
      }),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(EnvironmentError);
    expect(err.message).toContain('docker is not running');
    expect(existsSync(marker)).toBe(false);
  });

  it('stops the database on abort', async () => {
    const database = fakeDb();
    const ac = new AbortController();
    const start = script('s.js', `setInterval(()=>{},1000)`);
    const p = startEnvironment(
      opts(profile({ start, database: db, ready: { log: 'never' } }), {
        database,
        signal: ac.signal,
      }),
    );
    await waitFor(() => database.created.length > 0);
    ac.abort(new Error('stop'));
    await expect(p).rejects.toThrow('stop');
    expect(database.stops).toBe(1);
  });

  it('fails when the profile needs a database and no provider is given', async () => {
    await expect(startEnvironment(opts(profile({ database: db })))).rejects.toBeInstanceOf(
      EnvironmentError,
    );
  });
});

describe('review fixes', () => {
  it('abort during database.create throws the signal reason', async () => {
    const ac = new AbortController();
    const reason = new Error('cancelled');
    const database: DatabaseProvider = {
      create: (o) =>
        new Promise((_res, rej) => {
          o.signal?.addEventListener('abort', () => rej(new Error('create aborted')));
          setTimeout(() => ac.abort(reason), 20);
        }),
    };
    await expect(
      startEnvironment(
        opts(profile({ database: { engine: 'postgres' } }), { database, signal: ac.signal }),
      ),
    ).rejects.toBe(reason);
  });

  it('a process that exits during quiet-start readiness is not ready', async () => {
    const start = script('s.js', `setTimeout(()=>process.exit(1), 200)`);
    await expect(startEnvironment(opts(profile({ start })))).rejects.toThrow(/exited before/);
  });

  it('leaves shell ${VAR} alone and still expands {port}', async () => {
    const start = `echo "p=\${PORT} q={port}"; sleep 30`;
    await withEnvironment(
      opts(profile({ start, ready: { log: '^p=\\d+ q=\\d+$' } })),
      async (h) => {
        const line = readFileSync(h.logPath, 'utf8').split('\n')[0];
        expect(line).toBe(`p=${h.vars.port} q=${h.vars.port}`);
      },
    );
  });

  it('ready.log sees an unterminated prompt and ignores \\r', async () => {
    const start = script('s.js', `process.stdout.write('ready> \\r'); setInterval(()=>{},1000)`);
    await withEnvironment(opts(profile({ start, ready: { log: '^ready> $' } })), async () => {});
  });

  it('ready.log matches across split chunks', async () => {
    const start = script(
      's.js',
      `process.stdout.write('lis'); setTimeout(()=>process.stdout.write('tening\\n'),150); setInterval(()=>{},1000)`,
    );
    await withEnvironment(opts(profile({ start, ready: { log: '^listening$' } })), async () => {});
  });

  it('withEnvironment keeps the callback error when stop also fails', async () => {
    const database: DatabaseProvider = {
      create: async () => ({
        url: 'postgres://x',
        stop: async () => {
          throw new Error('stop failed');
        },
      }),
    };
    await expect(
      withEnvironment(
        opts(profile({ database: { engine: 'postgres' } }), { database }),
        async () => {
          throw new Error('fn failed');
        },
      ),
    ).rejects.toThrow('fn failed');
  });

  it('tmpDir starts empty', async () => {
    const dir = join(root, 'verify', 'round-1', 'p');
    mkdirSync(join(dir, 'tmp'), { recursive: true });
    writeFileSync(join(dir, 'tmp', 'old.txt'), 'x');
    await withEnvironment(opts(profile({})), async (h) => {
      expect(readdirSync(h.vars.tmpDir!)).toEqual([]);
    });
  });

  it('writes env.pid while running and removes it on stop', async () => {
    const start = script('s.js', `setInterval(()=>{},1000)`);
    const o = opts(profile({ start, ready: { log: 'never' }, timeoutMs: 300 }));
    await expect(startEnvironment(o)).rejects.toBeInstanceOf(EnvironmentError);
    expect(existsSync(join(o.dir, 'env.pid'))).toBe(false);
    const ok = opts(profile({ start }));
    await withEnvironment(ok, async () => {
      const pid = Number(readFileSync(join(ok.dir, 'env.pid'), 'utf8'));
      expect(alive(pid)).toBe(true);
    });
    expect(existsSync(join(ok.dir, 'env.pid'))).toBe(false);
  });

  it('killStaleEnvironment kills a group left by a dead server, grandchild included', async () => {
    const dir = join(root, 'stale');
    mkdirSync(dir);
    expect(await killStaleEnvironment(dir, 300)).toBe(false);
    const pidFile = join(root, 'gc.pid');
    const leader = spawn(process.execPath, ['-e', GRANDCHILD], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, PIDFILE: pidFile, DEAF: '1' },
    });
    leader.unref();
    spawnedPids.push(leader.pid!);
    writeFileSync(join(dir, 'env.pid'), String(leader.pid));
    const gc = await grandchildPid(pidFile);
    expect(await killStaleEnvironment(dir, 300)).toBe(true);
    await waitFor(() => !alive(gc) && !alive(leader.pid!), 2000);
    expect(existsSync(join(dir, 'env.pid'))).toBe(false);
    expect(await killStaleEnvironment(dir, 300)).toBe(false);
  });
});
