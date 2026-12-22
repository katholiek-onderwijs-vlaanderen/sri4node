import { assert } from "chai";
import { createDatabase, type TSriDatabase } from "../js/db";
import { getConfiguration } from "./context";

/** Waits until check() returns true, or fails after timeoutMs */
async function waitFor(check: () => boolean, what: string, timeoutMs = 5000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timeout after ${timeoutMs}ms waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default function () {
  describe("LISTEN / NOTIFY (db.listen and db.notify)", () => {
    let db: TSriDatabase;

    before(() => {
      db = createDatabase({ ...getConfiguration().databaseConnectionParameters, max: 2 });
    });

    after(async () => {
      await db.close();
    });

    it("a notify on the pool reaches the listener, with its payload", async () => {
      const received: string[] = [];
      const subscription = await db.listen("sri4node test channel", (payload) => {
        received.push(payload);
      });
      try {
        await db.notify("sri4node test channel", "hello");
        await db.notify("sri4node test channel");
        await waitFor(() => received.length === 2, "2 notifications");
        assert.deepEqual(received, ["hello", ""]);
      } finally {
        await subscription.unlisten();
      }
    });

    it("a notify in a transaction is only delivered on commit, and not at all on rollback", async () => {
      const received: string[] = [];
      const subscription = await db.listen("sri4node_test_tx", (payload) => {
        received.push(payload);
      });
      try {
        await db.tx(async (tx) => {
          await tx.notify("sri4node_test_tx", "committed");
          await sleep(200);
          assert.deepEqual(received, [], "delivered before the commit");
        });
        await waitFor(() => received.length === 1, "the notification of the committed transaction");

        try {
          await db.tx(async (tx) => {
            await tx.notify("sri4node_test_tx", "rolled back");
            throw new Error("roll back");
          });
        } catch {
          // expected
        }
        await db.notify("sri4node_test_tx", "after the rollback");
        await waitFor(() => received.length === 2, "the notification after the rollback");
        assert.deepEqual(received, ["committed", "after the rollback"]);
      } finally {
        await subscription.unlisten();
      }
    });

    it("a failing onNotification does not stop the listening", async () => {
      const received: string[] = [];
      const subscription = await db.listen("sri4node_test_throw", async (payload) => {
        received.push(payload);
        throw new Error(`failing on purpose for ${payload}`);
      });
      try {
        await db.notify("sri4node_test_throw", "first");
        await db.notify("sri4node_test_throw", "second");
        await waitFor(() => received.length === 2, "2 notifications");
        assert.deepEqual(received, ["first", "second"]);
      } finally {
        await subscription.unlisten();
      }
    });

    it("after unlisten nothing is delivered anymore", async () => {
      const received: string[] = [];
      const subscription = await db.listen("sri4node_test_unlisten", (payload) => {
        received.push(payload);
      });
      await db.notify("sri4node_test_unlisten", "before");
      await waitFor(() => received.length === 1, "the notification before unlisten");
      await subscription.unlisten();
      await db.notify("sri4node_test_unlisten", "after");
      await sleep(300);
      assert.deepEqual(received, ["before"]);
    });

    it("when the LISTEN connection is killed, it reconnects and onListen is called again", async () => {
      const received: string[] = [];
      let listenCount = 0;
      const subscription = await db.listen(
        "sri4node_test_reconnect",
        (payload) => {
          received.push(payload);
        },
        () => {
          listenCount += 1;
        },
      );
      try {
        await waitFor(() => listenCount === 1, "the first onListen");

        const killed = await db.any(
          `SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
           WHERE pid <> pg_backend_pid() AND query ILIKE 'LISTEN%sri4node_test_reconnect%'`,
        );
        assert.equal(killed.length, 1, "the LISTEN connection was not found in pg_stat_activity");

        await waitFor(() => listenCount === 2, "onListen after the reconnect", 15000);
        await db.notify("sri4node_test_reconnect", "after the reconnect");
        await waitFor(() => received.length === 1, "the notification after the reconnect");
        assert.deepEqual(received, ["after the reconnect"]);
      } finally {
        await subscription.unlisten();
      }
    });
  });
}
