import { assert } from "chai";
import { toEscapedStringLiteral } from "../../js/defaultFilter";
import { TSriServerInstance } from "../../sri4node";

module.exports = function (testContext: { sriServerInstance: null | TSriServerInstance }) {
  describe("toEscapedStringLiteral", () => {
    const payloads = [
      "simple",
      "x' OR 'a'='a",
      "x')) IS NULL OR (('a",
      "x\\' OR 'a'='a",
      "x\\')) IS NULL OR (('a",
      "back\\slash",
      "trailing\\",
      "''''",
      "\\\\''\\",
      "x'; DROP TABLE jsonb; --",
      "newline\nand\ttab",
      "unicode é 🚀",
      "",
    ];

    payloads.forEach((s) => {
      it(`round-trips ${JSON.stringify(s)} through postgres`, async () => {
        const db = testContext.sriServerInstance!.db;
        // the literal must be parsed by postgres as exactly the original string
        const row = await db.one(`SELECT ${toEscapedStringLiteral(s)} AS v`);
        assert.strictEqual(row.v, s);
      });
    });

    [false, true].forEach((scs) => {
      it(`is independent of standard_conforming_strings=${scs ? "on" : "off"}`, async () => {
        const db = testContext.sriServerInstance!.db;
        await db.task(async (t) => {
          await t.none(`SET LOCAL standard_conforming_strings = ${scs ? "on" : "off"}`);
          for (const s of payloads) {
            const row = await t.one(`SELECT ${toEscapedStringLiteral(s)} AS v`);
            assert.strictEqual(row.v, s);
          }
        });
      });
    });

    it("used as a json key, an injection payload is only a (non-existing) property name", async () => {
      const db = testContext.sriServerInstance!.db;
      const payload = "x')) IS NULL OR (('a";
      // same shape as filterJson builds: ((col)::json->>'<segment>')
      const rows = await db.any(
        `SELECT v FROM (VALUES ('{"a":1}'::json), ('{"b":2}'::json)) AS t(v)
         WHERE (((v)::json->>${toEscapedStringLiteral(payload)})) = 'whatever'`,
      );
      assert.lengthOf(rows, 0);
    });

    it("finds a property whose name really contains quotes/backslashes", async () => {
      const db = testContext.sriServerInstance!.db;
      const key = "we'ird\\key";
      const row = await db.one(`SELECT ($1::json->>${toEscapedStringLiteral(key)}) AS v`, [
        JSON.stringify({ [key]: "found" }),
      ]);
      assert.strictEqual(row.v, "found");
    });
  });
};
