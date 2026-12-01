import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  databaseUrlFromEnv,
  describeSchema,
  listTables,
  MAX_ROWS,
  type QueryResult,
  runQuery,
  type SqlClient,
} from './sql-core.js';

const OK = 'postgres://postgres:pw@127.0.0.1:5432/verify';
const env = (over: Record<string, string | undefined> = {}) => ({
  BP_DATABASE_URL: OK,
  BP_DATABASE_OWNED: '1',
  ...over,
});

describe('databaseUrlFromEnv', () => {
  it('accepts loopback hosts', () => {
    expect(databaseUrlFromEnv(env())).toBe(OK);
    expect(databaseUrlFromEnv(env({ BP_DATABASE_URL: 'postgres://u:p@localhost:1/d' }))).toMatch(
      /localhost/,
    );
  });
  it.each([
    ['not owned', { BP_DATABASE_OWNED: undefined }, /BP_DATABASE_OWNED/],
    ['owned=0', { BP_DATABASE_OWNED: '0' }, /BP_DATABASE_OWNED/],
    ['no url', { BP_DATABASE_URL: undefined }, /not set/],
    ['remote host', { BP_DATABASE_URL: 'postgres://u:p@db.example.com/d' }, /not loopback/],
    ['other ip', { BP_DATABASE_URL: 'postgres://u:p@10.0.0.1/d' }, /not loopback/],
    ['host override', { BP_DATABASE_URL: `${OK}?host=db.example.com` }, /query parameters/],
    ['wrong scheme', { BP_DATABASE_URL: 'mysql://u:p@127.0.0.1/d' }, /postgres/],
  ])('refuses %s', (_n, over, re) => {
    expect(() => databaseUrlFromEnv(env(over))).toThrow(re);
  });
});

describe('the sql driver process', () => {
  const tsx = createRequire(import.meta.url).resolve('tsx');
  const start = (e: Record<string, string>) =>
    spawnSync(process.execPath, ['--import', tsx, join(import.meta.dirname, 'sql.ts')], {
      env: { PATH: process.env.PATH ?? '', BP_TRANSCRIPT: '/nonexistent/t.jsonl', ...e },
      encoding: 'utf8',
      timeout: 20_000,
    });
  it('refuses to start without BP_DATABASE_OWNED=1', () => {
    const r = start({ BP_DATABASE_URL: OK });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/BP_DATABASE_OWNED/);
  });
  it('refuses a non-loopback host', () => {
    const r = start({ BP_DATABASE_URL: 'postgres://u:p@db.example.com/d', BP_DATABASE_OWNED: '1' });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/not loopback/);
  });
});

function fakeClient(rows: Array<Record<string, unknown>>, calls: unknown[][] = []): SqlClient {
  return {
    async query(text, params) {
      calls.push([text, params]);
      return {
        rows,
        rowCount: rows.length,
        fields: [
          { name: 'id', dataTypeID: 23 },
          { name: 'big', dataTypeID: 20 },
          { name: 'odd', dataTypeID: 999999 },
        ],
      };
    },
  };
}

describe('runQuery', () => {
  it('returns rows, count, and named column types', async () => {
    const calls: unknown[][] = [];
    const r = (await runQuery(
      fakeClient([{ id: 1, big: 10n }], calls),
      'select $1',
      [1],
    )) as QueryResult;
    expect(calls).toEqual([['select $1', [1]]]);
    expect(r).toMatchObject({ rowCount: 1, returnedRows: 1, truncated: false });
    expect(r.columns).toEqual([
      { name: 'id', type: 'int4' },
      { name: 'big', type: 'int8' },
      { name: 'odd', type: 'oid:999999' },
    ]);
    expect(r.rows).toEqual([{ id: 1, big: '10' }]);
  });

  it('caps rows at 200 and says so', async () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ id: i }));
    const r = (await runQuery(fakeClient(many), 'select')) as QueryResult;
    expect(r.rows).toHaveLength(MAX_ROWS);
    expect(r).toMatchObject({ rowCount: 450, returnedRows: 200, truncated: true });
  });
});

describe('runQuery with several statements and cursors', () => {
  it('returns one result per statement, rows capped for each', async () => {
    const f = (n: number) => ({
      rows: Array.from({ length: n }, (_, i) => ({ i })),
      rowCount: n,
      fields: [{ name: 'i', dataTypeID: 23 }],
    });
    const client = {
      query: async () => [f(250), f(1)] as never,
    };
    const r = (await runQuery(client, 'select 1; select 2')) as { statements: QueryResult[] };
    expect(r.statements.map((x) => [x.rowCount, x.returnedRows, x.truncated])).toEqual([
      [250, 200, true],
      [1, 1, false],
    ]);
  });

  it('reads one statement through the cursor, 201 rows at most', async () => {
    let asked = 0;
    const rows = Array.from({ length: 201 }, (_, i) => ({ i }));
    const client: SqlClient = {
      query: async () => {
        throw new Error('not used');
      },
      readRows: async (_t, _p, max) => {
        asked = max;
        return { rows, rowCount: 201, fields: [] };
      },
    };
    const r = (await runQuery(client, 'select', [])) as QueryResult;
    expect(asked).toBe(201);
    expect(r).toMatchObject({ returnedRows: 200, truncated: true, rowCount: null });
  });

  it('falls back to a plain query when the text has several statements', async () => {
    const client: SqlClient = {
      query: async () => [{ rows: [], rowCount: 0, fields: [] }] as never,
      readRows: async () => {
        throw new Error('cannot insert multiple commands into a prepared statement');
      },
    };
    const r = (await runQuery(client, 'a; b')) as { statements: QueryResult[] };
    expect(r.statements).toHaveLength(1);
  });

  it('passes other cursor errors on', async () => {
    const client: SqlClient = {
      query: async () => ({ rows: [], rowCount: 0, fields: [] }),
      readRows: async () => {
        throw new Error('syntax error');
      },
    };
    await expect(runQuery(client, 'x')).rejects.toThrow('syntax error');
  });
});

describe('schema tools', () => {
  it('describe_schema asks for columns, indexes and constraints of the schema', async () => {
    const calls: unknown[][] = [];
    const out = (await describeSchema(fakeClient([{ a: 1 }], calls), 'app')) as Record<
      string,
      unknown
    >;
    expect(calls.map((c) => c[1])).toEqual([['app'], ['app'], ['app']]);
    expect(String(calls[0]![0])).toMatch(/information_schema\.columns/);
    expect(String(calls[1]![0])).toMatch(/pg_indexes/);
    expect(String(calls[2]![0])).toMatch(/pg_get_constraintdef/);
    expect(Object.keys(out)).toEqual(['schema', 'columns', 'indexes', 'constraints']);
  });
  it('describe_schema defaults to public; list_tables skips system schemas', async () => {
    const calls: unknown[][] = [];
    await describeSchema(fakeClient([], calls));
    expect(calls[0]![1]).toEqual(['public']);
    const c2: unknown[][] = [];
    await listTables(fakeClient([], c2));
    expect(String(c2[0]![0])).toMatch(/not in \('pg_catalog', 'information_schema'\)/);
  });
});
