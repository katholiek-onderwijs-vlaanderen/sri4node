import { assert } from "chai";
import { phaseSyncedSettle } from "../../js/phaseSyncedSettle";
import { SriError } from "../../js/typeDefinitions";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("phaseSyncedSettle(...)", () => {
  it("should not exceed the concurrency when a beforePhase hook fails for a queued job of a read-only batch", async () => {
    const concurrency = 4;
    const parentSriRequest: any = { id: "parent", readOnly: true };
    let running = 0;
    let maxRunning = 0;

    const job = async (phaseSyncer, _tx, sriRequest) => {
      await phaseSyncer.phase();
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await sleep(10);
      running -= 1;
      await phaseSyncer.phase();
      return sriRequest.id;
    };
    const jobList: any = [0, 1, 2, 3, 4, 5].map((i) => [
      job,
      [undefined, { id: `req${i}`, parentSriRequest }, null, {}],
    ]);

    // fail req4, which is beyond the concurrency, so queued at the start of the phase
    let failed = false;
    const failingHook = async () => {
      if (!failed) {
        failed = true;
        throw new SriError({ status: 400, errors: [{ code: "foo" }], sriRequestID: "req4" });
      }
    };

    const results: any[] = await phaseSyncedSettle(jobList, {
      concurrency,
      beforePhaseHooks: [failingHook],
    });

    assert.deepEqual(
      results.map((r) => (r.isFulfilled ? r.value : r.reason.body.errors[0].code)),
      ["req0", "req1", "req2", "req3", "foo", "req5"],
    );
    assert.isAtMost(maxRunning, concurrency);
  });

  it("should not exceed the concurrency when a running job of a read-only batch fails", async () => {
    const concurrency = 4;
    const parentSriRequest: any = { id: "parent", readOnly: true };
    let running = 0;
    let maxRunning = 0;

    const job = async (phaseSyncer, _tx, sriRequest) => {
      await phaseSyncer.phase();
      if (sriRequest.id === "req1") {
        throw new SriError({ status: 400, errors: [{ code: "foo" }] });
      }
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await sleep(10);
      running -= 1;
      await phaseSyncer.phase();
      return sriRequest.id;
    };
    const jobList: any = [0, 1, 2, 3, 4, 5].map((i) => [
      job,
      [undefined, { id: `req${i}`, parentSriRequest }, null, {}],
    ]);

    const results: any[] = await phaseSyncedSettle(jobList, { concurrency });

    assert.deepEqual(
      results.map((r) => (r.isFulfilled ? r.value : r.reason.body.errors[0].code)),
      ["req0", "foo", "req2", "req3", "req4", "req5"],
    );
    assert.isAtMost(maxRunning, concurrency);
  });
});
