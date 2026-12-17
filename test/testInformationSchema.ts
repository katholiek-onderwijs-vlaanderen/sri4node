import assert from "assert";
import { groupBy, uniq } from "../js/objectUtils";
import { debug, tableFromMapping } from "../js/common";
import { informationSchema } from "../js/informationSchema";

import * as context from "./context";
import { TSriServerInstance } from "../sri4node";
import { customEnumArrayParser } from "./context/sharedTestState";

export default function (testContext: { sriServerInstance: null | TSriServerInstance }) {
  describe("Information Schema", () => {
    it("should correctly show text columns", async () => {
      const configuration = context.getConfiguration();
      const is = await informationSchema(
        (testContext.sriServerInstance as TSriServerInstance).db,
        configuration,
      );
      const { type } = is["/communities"].zipcode;
      debug("mocha", `type : ${type}`);
      assert.equal(type, "text");
    });

    it("should correctly show the element type of array columns", async () => {
      const configuration = context.getConfiguration();
      const is = await informationSchema(
        (testContext.sriServerInstance as TSriServerInstance).db,
        configuration,
      );
      const { texts, publications, numbers } = is["/alldatatypes"];
      assert.deepEqual(texts, { type: "ARRAY", element_type: "text" });
      assert.deepEqual(publications, {
        type: "ARRAY",
        element_type: "timestamp with time zone",
      });
      assert.deepEqual(numbers, { type: "ARRAY", element_type: "numeric" });
    });

    it("should give the type name of columns of a user-defined type (enum)", async () => {
      const configuration = context.getConfiguration();
      const is = await informationSchema(
        (testContext.sriServerInstance as TSriServerInstance).db,
        configuration,
      );
      const { textenum, textenums } = is["/alldatatypes"];
      assert.deepEqual(textenum, {
        type: "USER-DEFINED",
        element_type: null,
        user_defined_type: "sri4node.operationenum",
      });
      assert.deepEqual(textenums, {
        type: "ARRAY",
        element_type: "USER-DEFINED",
        user_defined_type: "sri4node._operationenum",
      });
    });

    it("should keep a parser for an array of a user-defined type that the application registered", async () => {
      const { db } = testContext.sriServerInstance as TSriServerInstance;
      const { oid } = await db.one(
        "SELECT 'sri4node._operationenum'::regtype::oid::integer AS oid",
      );
      // registered in a startUp hook in test/context.ts, before sri4node registers its own parsers
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const pgTypes = require("pg").types;
      assert.equal(pgTypes.getTypeParser(oid, "text"), customEnumArrayParser);
    });

    it("should return the same as information_schema.element_types for every column", async () => {
      const { db } = testContext.sriServerInstance as TSriServerInstance;
      const configuration = context.getConfiguration();
      const is = await informationSchema(db, configuration);

      // the query that was used before (slow on databases with a large catalog)
      const schema = configuration.databaseConnectionParameters.schema as string;
      const tableNames = uniq(configuration.resources.map((m) => tableFromMapping(m)));
      const rows: Array<Record<string, string>> = await db.any(
        `SELECT c.table_name, c.column_name, c.data_type, e.data_type AS element_type
           FROM information_schema.columns c
           LEFT JOIN information_schema.element_types e
             ON ((c.table_catalog, c.table_schema, c.table_name, 'TABLE', c.dtd_identifier)
                = (e.object_catalog, e.object_schema, e.object_name, e.object_type, e.collection_type_identifier))
          WHERE c.table_schema = $1 AND c.table_name IN ($2:csv)`,
        [schema, tableNames],
      );
      const rowsByTable = groupBy(rows, (r) => r.table_name);

      configuration.resources
        .filter((mapping) => !mapping.onlyCustom)
        .forEach((mapping) => {
          const expected = Object.fromEntries(
            rowsByTable[tableFromMapping(mapping)].map((r) => [
              r.column_name,
              { type: r.data_type, element_type: r.element_type },
            ]),
          );
          // user_defined_type is not part of information_schema.element_types: leave it out
          const actual = Object.fromEntries(
            Object.entries(is[mapping.type]).map(([column, { user_defined_type: _udt, ...c }]) => [
              column,
              c,
            ]),
          );
          assert.deepEqual(actual, expected, `mismatch for ${mapping.type}`);
        });
    });
  });
}
