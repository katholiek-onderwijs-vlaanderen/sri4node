import { assert } from "chai";
import sinon from "sinon";
import { error } from "../../js/common";
import { originalConsole } from "../../js/consoleProxy";

describe("error logging with circular error metadata", () => {
  let sandbox: sinon.SinonSandbox;
  let previousConfig: unknown;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    previousConfig = (global as any).sri4node_configuration;
    (global as any).sri4node_configuration = {
      logdebug: { json: true, channels: new Set() },
    };
  });

  afterEach(() => {
    sandbox.restore();
    (global as any).sri4node_configuration = previousConfig;
  });

  it("does not throw on an error with a circular reference and logs a valid JSON line", () => {
    const spy = sandbox.stub(originalConsole, "error");

    const err: any = new Error("boom");
    err.detail = "Key (x)=(1) already exists.";
    err.self = err; // circular metadata

    assert.doesNotThrow(() => error(err));

    assert.equal(spy.callCount, 1, "expected exactly one log line");
    const line = spy.firstCall.args[0];
    assert.isString(line);
    console;
    const parsed = JSON.parse(line);
    assert.equal(parsed.level, "error");
    assert.include(parsed.message, "boom");
    assert.include(parsed.message, "already exists");
  });

  it("still logs structured fields for a non-circular error", () => {
    const spy = sandbox.stub(originalConsole, "error");

    const err: any = new Error("plain");
    err.detail = "some detail";

    error(err);

    const parsed = JSON.parse(spy.firstCall.args[0]);
    assert.equal(parsed.message.message, "plain");
    assert.equal(parsed.message.detail, "some detail");
  });
});
