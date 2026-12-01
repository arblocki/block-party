import { describe, expect, it } from 'vitest';
import {
  createDockerPostgres,
  DOCKER_DOWN,
  parseHostPort,
  sweepVerifyContainers,
  type CommandRunner,
} from './docker-postgres.js';

interface Call {
  args: string[];
  env?: Record<string, string>;
}

/** A fake docker; `exec` fails `notReady` times first. */
function fake(
  opts: { notReady?: number; port?: string; fail?: Record<string, Error>; exited?: boolean } = {},
) {
  const calls: Call[] = [];
  let notReady = opts.notReady ?? 0;
  const run: CommandRunner = async (_cmd, args, o) => {
    calls.push({ args, env: o?.env });
    const f = opts.fail?.[args[0]!];
    if (f) throw f;
    if (args[0] === 'run') return 'abc123\n';
    if (args[0] === 'port') return opts.port ?? '127.0.0.1:49153\n';
    if (args[0] === 'inspect') return opts.exited ? 'false\n' : 'true\n';
    if (args[0] === 'logs') return 'FATAL: bad config\n';
    if (args[0] === 'exec' && notReady-- > 0) throw new Error('no response');
    return '';
  };
  return { calls, run };
}

describe('createDockerPostgres', () => {
  it('runs a labelled, loopback-only container and builds the URL', async () => {
    const d = fake();
    const sleeps: number[] = [];
    const db = await createDockerPostgres({
      run: d.run,
      sleep: async (ms) => void sleeps.push(ms),
    }).create({ runId: 'r1', image: 'postgres:16-alpine' });
    const run = d.calls[0]!;
    expect(run.args).not.toContain('--rm');
    expect(run.args[run.args.indexOf('--name') + 1]).toMatch(/^bp-verify-r1-[0-9a-f]{8}$/);
    expect(run.args).toEqual(
      expect.arrayContaining([
        'run',
        '-d',
        'block-party.run=r1',
        'block-party.verify=1',
        '127.0.0.1::5432',
        'POSTGRES_DB=verify',
        'postgres:16-alpine',
      ]),
    );
    // The password travels in the environment, never in argv.
    const pw = run.env!.POSTGRES_PASSWORD!;
    expect(Buffer.from(pw, 'base64url')).toHaveLength(24);
    expect(run.args.join(' ')).not.toContain(pw);
    expect(db.url).toBe(`postgres://postgres:${pw}@127.0.0.1:49153/verify`);
    expect(d.calls[1]!.args).toEqual(['port', 'abc123', '5432/tcp']);
    expect(d.calls[2]!.args).toEqual([
      'exec',
      'abc123',
      'pg_isready',
      '-h',
      '127.0.0.1',
      '-U',
      'postgres',
      '-d',
      'verify',
    ]);
    expect(sleeps).toEqual([]);
  });

  it('polls until ready', async () => {
    const d = fake({ notReady: 3 });
    const sleeps: number[] = [];
    await createDockerPostgres({ run: d.run, sleep: async (ms) => void sleeps.push(ms) }).create({
      runId: 'r1',
      image: 'i',
    });
    expect(sleeps).toEqual([500, 500, 500]);
  });

  it('times out after the cap, removing the container', async () => {
    const d = fake({ notReady: 1e9 });
    let t = 0;
    const p = createDockerPostgres({
      run: d.run,
      now: () => t,
      sleep: async (ms) => void (t += ms),
    });
    await expect(p.create({ runId: 'r1', image: 'i' })).rejects.toThrow(/not ready after 60 s/);
    expect(d.calls.at(-1)!.args).toEqual(['rm', '-f', 'abc123']);
  });

  it('stops on abort with the signal reason, removing the container', async () => {
    const d = fake({ notReady: 1e9 });
    const ac = new AbortController();
    const p = createDockerPostgres({
      run: d.run,
      sleep: async () => ac.abort(new Error('cancelled')),
    });
    await expect(p.create({ runId: 'r1', image: 'i', signal: ac.signal })).rejects.toThrow(
      'cancelled',
    );
    expect(d.calls.at(-1)!.args).toEqual(['rm', '-f', 'abc123']);
  });

  it('removes the container by name when docker run itself fails or is aborted', async () => {
    const d = fake({ fail: { run: new Error('killed') } });
    await expect(
      createDockerPostgres({ run: d.run }).create({ runId: 'r1', image: 'i' }),
    ).rejects.toThrow(/killed/);
    const name = d.calls[0]!.args[d.calls[0]!.args.indexOf('--name') + 1];
    expect(d.calls[1]!.args).toEqual(['rm', '-f', name]);
  });

  it('fails fast when the container exited, with its log', async () => {
    const d = fake({ notReady: 1e9, exited: true });
    await expect(
      createDockerPostgres({ run: d.run, sleep: async () => {} }).create({
        runId: 'r1',
        image: 'i',
      }),
    ).rejects.toThrow(/exited[\s\S]*FATAL: bad config/);
    expect(d.calls.some((c) => c.args[0] === 'logs')).toBe(true);
  });

  it('treats a container that is already gone as removed, silently', async () => {
    const d = fake({ fail: { rm: new Error('Error: No such container: abc') } });
    const db = await createDockerPostgres({ run: d.run }).create({ runId: 'r', image: 'i' });
    await db.stop();
  });

  it('stop removes once, however often it is called, and never throws', async () => {
    const d = fake({ fail: { rm: new Error('boom') } });
    const db = await createDockerPostgres({ run: d.run }).create({ runId: 'r', image: 'i' });
    await Promise.all([db.stop(), db.stop()]);
    await db.stop();
    expect(d.calls.filter((c) => c.args[0] === 'rm')).toHaveLength(1);
  });

  it.each([
    'docker: command not found',
    'Cannot connect to the Docker daemon at unix:///x.sock. Is the docker daemon running?',
  ])('says Docker is not running when %s', async (msg) => {
    const d = fake({ fail: { run: new Error(msg) } });
    await expect(
      createDockerPostgres({ run: d.run }).create({ runId: 'r', image: 'i' }),
    ).rejects.toThrow(DOCKER_DOWN);
  });

  it('passes other docker errors on', async () => {
    const d = fake({ fail: { run: new Error('pull access denied') } });
    await expect(
      createDockerPostgres({ run: d.run }).create({ runId: 'r', image: 'i' }),
    ).rejects.toThrow(/pull access denied/);
  });
});

describe('parseHostPort', () => {
  it('reads the first mapping and rejects nonsense', () => {
    expect(parseHostPort('127.0.0.1:32768\n')).toBe(32768);
    expect(() => parseHostPort('0.0.0.0:32768\n')).toThrow(/not on loopback/);
    expect(() => parseHostPort('127.0.0.1:1\n[::]:1\n')).toThrow(/not on loopback/);
    expect(() => parseHostPort('')).toThrow(/port/);
  });
});

describe('sweepVerifyContainers', () => {
  it('removes containers whose run is not live only', async () => {
    const calls: string[][] = [];
    const run: CommandRunner = async (_c, args) => {
      calls.push(args);
      return args[0] === 'ps' ? 'c1\trA\t10\nc2\trB\t\n' : '';
    };
    const seen: Array<[string, number | null]> = [];
    const out = await sweepVerifyContainers((id, pid) => {
      seen.push([id, pid]);
      return id === 'rA';
    }, run);
    expect(out).toEqual(['c2']);
    expect(seen).toEqual([
      ['rA', 10],
      ['rB', null],
    ]);
    expect(calls[0]).toContain('label=block-party.verify=1');
    expect(calls[0]).toContain('-a');
    expect(calls.filter((a) => a[0] === 'rm')).toEqual([['rm', '-f', 'c2']]);
  });

  it('does nothing when docker is absent', async () => {
    const run: CommandRunner = async () => {
      throw new Error('Cannot connect to the Docker daemon');
    };
    expect(await sweepVerifyContainers(() => false, run)).toEqual([]);
  });
});
