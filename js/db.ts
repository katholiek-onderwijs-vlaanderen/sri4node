/**
 * The database layer of sri4node, on top of Bun.sql (replaces pg-promise).
 *
 * Bun.sql is only used as the transport: every query runs with `prepare: false` and `.raw()`,
 * so PostgreSQL sends every value as text. The text is converted with pg-types, the same parsers
 * node-postgres (and so pg-promise) used. That keeps the values sri4node and its applications get
 * exactly as they were, including the parsers an application registers with setTypeParser.
 *
 * Parameters are sent the way node-postgres sends them: as text, without a type, so the server
 * infers the type from the query (an array becomes a PostgreSQL array literal, an object JSON).
 *
 * The TSriDb interface offers the methods of pg-promise that sri4node and its applications use:
 * query, any, manyOrNone, many, one, oneOrNone, none, result, tx and task.
 *
 * A query object with a name ({ name, text, values }) runs as a named prepared statement, as in
 * pg-promise: see runNamedQuery.
 */
// eslint-disable-next-line import/no-unresolved -- a built-in module of Bun
import { SQL, type ReservedSQL } from "bun";
import pgTypes from "pg-types";
import { createHash } from "crypto";
import { AsyncLocalStorage } from "async_hooks";

/** pg-types with the OID as a number (its types only accept the built-in OIDs) */
const textTypes = pgTypes as unknown as {
  getTypeParser(oid: number, format: "text"): (value: string) => unknown;
  setTypeParser(oid: number, parser: (value: string) => unknown): void;
};

/** The parameters of a query: an array, or a single value that is not an array */
type TQueryValues = unknown;

/**
 * A query: the text, or an object with the text and the values.
 * With a name, the query is a prepared statement: on each connection it is prepared (and so
 * planned) once, and executed with the values after that. Use it for a query that runs often
 * and takes long to plan. One name stands for one text: when the text of a name changes, the
 * statement is prepared again.
 */
type TQuery = string | { text: string; values?: unknown[]; name?: string };

type TQueryResult = {
  rows: any[];
  rowCount: number;
  command: string;
};

/**
 * A database, a task (one connection) or a transaction.
 * The query methods have the same meaning as in pg-promise.
 */
interface TSriDb {
  query<T = any>(query: TQuery, values?: TQueryValues): Promise<T[]>;
  any<T = any>(query: TQuery, values?: TQueryValues): Promise<T[]>;
  manyOrNone<T = any>(query: TQuery, values?: TQueryValues): Promise<T[]>;
  /** One or more rows, an error when there is none */
  many<T = any>(query: TQuery, values?: TQueryValues): Promise<T[]>;
  /** Exactly one row, an error otherwise */
  one<T = any>(query: TQuery, values?: TQueryValues): Promise<T>;
  /** null when there is no row, an error when there is more than one */
  oneOrNone<T = any>(query: TQuery, values?: TQueryValues): Promise<T | null>;
  /** An error when the query returns rows */
  none(query: TQuery, values?: TQueryValues): Promise<null>;
  /** The rows, the number of rows (returned or written) and the command */
  result(query: TQuery, values?: TQueryValues): Promise<TQueryResult>;
  /**
   * Runs cb in a transaction: committed when cb resolves, rolled back when it rejects.
   * Inside a transaction this is a savepoint.
   */
  tx<T>(cb: (tx: TSriDb) => Promise<T>): Promise<T>;
  /** Runs cb on one connection of the pool */
  task<T>(cb: (t: TSriDb) => Promise<T>): Promise<T>;
  /**
   * Starts a transaction (a savepoint inside a transaction) that ends with commit or rollback.
   * rollback never fails: it also releases the connection when the database is gone.
   * @param mode for example 'ISOLATION LEVEL SERIALIZABLE READ ONLY'
   */
  begin(mode?: string): Promise<{
    tx: TSriDb;
    commit: () => Promise<void>;
    rollback: () => Promise<void>;
  }>;
  /** Takes a connection of the pool until release is called */
  connect(): Promise<{ t: TSriDb; release: () => Promise<void> }>;
  /**
   * Sends a NOTIFY (with pg_notify, so the channel can be any string).
   * In a transaction it is only delivered when the transaction commits.
   */
  notify(channel: string, payload?: string): Promise<void>;
}

/** A LISTEN registration of {@link TSriDatabase.listen} */
type TListenSubscription = {
  readonly channel: string;
  /** Stops listening; resolves once the channel is no longer subscribed */
  unlisten(): Promise<void>;
};

/** The database of the pool, which can also report on the pool and close it */
interface TSriDatabase extends TSriDb {
  /** max: the size of the pool, reserved: the connections in use */
  stats(): { max: number; reserved: number };
  close(): Promise<void>;
  /**
   * LISTENs on a channel. Resolves once the server has acknowledged the LISTEN.
   * All registrations share one dedicated connection (outside of the pool). When that connection
   * drops, it is reconnected (with exponential backoff) and every channel is subscribed again:
   * onListen is called every time the LISTEN is acknowledged, so after a reconnect it can catch up
   * on what was missed while the connection was down.
   * An error thrown (or a promise rejected) by onNotification or onListen is logged, it does not
   * stop the listening.
   */
  listen(
    channel: string,
    onNotification: (payload: string) => void | Promise<void>,
    onListen?: () => void | Promise<void>,
  ): Promise<TListenSubscription>;
}

/**
 * The database connection parameters. Most of them have the meaning they have in node-postgres.
 */
type TDatabaseConnectionParameters = {
  connectionString?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  /** true or TLS options; a mode such as 'require' or 'verify-full' is also accepted */
  ssl?: boolean | Record<string, unknown> | string;
  /** the size of the pool (default 16) */
  max?: number;
  /** how long to wait for a connection, both to open one and to get one of the pool (default 2s) */
  connectionTimeoutMillis?: number;
  /** after how long an unused connection is closed (default 4 hours) */
  idleTimeoutMillis?: number;
  /** sets application_name on every connection */
  application_name?: string;
  /** sets statement_timeout on every connection (milliseconds) */
  statement_timeout?: number;
  /** sets idle_in_transaction_session_timeout on every connection (milliseconds) */
  idle_in_transaction_session_timeout?: number;
  /**
   * The schema (or schemas, in that order) of the search_path of every connection.
   */
  schema?: string | string[];
  /**
   * Other run-time parameters to set on every connection, for example { random_page_cost: 1.1 }.
   * Prefer this to connectionInitSql: it costs nothing.
   */
  connection?: Record<string, string | number | boolean>;
  /**
   * SQL that runs once on every new connection, before it is used. Use connection instead
   * when it only sets parameters (SET ...).
   */
  connectionInitSql?: string;
};

// The PostgreSQL error code is in errno (code is Bun's own code): copy it to code, as in node-postgres,
// because sri4node and its applications check err.code (e.g. '23505', '25P02', '55P03')
function normalizeError(err: unknown): unknown {
  const e = err as { code?: string; errno?: unknown } | null;
  if (e && typeof e === "object" && typeof e.errno === "string" && /^[0-9A-Z]{5}$/.test(e.errno)) {
    try {
      Object.defineProperty(e, "bunCode", { value: e.code, enumerable: false, configurable: true });
      Object.defineProperty(e, "code", {
        value: e.errno,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } catch {
      // leave the error as it is
    }
  }
  return err;
}

/** For a promise whose rejection does not matter (e.g. the rollback of a broken connection) */
const ignoreError = () => undefined;

/** An error about the number of rows a query returned (like pg-promise's QueryResultError) */
class QueryResultError extends Error {
  query: string;
  received: number;
  constructor(message: string, query: string, received: number) {
    super(message);
    this.name = "QueryResultError";
    this.query = query;
    this.received = received;
  }
}

/** Escapes an element of an array literal (as node-postgres does) */
function arrayElementLiteral(value: unknown): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (Array.isArray(value)) {
    return arrayLiteral(value);
  }
  if (value instanceof Uint8Array) {
    return `"\\\\x${Buffer.from(value).toString("hex")}"`;
  }
  const text = String(prepareValue(value));
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function arrayLiteral(values: unknown[]): string {
  return `{${values.map(arrayElementLiteral).join(",")}}`;
}

/**
 * Converts a parameter the way node-postgres does: everything becomes text, except null and
 * binary data. The server infers the type of the text from the query.
 */
function prepareValue(value: unknown): string | Uint8Array | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return arrayLiteral(value);
  }
  if (typeof value === "object") {
    const toPostgres = (value as { toPostgres?: () => unknown }).toPostgres;
    if (typeof toPostgres === "function") {
      return prepareValue(toPostgres.call(value));
    }
    return JSON.stringify(value);
  }
  return String(value);
}

/** The values of a query as an array, accepting a single value as pg-promise did */
function valuesToArray(values: TQueryValues): unknown[] {
  if (values === undefined) {
    return [];
  }
  if (Array.isArray(values)) {
    return values;
  }
  if (
    values !== null &&
    typeof values === "object" &&
    Object.getPrototypeOf(values) === Object.prototype
  ) {
    throw new Error(
      "Named parameters (an object as values) are not supported: use $1, $2, ... and an array of values",
    );
  }
  return [values];
}

function normalizeQuery(
  query: TQuery,
  values: TQueryValues,
): { text: string; params: unknown[]; name?: string } {
  if (typeof query === "string") {
    return { text: query, params: valuesToArray(values) };
  }
  return { text: query.text, params: query.values ?? valuesToArray(values), name: query.name };
}

/** A literal for the debug log of a query */
function literalForLog(value: unknown): string {
  const prepared = prepareValue(value);
  if (prepared === null) {
    return "null";
  }
  if (prepared instanceof Uint8Array) {
    return `'\\x${Buffer.from(prepared).toString("hex")}'`;
  }
  return `'${prepared.replace(/'/g, "''")}'`;
}

/**
 * A parameter as an SQL literal (to EXECUTE a prepared statement). Like a parameter, it has no
 * type: the server converts it to the type it inferred for the parameter when it prepared it.
 * An escape string (E'...'), so the result does not depend on standard_conforming_strings.
 */
function sqlLiteral(value: unknown): string {
  const prepared = prepareValue(value);
  if (prepared === null) {
    return "NULL";
  }
  const text =
    prepared instanceof Uint8Array ? `\\x${Buffer.from(prepared).toString("hex")}` : prepared;
  if (text.includes("\0")) {
    // PostgreSQL text can not hold a NUL character (as a parameter it fails as well)
    throw new Error("A value of a prepared statement can not contain a NUL character");
  }
  return `E'${text.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

/**
 * The name of a prepared statement as an identifier. PostgreSQL cuts an identifier off after
 * 63 bytes, so that two long names would become the same: a longer name is replaced by a
 * hash of it (with the start of the name, to recognise it in pg_prepared_statements).
 */
function statementIdentifier(name: string): string {
  const identifier =
    Buffer.byteLength(name) <= 63
      ? name
      : `${name.slice(0, 20).replace(/[^\x20-\x7e]/g, "_")}_${createHash("sha256").update(name).digest("hex").slice(0, 40)}`;
  return `"${identifier.replace(/"/g, '""')}"`;
}

/**
 * The query with its parameters filled in, only meant for logging.
 * (The query itself is sent with separate parameters.)
 */
function formatQuery(text: string, params: unknown[] = []): string {
  return text.replace(/\$(\d+)/g, (match, n) => {
    const i = Number(n) - 1;
    return i >= 0 && i < params.length ? literalForLog(params[i]) : match;
  });
}

type TRawResult = Array<Array<Uint8Array | null>> & {
  count: number;
  command: string | null;
  columns: Array<{ name: string; type: number }> | null;
};

const textDecoder = new TextDecoder();

/** Converts the raw rows (every value as text) to objects with pg-types */
function parseRawResult(raw: TRawResult): TQueryResult {
  const columns = raw.columns ?? [];
  const parsers = columns.map((c) => textTypes.getTypeParser(c.type, "text"));
  const rows = Array.from(raw, (rawRow) => {
    const row: Record<string, unknown> = {};
    for (let i = 0; i < columns.length; i += 1) {
      const value = rawRow[i];
      row[columns[i].name] = value === null ? null : parsers[i](textDecoder.decode(value));
    }
    return row;
  });
  return { rows, rowCount: raw.count, command: raw.command ?? "" };
}

/**
 * Called with every query that is sent to the server (also BEGIN/COMMIT, PREPARE and EXECUTE),
 * before it is sent. sri4node sets it to log on debug channel "sql" (see common.ts).
 */
type TQueryLogger = (text: string, params: unknown[]) => void;
let queryLogger: TQueryLogger | undefined;
const queryLogSuppressed = new AsyncLocalStorage<boolean>();

/**
 * Sets (or with undefined: removes) the function that logs every query.
 * @returns the previous one (to put it back)
 */
function setQueryLogger(logger: TQueryLogger | undefined): TQueryLogger | undefined {
  const previous = queryLogger;
  queryLogger = logger;
  return previous;
}

/** Runs fn without logging its queries (for example the frequent health checks). */
function withoutQueryLog<T>(fn: () => Promise<T>): Promise<T> {
  return queryLogSuppressed.run(true, fn);
}

/**
 * Runs a query on a Bun.sql client (the pool or a reserved connection).
 * A query without parameters runs as a simple query, so it can hold several statements:
 * the result is the one of the last statement (as in pg-promise).
 */
async function runQuery(client: SQL, text: string, params: unknown[]): Promise<TQueryResult> {
  if (queryLogger !== undefined && queryLogSuppressed.getStore() !== true) {
    queryLogger(text, params);
  }
  try {
    const raw =
      params.length === 0
        ? await client.unsafe(text).simple().raw()
        : await client.unsafe(text, params.map(prepareValue)).raw();
    // several statements: an array of results (each one with its own count)
    const last =
      typeof (raw as unknown as TRawResult).count === "number"
        ? (raw as unknown as TRawResult)
        : (raw as unknown as TRawResult[])[(raw as unknown as TRawResult[]).length - 1];
    return parseRawResult(last);
  } catch (err) {
    throw normalizeError(err);
  }
}

/** Something that runs queries: the pool, or one connection */
type TRunner = (text: string, params: unknown[]) => Promise<TQueryResult>;

/** Runs a named query (a prepared statement) */
type TNamedRunner = (name: string, text: string, params: unknown[]) => Promise<TQueryResult>;

/** Takes a connection of the pool: resolves with the connection and its runners */
type TAcquire = () => Promise<{
  runner: TRunner;
  namedRunner: TNamedRunner;
  release: () => Promise<void>;
}>;

/**
 * The query methods on top of a runner.
 * @param runner runs one query
 * @param namedRunner runs one named query (a prepared statement)
 * @param acquire takes a connection of the pool for task and tx (undefined on a connection)
 * @param depth undefined outside a transaction, else the number of nested transactions
 */
function createDb(
  runner: TRunner,
  namedRunner: TNamedRunner,
  acquire: TAcquire | undefined,
  depth: number | undefined,
): TSriDb {
  const result = (query: TQuery, values?: TQueryValues) => {
    const { text, params, name } = normalizeQuery(query, values);
    return name === undefined ? runner(text, params) : namedRunner(name, text, params);
  };
  const rows = async (query: TQuery, values?: TQueryValues): Promise<any[]> =>
    (await result(query, values)).rows;
  const queryText = (query: TQuery) => (typeof query === "string" ? query : query.text);

  let savepointCounter = 0;

  const begin: TSriDb["begin"] = async (mode?: string) => {
    if (acquire) {
      // the pool: take a connection and start a transaction on it
      const { runner: connRunner, namedRunner: connNamedRunner, release } = await acquire();
      try {
        await connRunner(mode ? `BEGIN ${mode}` : "BEGIN", []);
      } catch (err) {
        await release();
        throw err;
      }
      let ended = false;
      return {
        tx: createDb(connRunner, connNamedRunner, undefined, 1),
        commit: async () => {
          if (ended) return;
          ended = true;
          try {
            await connRunner("COMMIT", []);
          } catch (err) {
            await connRunner("ROLLBACK", []).catch(ignoreError);
            throw err;
          } finally {
            await release();
          }
        },
        rollback: async () => {
          if (ended) return;
          ended = true;
          await connRunner("ROLLBACK", []).catch(ignoreError);
          await release();
        },
      };
    }
    if (depth === undefined) {
      // a task (one connection, no transaction): a transaction on the same connection
      await runner(mode ? `BEGIN ${mode}` : "BEGIN", []);
      let ended = false;
      return {
        tx: createDb(runner, namedRunner, undefined, 1),
        commit: async () => {
          if (ended) return;
          ended = true;
          try {
            await runner("COMMIT", []);
          } catch (err) {
            await runner("ROLLBACK", []).catch(ignoreError);
            throw err;
          }
        },
        rollback: async () => {
          if (ended) return;
          ended = true;
          await runner("ROLLBACK", []).catch(ignoreError);
        },
      };
    }
    // inside a transaction: a savepoint
    savepointCounter += 1;
    const savepoint = `sri4node_sp_${depth}_${savepointCounter}`;
    await runner(`SAVEPOINT ${savepoint}`, []);
    let ended = false;
    return {
      tx: createDb(runner, namedRunner, undefined, depth + 1),
      commit: async () => {
        if (ended) return;
        ended = true;
        await runner(`RELEASE SAVEPOINT ${savepoint}`, []);
      },
      rollback: async () => {
        if (ended) return;
        ended = true;
        await runner(`ROLLBACK TO SAVEPOINT ${savepoint}`, []).catch(ignoreError);
      },
    };
  };

  const db: TSriDb = {
    query: rows,
    any: rows,
    manyOrNone: rows,
    async many(query, values) {
      const r = await rows(query, values);
      if (r.length === 0) {
        throw new QueryResultError("No data returned from the query.", queryText(query), 0);
      }
      return r;
    },
    async one(query, values) {
      const r = await rows(query, values);
      if (r.length !== 1) {
        throw new QueryResultError(
          r.length === 0 ? "No data returned from the query." : "Multiple rows were not expected.",
          queryText(query),
          r.length,
        );
      }
      return r[0];
    },
    async oneOrNone(query, values) {
      const r = await rows(query, values);
      if (r.length > 1) {
        throw new QueryResultError("Multiple rows were not expected.", queryText(query), r.length);
      }
      return r.length === 0 ? null : r[0];
    },
    async none(query, values) {
      const r = await rows(query, values);
      if (r.length > 0) {
        throw new QueryResultError("No return data was expected.", queryText(query), r.length);
      }
      return null;
    },
    result,
    async tx(cb) {
      const { tx, commit, rollback } = await begin();
      let value;
      try {
        value = await cb(tx);
      } catch (err) {
        await rollback();
        throw err;
      }
      await commit();
      return value;
    },
    async task(cb) {
      if (!acquire) {
        // already on one connection
        return cb(db);
      }
      const { t, release } = await db.connect();
      try {
        return await cb(t);
      } finally {
        await release();
      }
    },
    begin,
    async notify(channel, payload) {
      await result("SELECT pg_notify($1, $2)", [channel, payload ?? ""]);
    },
    async connect() {
      if (!acquire) {
        return { t: db, release: async () => undefined };
      }
      const { runner: connRunner, namedRunner: connNamedRunner, release } = await acquire();
      return { t: createDb(connRunner, connNamedRunner, undefined, undefined), release };
    },
  };
  return db;
}

/**
 * The runner of a reserved connection: the queries run one after the other, also when they are
 * started at the same time (sri4node runs queries of one transaction in parallel).
 */
function connectionRunner(reserved: ReservedSQL): TRunner {
  let queue: Promise<unknown> = Promise.resolve();
  return (text, params) => {
    const run = queue.then(() => runQuery(reserved, text, params));
    queue = run.catch(ignoreError);
    return run;
  };
}

/** The prepared statements of one database connection: name -> text (once prepared) */
type TPreparedStatements = Map<string, { text: string; prepared: Promise<void> }>;

/**
 * The prepared statements of the connections of a pool. Bun.sql does not say which connection
 * a reservation gets, so a connection is known by its backend pid and the time it started
 * (a pid can be reused by a later connection).
 */
type TPreparedStatementsByConnection = Map<string, TPreparedStatements>;

/**
 * The named runner of a reserved connection.
 *
 * A named query runs as a prepared statement: PREPARE once per connection (with the types of the
 * parameters inferred by the server, as for a query with parameters), then EXECUTE with the
 * values as literals. Both run as simple queries, so the result comes as text and is parsed with
 * pg-types, exactly like the result of any other query. (Bun.sql's own prepared statements
 * would send some types in binary, and its prepare option holds for the whole pool.)
 *
 * The first named query on a reservation asks the server which connection it is.
 */
function connectionNamedRunner(
  runner: TRunner,
  byConnection: TPreparedStatementsByConnection,
  maxConnections: number,
): TNamedRunner {
  let statementsOfConnection: Promise<TPreparedStatements> | undefined;
  const getStatements = () => {
    statementsOfConnection ??= runner(
      `SELECT pg_backend_pid() || '/' || backend_start AS connection
       FROM pg_stat_activity WHERE pid = pg_backend_pid()`,
      [],
    ).then(({ rows }) => {
      const key: string = rows[0].connection;
      let statements = byConnection.get(key);
      if (statements === undefined) {
        statements = new Map();
        byConnection.set(key, statements);
        // forget the oldest connections, which are probably closed by now
        while (byConnection.size > 4 * maxConnections) {
          byConnection.delete(byConnection.keys().next().value as string);
        }
      }
      return statements;
    });
    // a failed lookup is asked again by the next named query
    statementsOfConnection.catch(() => {
      statementsOfConnection = undefined;
    });
    return statementsOfConnection;
  };

  return async (name, text, params) => {
    const statements = await getStatements();
    const identifier = statementIdentifier(name);
    let statement = statements.get(name);
    if (statement === undefined || statement.text !== text) {
      const redefine = statement !== undefined;
      const prepared = (async () => {
        if (redefine) {
          await runner(`DEALLOCATE ${identifier}`, []);
        }
        await runner(`PREPARE ${identifier} AS ${text}`, []);
      })();
      statement = { text, prepared };
      statements.set(name, statement);
      // when it fails, the next run prepares it again
      const current = statement;
      prepared.catch(() => {
        if (statements.get(name) === current) {
          statements.delete(name);
        }
      });
    }
    await statement.prepared;
    const args = params.length === 0 ? "" : `(${params.map(sqlLiteral).join(", ")})`;
    return runner(`EXECUTE ${identifier}${args}`, []);
  };
}

const CONNECTION_INIT_DONE = "sri4node.connection_init_done";

/**
 * Creates the pool of connections to the database.
 */
function createDatabase(cn: TDatabaseConnectionParameters): TSriDatabase {
  const max = cn.max ?? 16;
  const connectionTimeoutMillis = cn.connectionTimeoutMillis ?? 2_000;
  const idleTimeoutMillis = cn.idleTimeoutMillis ?? 14_400_000;

  const connection: Record<string, string | number | boolean> = {};
  if (cn.schema !== undefined) {
    const schemas = Array.isArray(cn.schema) ? cn.schema : [cn.schema];
    connection.search_path = schemas.map((s) => `"${s.replace(/"/g, '""')}"`).join(", ");
  }
  if (cn.application_name !== undefined) {
    connection.application_name = cn.application_name;
  }
  if (cn.statement_timeout !== undefined) {
    connection.statement_timeout = cn.statement_timeout;
  }
  if (cn.idle_in_transaction_session_timeout !== undefined) {
    connection.idle_in_transaction_session_timeout = cn.idle_in_transaction_session_timeout;
  }
  Object.assign(connection, cn.connection);

  const options = {
    max,
    idleTimeout: Math.max(1, Math.round(idleTimeoutMillis / 1000)),
    connectionTimeout: Math.max(1, Math.round(connectionTimeoutMillis / 1000)),
    prepare: false,
    connection,
    ...(cn.ssl !== undefined ? { tls: cn.ssl } : {}),
    ...(cn.host !== undefined ? { hostname: cn.host } : {}),
    ...(cn.port !== undefined ? { port: cn.port } : {}),
    ...(cn.database !== undefined ? { database: cn.database } : {}),
    ...(cn.user !== undefined ? { username: cn.user } : {}),
    ...(cn.password !== undefined ? { password: cn.password } : {}),
  };
  const sql =
    cn.connectionString !== undefined
      ? new SQL(cn.connectionString, options as any)
      : new SQL(options as any);

  let reservedCount = 0;
  const preparedStatements: TPreparedStatementsByConnection = new Map();

  const acquire: TAcquire = async () => {
    const reserved = await sql.reserve({ signal: AbortSignal.timeout(connectionTimeoutMillis) });
    reservedCount += 1;
    let released = false;
    const release = async () => {
      if (!released) {
        released = true;
        reservedCount -= 1;
        await reserved.release();
      }
    };
    const runner = connectionRunner(reserved);
    const namedRunner = connectionNamedRunner(runner, preparedStatements, max);
    if (cn.connectionInitSql !== undefined) {
      // run connectionInitSql once on each connection: a setting marks the connection as done
      try {
        const { rows } = await runner(
          `SELECT current_setting('${CONNECTION_INIT_DONE}', true) AS done`,
          [],
        );
        if (rows[0]?.done !== "true") {
          await runner(cn.connectionInitSql, []);
          await runner(`SET ${CONNECTION_INIT_DONE} = 'true'`, []);
        }
      } catch (err) {
        await release();
        throw err;
      }
    }
    return { runner, namedRunner, release };
  };

  // without connectionInitSql a query on the pool can use any free connection
  const poolRunner: TRunner =
    cn.connectionInitSql === undefined
      ? (text, params) => runQuery(sql, text, params)
      : async (text, params) => {
          const { runner, release } = await acquire();
          try {
            return await runner(text, params);
          } finally {
            await release();
          }
        };

  // a named query needs to know its connection: it runs on a reserved one
  const poolNamedRunner: TNamedRunner = async (name, text, params) => {
    const { namedRunner, release } = await acquire();
    try {
      return await namedRunner(name, text, params);
    } finally {
      await release();
    }
  };

  return {
    ...createDb(poolRunner, poolNamedRunner, acquire, undefined),
    stats: () => ({ max, reserved: reservedCount }),
    close: () => sql.close(),
    listen: async (channel, onNotification, onListen) => {
      // Bun reports an error thrown by these callbacks as an uncaught exception
      const guard =
        (what: string, cb: (...args: any[]) => void | Promise<void>) =>
        (...args: any[]) => {
          Promise.resolve()
            .then(() => cb(...args))
            .catch((err) => {
              console.error(`[sri4node] ${what} of LISTEN ${channel} failed:`, err);
            });
        };
      const subscription = await sql.listen(
        channel,
        guard("onNotification", onNotification),
        onListen ? guard("onListen", onListen) : undefined,
      );
      return { channel, unlisten: () => subscription.unlisten() };
    },
  };
}

/**
 * The parsers sri4node registers in pg-types (and so for every query).
 */
function registerSri4nodeTypeParsers() {
  // node-postgres assumes values of type 'timestamp without time zone' are in local time.
  // sri4node stores UTC (input arrives in UTC), so append 'Z' before conversion to a Date.
  pgTypes.setTypeParser(1114, (s: string) => new Date(`${s}Z`));

  // timestamptz: an ISO string with the microseconds (a Date only has milliseconds)
  pgTypes.setTypeParser(1184, (s: string) => {
    const match = s.match(/\.\d\d\d(\d{0,3})\+/);
    const microseconds = match !== null ? match[1] : "";
    const isoWithoutMicroseconds = new Date(s).toISOString();
    return `${isoWithoutMicroseconds.substring(0, isoWithoutMicroseconds.length - 1) + microseconds}Z`;
  });

  pgTypes.setTypeParser(20, BigInt);
  pgTypes.setTypeParser(1700, (val: string) => parseFloat(val));
  (BigInt.prototype as any).toJSON = function () {
    return this.toString();
  };
}

export {
  TSriDb,
  TSriDatabase,
  TListenSubscription,
  TDatabaseConnectionParameters,
  TQuery,
  TQueryResult,
  QueryResultError,
  createDatabase,
  registerSri4nodeTypeParsers,
  formatQuery,
  prepareValue,
  setQueryLogger,
  withoutQueryLog,
  pgTypes,
  textTypes,
};
