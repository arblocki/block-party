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

export const ONE_STATEMENT = 'One statement per query; run the statements separately.';

/**
 * Runs one statement, read through a cursor when the client offers one (200 rows at most; 201
 * are read to see whether there were more). Several statements are refused: they cannot use a
 * cursor, and reading them whole would not be bounded.
 */
export async function runQuery(
  client: SqlClient,
  sql: string,
  params?: unknown[],
): Promise<QueryResult> {
  if (!client.readRows) return shape(await client.query(sql, params), false);
  try {
    return shape(await client.readRows(sql, params, MAX_ROWS + 1), true);
  } catch (e) {
    if (/multiple commands/i.test(e instanceof Error ? e.message : String(e))) {
      throw new Error(ONE_STATEMENT, { cause: e });
    }
    throw e;
  }
}

/** The part of a `pg-cursor` the driver uses. */
export interface CursorLike {
  read(n: number, cb: (err: Error | undefined, rows: Array<Record<string, unknown>>) => void): void;
  close(cb: () => void): void;
  _result: { rowCount: number | null; fields: Array<{ name: string; dataTypeID: number }> };
}

export const READ_TIMEOUT_MS = STATEMENT_TIMEOUT_MS + 5000;
const CLOSE_TIMEOUT_MS = 2000;

/**
 * Reads up to `max` rows from a cursor with our own timeout (pg's `query_timeout` does not
 * cover cursors). When the read times out, or the close never finishes (a dead connection
 * never reaches ready-for-query), `onDead` is called so the caller drops the connection.
 */
export async function readCursor(
  cursor: CursorLike,
  max: number,
  onDead: () => void,
  timeouts: { readMs?: number; closeMs?: number } = {},
): Promise<SqlResult> {
  const readMs = timeouts.readMs ?? READ_TIMEOUT_MS;
  const closeMs = timeouts.closeMs ?? CLOSE_TIMEOUT_MS;
  let dead = false;
  try {
    let timer: NodeJS.Timeout | undefined;
    const rows = await Promise.race([
      new Promise<Array<Record<string, unknown>>>((resolve, reject) =>
        cursor.read(max, (err, r) => (err ? reject(err) : resolve(r))),
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          dead = true;
          reject(new Error('Query read timeout'));
        }, readMs);
      }),
    ]).finally(() => clearTimeout(timer));
    return {
      rows,
      rowCount: cursor._result.rowCount ?? rows.length,
      fields: cursor._result.fields ?? [],
    };
  } finally {
    if (!dead) {
      let timer: NodeJS.Timeout | undefined;
      const closed = await Promise.race([
        new Promise<boolean>((r) => cursor.close(() => r(true))),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(false), closeMs);
        }),
      ]);
      clearTimeout(timer);
      if (!closed) dead = true;
    }
    if (dead) onDead();
  }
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
