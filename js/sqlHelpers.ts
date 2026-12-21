/**
 * Builds multi-row INSERT and UPDATE statements (replaces pg-promise's helpers.insert/update).
 * Every value is a parameter; a column can have a cast, which is applied to each of its values.
 */

/** A column of a multi-row statement */
type TColumn = {
  name: string;
  /** a PostgreSQL type the value is cast to, e.g. 'timestamptz' or 'integer[]' */
  cast?: string;
  /** only a condition (as in pg-promise): in the VALUES of an update, not in its SET */
  cnd?: boolean;
};

/** The columns of a table for a multi-row statement */
type TColumnSet = { table: string; columns: TColumn[] };

type TStatement = { text: string; values: unknown[] };

/** PostgreSQL allows at most 65535 parameters in one statement */
const MAX_PARAMS = 65_535;

const quoteIdentifier = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** The rows in chunks that each stay below the limit on the number of parameters */
function chunk<T>(rows: T[], columnCount: number): T[][] {
  const size = Math.max(1, Math.floor(MAX_PARAMS / Math.max(1, columnCount)));
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += size) {
    chunks.push(rows.slice(i, i + size));
  }
  return chunks;
}

/** '($1::type,$2,...),(...)' and the values, for the given rows and columns */
function valuesList(rows: Array<Record<string, unknown>>, columns: TColumn[]) {
  const values: unknown[] = [];
  const tuples = rows.map((row) => {
    const placeholders = columns.map((c) => {
      const value = row[c.name];
      values.push(value === undefined ? null : value);
      return c.cast ? `$${values.length}::${c.cast}` : `$${values.length}`;
    });
    return `(${placeholders.join(",")})`;
  });
  return { text: tuples.join(","), values };
}

/**
 * INSERT INTO "table"("a","b") VALUES ($1,$2::type),(...)
 * @returns one statement per chunk of rows
 */
function buildInsert(rows: Array<Record<string, unknown>>, cs: TColumnSet): TStatement[] {
  const columnNames = cs.columns.map((c) => quoteIdentifier(c.name)).join(",");
  return chunk(rows, cs.columns.length).map((part) => {
    const { text, values } = valuesList(part, cs.columns);
    return {
      text: `INSERT INTO ${quoteIdentifier(cs.table)}(${columnNames}) VALUES ${text}`,
      values,
    };
  });
}

/**
 * UPDATE "table" AS t SET "a"=v."a",... FROM (VALUES (...),(...)) AS v("key","a",...)
 * followed by the where clause (which can use t and v, e.g. 'WHERE v.key = t.key').
 * @returns one statement per chunk of rows
 */
function buildUpdate(
  rows: Array<Record<string, unknown>>,
  cs: TColumnSet,
  where: string,
): TStatement[] {
  const setClause = cs.columns
    .filter((c) => !c.cnd)
    .map((c) => `${quoteIdentifier(c.name)}=v.${quoteIdentifier(c.name)}`)
    .join(",");
  const valueNames = cs.columns.map((c) => quoteIdentifier(c.name)).join(",");
  return chunk(rows, cs.columns.length).map((part) => {
    const { text, values } = valuesList(part, cs.columns);
    return {
      text: `UPDATE ${quoteIdentifier(cs.table)} AS t SET ${setClause} FROM (VALUES ${text}) AS v(${valueNames}) ${where}`,
      values,
    };
  });
}

export { TColumn, TColumnSet, TStatement, buildInsert, buildUpdate, quoteIdentifier };
