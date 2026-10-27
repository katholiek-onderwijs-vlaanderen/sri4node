import _ from "lodash";
import { IDatabase } from "pg-promise";
import * as common from "./common";
import { TPreparedSql, TResourceDefinition } from "./typeDefinitions";
import { ParsedUrlQuery } from "querystring";
import { SriError } from "./typeDefinitions";

// Values are passed as bind parameters, so this check is NOT a security measure:
// it only rejects obviously invalid input (empty values, whitespace, control chars).
// Keep it permissive to stay backwards compatible (e.g. 'request.v2').
const TYPE_PATTERN = /^[^\s,\u0000-\u001f]+$/;
const KEY_PATTERN = /^[A-Za-z0-9_-]+$/; // or a strict uuid regex if all keys are uuids

/**
 * Splits a comma separated query parameter and validates every item.
 * Throws a 400 when an item is empty or contains unexpected characters.
 */
function parseList(value: string, parameter: string, pattern: RegExp): string[] {
  const items = value.split(",").map((v) => v.trim());
  const invalid = items.filter((v) => !pattern.test(v));
  if (invalid.length > 0) {
    throw new SriError({
      status: 400,
      errors: [
        {
          code: "invalid.query.parameter",
          parameter,
          value: invalid,
          message: `Invalid value(s) for '${parameter}': only ${pattern.source} is allowed.`,
        },
      ],
    });
  }
  return items;
}

/** '/persons/abc' -> 'abc' (permalinks are allowed, the key is validated) */
function parseKeyList(value: string, parameter: string): string[] {
  return parseList(
    value
      .split(",")
      .map((v) => v.split("/").pop() ?? "")
      .join(","),
    parameter,
    KEY_PATTERN,
  );
}

function fromTypesFilter(
  value: string,
  select: TPreparedSql,
  _key: string,
  _database: IDatabase<unknown>,
  _doCount: boolean,
  mapping: TResourceDefinition,
  _urlParameters: ParsedUrlQuery,
) {
  let sql;
  let fromCondition;
  let whereCondition;
  let fromTable;
  let types: string[];

  if (value && mapping.map?.from?.references) {
    fromCondition = select.text.split(" from")[1];
    whereCondition = fromCondition.split("where")[1];
    fromCondition = fromCondition.split("where")[0];

    const table = common.tableFromMapping(mapping);
    types = parseList(value, "fromTypes", TYPE_PATTERN);
    fromTable =
      mapping.map.from.references.split("/")[mapping.map.from.references.split("/").length - 1];

    sql =
      select.text.indexOf("count") !== -1
        ? `select count(distinct ${table}.*)`
        : `select distinct ${table}.*`;
    sql += ` from ${fromCondition} JOIN ${fromTable} c on c.key = ${table}.from `;
    sql += ` where ${whereCondition}`;

    select.text = sql;
    select.sql(" AND c.type in (").array(types).sql(`) AND c."$$meta.deleted" = false `);
  }
}

function toTypesFilter(
  value: string,
  select: TPreparedSql,
  _key: string,
  _database: IDatabase<unknown>,
  _doCount: boolean,
  mapping: TResourceDefinition,
  _urlParameters: ParsedUrlQuery,
) {
  let sql;
  let fromCondition;
  let whereCondition;
  let toTable: string;
  let types: string[];

  if (value && mapping.map?.to?.references) {
    fromCondition = select.text.split(" from")[1];
    whereCondition = fromCondition.split("where")[1];
    fromCondition = fromCondition.split("where")[0];

    const table = common.tableFromMapping(mapping);
    types = parseList(value, "toTypes", TYPE_PATTERN);
    toTable = mapping.map.to.references.split("/")[mapping.map.to.references.split("/").length - 1];

    sql =
      select.text.indexOf("count") !== -1
        ? `select count(distinct ${table}.*)`
        : `select distinct ${table}.*`;
    sql += ` FROM ${fromCondition} JOIN ${toTable} c2 on c2.key = ${table}.to `;
    sql += ` where ${whereCondition}`;

    select.text = sql;
    select.sql(" AND c2.type in (").array(types).sql(`) AND c2."$$meta.deleted" = false `);
  }
}

function fromsFilter(
  value: string,
  select: TPreparedSql,
  _key: string,
  _database: IDatabase<unknown>,
  _doCount: boolean,
  mapping: TResourceDefinition,
  _urlParameters: ParsedUrlQuery,
) {
  if (value) {
    const table = common.tableFromMapping(mapping);

    const froms = parseKeyList(value, "froms");

    select.sql(` AND ${table}.from in (`).array(froms).sql(")");
  }
}

function tosFilter(
  value: string,
  select: TPreparedSql,
  _key: string,
  _database: IDatabase<unknown>,
  _doCount: boolean,
  mapping: TResourceDefinition,
  _urlParameters: ParsedUrlQuery,
) {
  if (value) {
    const table = common.tableFromMapping(mapping);

    const tos = parseKeyList(value, "tos");

    select.sql(` AND ${table}.to in (`).array(tos).sql(")");
  }
}

export {
  fromTypesFilter as fromTypes,
  toTypesFilter as toTypes,
  tosFilter as tos,
  fromsFilter as froms,
};
