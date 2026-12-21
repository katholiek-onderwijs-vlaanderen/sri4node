import { assert } from "chai";

/**
 * Load a fresh instance of the requestContext module, like the bundle and the TypeScript
 * sources each contain their own copy of it.
 */
function loadRequestContextModule() {
  const modulePath = require.resolve("../../js/requestContext");
  delete require.cache[modulePath];
  return require(modulePath);
}

describe("requestContext", () => {
  it("should share the request context between multiple instances of the module", () => {
    const instance1 = loadRequestContextModule();
    const instance2 = loadRequestContextModule();
    assert.notStrictEqual(instance1, instance2, "expected two separate module instances");

    const reqIds = instance1.runInRequestContext({ reqId: "abc123" }, [], () => [
      instance1.getReqId(),
      instance2.getReqId(),
    ]);
    assert.deepEqual(reqIds, ["abc123", "abc123"]);
    assert.isUndefined(instance2.getReqId());
  });
});
