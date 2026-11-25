import { assert } from "chai";
import { normalizeClientAbortError } from "../../js/common";
import { SriError, TSriRequest } from "../../js/typeDefinitions";

/**
 * Simulates an SriError created by another bundle/version of sri4node:
 * same class name, but a different class object, so `instanceof` fails.
 */
function makeForeignSriError(status: number) {
  // eslint-disable-next-line @typescript-eslint/no-shadow
  class SriError {
    status: number;
    body: { errors: unknown[]; status: number; document: Record<string, unknown> };
    headers: Record<string, string> = {};
    constructor(s: number) {
      this.status = s;
      this.body = { errors: [{ code: "foreign.error" }], status: s, document: {} };
    }
  }
  return new SriError(status);
}

const cancelledRequest = { reqCancelled: true } as TSriRequest;
const activeRequest = { reqCancelled: false } as TSriRequest;

describe("normalizeClientAbortError", () => {
  it("test setup: a foreign SriError is not an instanceof the local SriError", () => {
    assert.isFalse(makeForeignSriError(413) instanceof SriError);
  });

  it("should preserve a non-500 SriError from another bundle when the request is cancelled", () => {
    const foreign = makeForeignSriError(413);
    const result = normalizeClientAbortError(foreign, cancelledRequest);
    assert.strictEqual(result, foreign, "foreign SriError was replaced");
    assert.equal(result.status, 413);
    assert.deepEqual(result.body.errors, [{ code: "foreign.error" }]);
  });

  it("should preserve a non-500 local SriError when the request is cancelled", () => {
    const local = new SriError({ status: 413, errors: [{ code: "local.error" }] });
    assert.strictEqual(normalizeClientAbortError(local, cancelledRequest), local);
  });

  it("should turn a foreign SriError 500 into a 499 when the request is cancelled", () => {
    const result = normalizeClientAbortError(makeForeignSriError(500), cancelledRequest);
    assert.equal(result.status, 499);
  });

  it("should turn a plain Error into a 499 when the request is cancelled", () => {
    const result = normalizeClientAbortError(
      new Error("client aborted the request"),
      cancelledRequest,
    );
    assert.instanceOf(result, SriError);
    assert.equal(result.status, 499);
    assert.equal(result.body.errors[0].code, "client.aborted.request");
  });

  it("should leave every error unchanged when the request is not cancelled", () => {
    const plain = new Error("boom");
    const foreign = makeForeignSriError(500);
    assert.strictEqual(normalizeClientAbortError(plain, activeRequest), plain);
    assert.strictEqual(normalizeClientAbortError(foreign, activeRequest), foreign);
    assert.strictEqual(normalizeClientAbortError(plain, undefined), plain);
  });
});
