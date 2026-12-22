import { assert } from "chai";
import {
  createDatabase,
  formatQuery,
  setQueryLogger,
  withoutQueryLog,
  type TSriDatabase,
  type TSriDb,
} from "../js/db";
import { getConfiguration } from "./context";

/** The prepared statements of the connection the query runs on */
const preparedOnConnection = async (t: TSriDb, name: string) =>
  t.any("SELECT name, statement, prepare_time FROM pg_prepared_statements WHERE name = $1", [name]);

export default function () {
  describe("Named queries (prepared statements)", () => {
    let db: TSriDatabase;

    before(() => {
      db = createDatabase({ ...getConfiguration().databaseConnectionParameters, max: 2 });
    });

    after(async () => {
      await db.close();
    });

    const typesQuery = `SELECT $1::int AS i, $2::boolean AS b, $3::timestamptz AS ts, $4::jsonb AS j,
      $5::text AS t, $6::text[] AS a, $7::bigint AS big, $8::numeric AS n, $9::text AS nul`;
    const typesValues = [
      42,
      true,
      new Date("2026-12-22T10:00:00.123Z"),
      { a: 1, s: "it's" },
      "quote ' backslash \\ dollar $1 and newline\n",
      ["x", "y'z", 'q"', "b\\s"],
      9007199254740993n,
      12.5,
      null,
    ];

    it("returns the same rows (with the same types) as the query without a name", async () => {
      const unnamed = await db.any({ text: typesQuery, values: typesValues });
      const named = await db.any({
        name: "sri4node_test_types",
        text: typesQuery,
        values: typesValues,
      });
      assert.deepEqual(named, unnamed);
      assert.strictEqual(named[0].b, true);
      assert.strictEqual(named[0].big, 9007199254740993n);
      assert.strictEqual(named[0].nul, null);
    });

    it("infers the type of a parameter from the query, as for a query without a name", async () => {
      const text = `SELECT x FROM (VALUES ('b635ea6e-4eba-11ec-b32f-3b3af2c945cf'::uuid), (NULL))
        AS v(x) WHERE x = $1`;
      const rows = await db.any({
        name: "sri4node_test_uuid",
        text,
        values: ["b635ea6e-4eba-11ec-b32f-3b3af2c945cf"],
      });
      assert.deepEqual(rows, [{ x: "b635ea6e-4eba-11ec-b32f-3b3af2c945cf" }]);
    });

    it("prepares once per connection, and executes the prepared statement after that", async () => {
      const { t, release } = await db.connect();
      try {
        const text = "SELECT $1::int + 1 AS n";
        assert.deepEqual(await t.any({ name: "sri4node_test_once", text, values: [1] }), [
          { n: 2 },
        ]);
        const [first] = await preparedOnConnection(t, "sri4node_test_once");
        assert.isDefined(first, "the statement is prepared on the connection");
        assert.deepEqual(await t.any({ name: "sri4node_test_once", text, values: [2] }), [
          { n: 3 },
        ]);
        const [second] = await preparedOnConnection(t, "sri4node_test_once");
        assert.deepEqual(second.prepare_time, first.prepare_time, "it was not prepared again");
      } finally {
        await release();
      }
    });

    it("prepares again when the text of a name changes", async () => {
      await db.task(async (t) => {
        assert.deepEqual(await t.any({ name: "sri4node_test_change", text: "SELECT 1 AS n" }), [
          { n: 1 },
        ]);
        assert.deepEqual(await t.any({ name: "sri4node_test_change", text: "SELECT 2 AS n" }), [
          { n: 2 },
        ]);
      });
    });

    it("keeps names apart that only differ after 63 characters (where PostgreSQL cuts off)", async () => {
      const base = `ps_${"x".repeat(70)}`;
      await db.task(async (t) => {
        const all = await t.one({ name: `${base}_all`, text: "SELECT 'all' AS which" });
        const one = await t.one({ name: `${base}_one`, text: "SELECT 'one' AS which" });
        assert.deepEqual([all.which, one.which], ["all", "one"]);
        assert.deepEqual(
          (await t.one({ name: `${base}_all`, text: "SELECT 'all' AS which" })).which,
          "all",
        );
      });
    });

    it("runs named queries started at the same time on one connection", async () => {
      await db.task(async (t) => {
        const results = await Promise.all(
          [1, 2, 3, 4, 5].map((i) =>
            t.one({
              name: "sri4node_test_parallel",
              text: "SELECT $1::int * 10 AS n",
              values: [i],
            }),
          ),
        );
        assert.deepEqual(
          results.map((r) => r.n),
          [10, 20, 30, 40, 50],
        );
      });
    });

    it("works in a transaction, also after the transaction that prepared it was rolled back", async () => {
      const { t, release } = await db.connect();
      try {
        try {
          await t.tx(async (tx) => {
            await tx.any({
              name: "sri4node_test_rollback",
              text: "SELECT $1::int AS n",
              values: [1],
            });
            throw new Error("roll back");
          });
        } catch (err) {
          assert.equal((err as Error).message, "roll back");
        }
        const rows = await t.tx((tx) =>
          tx.any({ name: "sri4node_test_rollback", text: "SELECT $1::int AS n", values: [2] }),
        );
        assert.deepEqual(rows, [{ n: 2 }]);
      } finally {
        await release();
      }
    });

    it("throws the error of an invalid query, and prepares it again with a corrected text", async () => {
      await db.task(async (t) => {
        try {
          await t.any({ name: "sri4node_test_invalid", text: "SELECT FROM WHERE" });
          assert.fail("the invalid query did not fail");
        } catch (err) {
          assert.equal((err as { code?: string }).code, "42601");
        }
        assert.deepEqual(await t.any({ name: "sri4node_test_invalid", text: "SELECT 3 AS n" }), [
          { n: 3 },
        ]);
      });
    });

    it("works with one, oneOrNone and none, and gives the query text in a QueryResultError", async () => {
      const q = {
        name: "sri4node_test_methods",
        text: "SELECT n FROM generate_series(1, $1::int) n",
      };
      assert.deepEqual(await db.one({ ...q, values: [1] }), { n: 1 });
      assert.isNull(await db.oneOrNone({ ...q, values: [0] }));
      try {
        await db.none({ ...q, values: [2] });
        assert.fail("none did not fail");
      } catch (err) {
        assert.equal((err as { query?: string }).query, q.text);
      }
    });
  });

  describe("Query logging", () => {
    let db: TSriDatabase;
    let logged: string[];
    let sri4nodeLogger: ReturnType<typeof setQueryLogger>;

    before(() => {
      db = createDatabase({ ...getConfiguration().databaseConnectionParameters, max: 1 });
    });

    beforeEach(() => {
      logged = [];
      sri4nodeLogger = setQueryLogger((text, params) => logged.push(formatQuery(text, params)));
    });

    afterEach(() => {
      setQueryLogger(sri4nodeLogger);
    });

    after(async () => {
      await db.close();
    });

    it("sri4node logs the queries of the db (on channel sql)", () => {
      assert.isFunction(sri4nodeLogger);
    });

    it("logs every query with its parameters, also transactions and prepared statements", async () => {
      await db.tx(async (tx) => {
        await tx.any("SELECT $1::int AS i, $2::text AS t", [7, "it's"]);
        await tx.any({ name: "sri4node_test_log", text: "SELECT $1::int AS i", values: [8] });
      });
      assert.include(logged, "BEGIN");
      assert.include(logged, "SELECT '7'::int AS i, 'it''s'::text AS t");
      assert.include(logged, 'PREPARE "sri4node_test_log" AS SELECT $1::int AS i');
      assert.include(logged, "EXECUTE \"sri4node_test_log\"(E'8')");
      assert.include(logged, "COMMIT");
      assert.isBelow(logged.indexOf("BEGIN"), logged.indexOf("COMMIT"));
    });

    it("does not log the queries run by withoutQueryLog", async () => {
      await withoutQueryLog(() => db.any("SELECT 1 AS not_logged"));
      await db.any("SELECT 2 AS logged");
      assert.deepEqual(logged, ["SELECT 2 AS logged"]);
    });
  });
}
