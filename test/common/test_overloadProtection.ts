import { assert } from "chai";
import { overloadProtectionFactory } from "../../js/overloadProtection";

describe("overloadProtectionFactory(...)", () => {
  it("should give the requested number of pipelines when it is not configured", () => {
    const overloadProtection = overloadProtectionFactory(undefined);
    assert.equal(overloadProtection.startPipeline(4), 4);
    assert.equal(overloadProtection.startPipeline(), 1);
  });

  it("should give at most the remaining number of pipelines", () => {
    const overloadProtection = overloadProtectionFactory({ maxPipelines: 10 });
    assert.equal(overloadProtection.startPipeline(4), 4);
    assert.equal(overloadProtection.startPipeline(8), 6);
    assert.isFalse(overloadProtection.canAccept());
    // even when none are left, 1 pipeline is given to a request that has already been accepted
    assert.equal(overloadProtection.startPipeline(4), 1);
  });

  it("should accept again after the given pipelines have been ended", () => {
    const overloadProtection = overloadProtectionFactory({ maxPipelines: 10 });
    const given = [overloadProtection.startPipeline(4), overloadProtection.startPipeline(8)];
    given.forEach((nr) => overloadProtection.endPipeline(nr));
    assert.isTrue(overloadProtection.canAccept());
    // all of them are available again (and not more than that)
    assert.equal(overloadProtection.startPipeline(20), 10);
    assert.isFalse(overloadProtection.canAccept());
  });
});
