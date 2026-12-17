/*
Utility function for reading the information schema
of the database. Creates a global cache, and assumes
the information schema does not change at runtime.

It returns a 2-dimensional associative array that
can be accessed like this :

var is = require('./informationSchema')(database, configuration, logverbose);
var type = is['/communities']['phone'];
if(type === 'text') {
  // do something.
}
*/
import { groupBy, uniq } from "./objectUtils";

import { prepareSQL } from "./queryObject";
import * as common from "./common";
import { TInformationSchema, TSriConfig } from "./typeDefinitions";
import { IDatabase } from "pg-promise";

/**
 * Assumes that sriConfig.databaseConnectionParameters.schema is set to a single string !!!
 *
 */
async function informationSchema(
  db: IDatabase<unknown>,
  sriConfig: TSriConfig,
): Promise<TInformationSchema> {
  const tableNames = uniq(sriConfig.resources.map((mapping) => common.tableFromMapping(mapping)));
  const query = prepareSQL("information-schema");
  const { schema } = sriConfig.databaseConnectionParameters;
  let schemaParam = "public";
  if (Array.isArray(schema)) {
    // eslint-disable-next-line prefer-destructuring
    schemaParam = schema[0];
    // prefer-destructuring would make this kind of ugly
    // ([schemaParam] = schema);
  } else if (typeof schema === "function") {
    schemaParam = (await schema(db))?.toString() || schemaParam;
  } else if (schema) {
    schemaParam = schema;
  }

  if (tableNames.length === 0) {
    // avoid useless query (which will fail as well)
    return {};
  }

  // The element type of array columns is looked up in pg_catalog directly (same result as
  // information_schema.element_types.data_type for table columns: the element type name when it lives
  // in pg_catalog, 'USER-DEFINED' otherwise). Joining information_schema.element_types instead makes
  // the planner re-evaluate the whole columns view per row: on a database with a large catalog that
  // took 18s+ (and > 60s under load), making the server fail at startup on a statement_timeout.
  //
  // For a column of a user-defined type (e.g. an enum) data_type is 'USER-DEFINED', which can not be
  // used in a cast. user_defined_type is the schema-qualified, quoted name of the column's type
  // (for an array of a user-defined type: the array type, e.g. "myschema"."_myenum").
  query
    .sql(
      `SELECT c.table_name, c.column_name, c.data_type,
          CASE WHEN c.data_type = 'USER-DEFINED' OR (c.data_type = 'ARRAY' AND c.udt_schema <> 'pg_catalog')
            THEN quote_ident(c.udt_schema) || '.' || quote_ident(c.udt_name)
          END AS user_defined_type,
          (SELECT CASE WHEN etn.nspname = 'pg_catalog' THEN format_type(et.oid, NULL) ELSE 'USER-DEFINED' END
             FROM pg_catalog.pg_namespace n
             JOIN pg_catalog.pg_class cl ON cl.relnamespace = n.oid
             JOIN pg_catalog.pg_attribute a ON a.attrelid = cl.oid
             JOIN pg_catalog.pg_type at ON at.oid = a.atttypid
             JOIN pg_catalog.pg_type et ON et.oid = at.typelem
             JOIN pg_catalog.pg_namespace etn ON etn.oid = et.typnamespace
            WHERE n.nspname = c.table_schema
              AND cl.relname = c.table_name
              AND a.attnum = c.dtd_identifier::integer
              AND at.typelem <> 0 AND at.typlen = -1
          ) AS element_type
          FROM information_schema.columns c
          WHERE table_schema = `,
    )
    .param(schemaParam)
    .sql(` AND`)
    .valueIn("c.table_name", tableNames);

  const rows: Array<{
    table_name: string;
    column_name: string;
    data_type: string;
    element_type: string | null;
    user_defined_type: string | null;
  }> = await common.pgExec(db, query);
  const rowsByTable = groupBy(rows, (r) => r.table_name);

  return Object.fromEntries(
    sriConfig.resources
      .filter((mapping) => !mapping.onlyCustom)
      .map((mapping) => {
        return [
          mapping.type,
          Object.fromEntries(
            rowsByTable[common.tableFromMapping(mapping)].map((c) => [
              c.column_name,
              {
                type: c.data_type,
                element_type: c.element_type,
                ...(c.user_defined_type ? { user_defined_type: c.user_defined_type } : {}),
              },
            ]),
          ),
        ];
      }),
  ) as TInformationSchema; // the rows follow the shape of TInformationSchema (cfr. the query)
}

export { informationSchema };
