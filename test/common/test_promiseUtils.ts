import { assert } from "chai";
import { EventEmitter } from "events";
import {
  pMap,
  pFilter,
  pEachSeries,
  pSettle,
  pEvent,
  QueueingEmitter,
} from "../../js/promiseUtils";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("promiseUtils", () => {
  describe("pMap", () => {
    it("keeps the order of the input", async () => {
      const result = await pMap([30, 10, 20], async (ms) => {
        await sleep(ms);
        return ms * 2;
      });
      assert.deepEqual(result, [60, 20, 40]);
    });

    it("passes the index and awaits promises in the input", async () => {
      const result = await pMap([Promise.resolve("a"), "b"], (value, index) => `${value}${index}`);
      assert.deepEqual(result, ["a0", "b1"]);
    });

    it("does not run more mappers at the same time than the concurrency", async () => {
      let running = 0;
      let maxRunning = 0;
      await pMap(
        Array.from({ length: 10 }, (_v, i) => i),
        async () => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          await sleep(5);
          running -= 1;
        },
        { concurrency: 3 },
      );
      assert.equal(maxRunning, 3);
    });

    it("rejects with the first error and starts no new mappers after it", async () => {
      const started: number[] = [];
      let caught: unknown;
      try {
        await pMap(
          [1, 2, 3, 4],
          async (n) => {
            started.push(n);
            if (n === 2) {
              throw new Error("boom");
            }
          },
          { concurrency: 1 },
        );
      } catch (err) {
        caught = err;
      }
      assert.equal((caught as Error).message, "boom");
      assert.deepEqual(started, [1, 2]);
    });

    it("returns an empty array for an empty input", async () => {
      assert.deepEqual(await pMap([], async (x) => x), []);
    });
  });

  it("pFilter keeps the elements for which the filterer returns true", async () => {
    assert.deepEqual(await pFilter([1, 2, 3, 4], async (n) => n % 2 === 0), [2, 4]);
  });

  it("pEachSeries calls the iterator one after the other", async () => {
    const log: string[] = [];
    const result = await pEachSeries([20, 5], async (ms, index) => {
      log.push(`start ${index}`);
      await sleep(ms);
      log.push(`end ${index}`);
    });
    assert.deepEqual(log, ["start 0", "end 0", "start 1", "end 1"]);
    assert.deepEqual(result, [20, 5]);
  });

  it("pSettle describes the outcome of every promise", async () => {
    const err = new Error("nope");
    const result = await pSettle([Promise.resolve(1), Promise.reject(err)]);
    assert.deepEqual(result, [
      { isFulfilled: true, isRejected: false, value: 1 },
      { isFulfilled: false, isRejected: true, reason: err },
    ]);
  });

  describe("pEvent", () => {
    it("resolves with the first argument of the first of the given events", async () => {
      const emitter = new EventEmitter();
      const promise = pEvent(emitter, ["a", "b"]);
      emitter.emit("b", "value of b", "ignored");
      emitter.emit("a", "value of a");
      assert.equal(await promise, "value of b");
      assert.equal(emitter.listenerCount("a"), 0);
      assert.equal(emitter.listenerCount("b"), 0);
      assert.equal(emitter.listenerCount("error"), 0);
    });

    it("rejects when 'error' is emitted first", async () => {
      const emitter = new EventEmitter();
      const promise = pEvent(emitter, "done");
      const err = new Error("failed");
      emitter.emit("error", err);
      let caught: unknown;
      try {
        await promise;
      } catch (e) {
        caught = e;
      }
      assert.equal(caught, err);
      assert.equal(emitter.listenerCount("done"), 0);
    });

    it("gets an event that a QueueingEmitter stored before", async () => {
      const emitter = new QueueingEmitter();
      emitter.queue("ready", "early");
      assert.equal(await pEvent(emitter, ["sriError", "ready"]), "early");
      assert.equal(emitter.listenerCount("sriError"), 0);
      assert.equal(emitter.listenerCount("ready"), 0);
    });
  });

  describe("QueueingEmitter", () => {
    it("emits right away when there is a listener", () => {
      const emitter = new QueueingEmitter();
      const received: unknown[][] = [];
      emitter.on("x", (...args) => received.push(args));
      emitter.queue("x", 1, 2);
      assert.deepEqual(received, [[1, 2]]);
    });

    it("stores events without a listener and gives them all to the next listener", () => {
      const emitter = new QueueingEmitter();
      emitter.queue("x", 1);
      emitter.queue("x", 2);
      const first: unknown[] = [];
      emitter.on("x", (v) => first.push(v));
      assert.deepEqual(first, [1, 2]);

      // the stored events were delivered once, a later listener does not get them again
      const second: unknown[] = [];
      emitter.on("x", (v) => second.push(v));
      assert.deepEqual(second, []);
    });
  });
});
