import { assert } from "chai";
import {
  normalizeClientAbortError,
  createClientAbortError,
  isClientAbortError,
} from "../../js/common";
import { SriError, TSriRequest } from "../../js/typeDefinitions";

/** SriError from another bundle: same name, different class object. */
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

describe("normalizeClientAbortError", () => {
  it("should turn the marked client-abort error into a 499", () => {
    const result = normalizeClientAbortError(createClientAbortError(), cancelledRequest);
    assert.instanceOf(result, SriError);
    assert.equal(result.status, 499);
    assert.equal(result.body.errors[0].code, "client.aborted.request");
  });

  it("should turn an error wrapping the client-abort error (cause) into a 499", () => {
    const wrapped = new Error("hook failed while reading the body", {
      cause: createClientAbortError(),
    });
    assert.equal(normalizeClientAbortError(wrapped, cancelledRequest).status, 499);
  });

  it("should preserve an unrelated plain error after the client disconnected", () => {
    const dbError = Object.assign(new Error("duplicate key value"), { code: "23505" });
    assert.strictEqual(normalizeClientAbortError(dbError, cancelledRequest), dbError);
  });

  it("should preserve an explicit SriError 500 after the client disconnected", () => {
    const err = new SriError({ status: 500, errors: [{ code: "app.failed" }] });
    assert.strictEqual(normalizeClientAbortError(err, cancelledRequest), err);
  });

  it("should preserve a non-500 SriError from another bundle after the client disconnected", () => {
    const foreign = makeForeignSriError(413);
    assert.strictEqual(normalizeClientAbortError(foreign, cancelledRequest), foreign);
  });

  it("should not be fooled by an error that only has the same message", () => {
    const lookalike = new Error("client aborted the request");
    assert.isFalse(isClientAbortError(lookalike));
    assert.strictEqual(normalizeClientAbortError(lookalike, cancelledRequest), lookalike);
  });

  it("should handle non-objects and circular causes", () => {
    assert.isFalse(isClientAbortError(undefined));
    assert.isFalse(isClientAbortError("txRejected"));
    const a: any = new Error("a");
    a.cause = a;
    assert.isFalse(isClientAbortError(a));
  });
});
