import pg from 'pg';

/** What the driver needs from a connected client (a `pg` Client or a test double). */
export interface SqlResult {
  rows: Array<Record<string, unknown>>;
  rowCount: number | null;
  fields: Array<{ name: string; dataTypeID: number }>;
}

export interface SqlClient {
  /**
   * Reads at most `max` rows through a cursor (one statement only), so a huge result is never
   * held in memory. Rejects with "multiple commands" when the text has several statements.
   */
  readRows?(text: string, params: unknown[] | undefined, max: number): Promise<SqlResult>;
  query(text: string, params?: unknown[]): Promise<SqlResult>;
}

export const MAX_ROWS = 200;
export const STATEMENT_TIMEOUT_MS = 30_000;
const LOOPBACK = new Set(['127.0.0.1', 'localhost']);

/**
 * The connection URL from the environment, only when the database is one block-party made for
 * this run (BP_DATABASE_OWNED=1) and the host is this machine. Throws a plain message otherwise.
 */
export function databaseUrlFromEnv(env: Record<string, string | undefined>): string {
  if (env.BP_DATABASE_OWNED !== '1') {
    throw new Error(
      'BP_DATABASE_OWNED=1 is not set: refusing to touch a database block-party did not create.',
    );
  }
  const raw = env.BP_DATABASE_URL;
  if (!raw) throw new Error('BP_DATABASE_URL is not set');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('BP_DATABASE_URL is not a valid URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('BP_DATABASE_URL is not a postgres:// URL');
  }
  if (!LOOPBACK.has(url.hostname)) {
    throw new Error(`Refusing a database host that is not loopback: ${url.hostname}`);
  }
  // `?host=...` would override the host the check above looked at.
  if (url.search) throw new Error('BP_DATABASE_URL must not have query parameters');
  return raw;
}

const typeNames = new Map<number, string>(
  Object.entries(pg.types.builtins).map(([name, oid]) => [Number(oid), name.toLowerCase()]),
);

export interface QueryResult {
  /** Rows the statement affected or returned; null when the result was cut off (unknown). */
  rowCount: number | null;
  returnedRows: number;
  truncated: boolean;
  columns: Array<{ name: string; type: string }>;
  rows: Array<Record<string, unknown>>;
}

/** JSON-safe values: bigints and buffers as text. */
export function jsonSafe(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_k, v: unknown) =>
      typeof v === 'bigint' ? v.toString() : Buffer.isBuffer(v) ? `\\x${v.toString('hex')}` : v,
    ),
  );
}

function shape(res: SqlResult, cursor: boolean): QueryResult {
  const rows = res.rows ?? [];
  const truncated = rows.length > MAX_ROWS;
  return {
    rowCount: cursor && truncated ? null : res.rowCount,
    returnedRows: Math.min(rows.length, MAX_ROWS),
    truncated,
    columns: (res.fields ?? []).map((f) => ({
      name: f.name,
      type: typeNames.get(f.dataTypeID) ?? `oid:${f.dataTypeID}`,
    })),
    rows: rows.slice(0, MAX_ROWS).map((r) => jsonSafe(r) as Record<string, unknown>),
  };
}

/**
 * Runs the SQL. One statement is read through a cursor (capped at 200 rows, 201 read to see
 * whether there were more); several statements come back as `{ statements: [...] }`, one result
 * each, rows capped per statement.
 */
export async function runQuery(
  client: SqlClient,
  sql: string,
  params?: unknown[],
): Promise<QueryResult | { statements: QueryResult[] }> {
  if (client.readRows) {
    try {
      return shape(await client.readRows(sql, params, MAX_ROWS + 1), true);
    } catch (e) {
      if (!/multiple commands/i.test(e instanceof Error ? e.message : String(e))) throw e;
    }
  }
  const res = (await client.query(sql, params)) as SqlResult | SqlResult[];
  if (Array.isArray(res)) return { statements: res.map((r) => shape(r, false)) };
  return shape(res, false);
}

const SYSTEM = `('pg_catalog', 'information_schema')`;

export async function listTables(client: SqlClient): Promise<unknown> {
  const r = await client.query(
    `select table_schema as schema, table_name as name, table_type as type
       from information_schema.tables
      where table_schema not in ${SYSTEM} and table_schema not like 'pg\\_%'
      order by 1, 2`,
  );
  return r.rows;
}

export async function describeSchema(client: SqlClient, schema = 'public'): Promise<unknown> {
  const columns = await client.query(
    `select table_name as "table", column_name as name, data_type as type,
            is_nullable = 'YES' as nullable, column_default as "default"
       from information_schema.columns
      where table_schema = $1 order by table_name, ordinal_position`,
    [schema],
  );
  const indexes = await client.query(
    `select tablename as "table", indexname as name, indexdef as definition
       from pg_indexes where schemaname = $1 order by tablename, indexname`,
    [schema],
  );
  const constraints = await client.query(
    `select c.conrelid::regclass::text as "table", c.conname as name,
            case c.contype when 'p' then 'primary key' when 'u' then 'unique'
              when 'f' then 'foreign key' when 'c' then 'check' when 'x' then 'exclude'
              else c.contype::text end as type,
            pg_get_constraintdef(c.oid) as definition
       from pg_constraint c join pg_namespace n on n.oid = c.connamespace
      where n.nspname = $1 order by 1, 2`,
    [schema],
  );
  return {
    schema,
    columns: columns.rows,
    indexes: indexes.rows,
    constraints: constraints.rows,
  };
}
