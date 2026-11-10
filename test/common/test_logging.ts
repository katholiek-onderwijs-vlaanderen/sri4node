import { assert } from "chai";
import sinon from "sinon";
import { debugAnyChannelAllowed, error, errorToLogObject } from "../../js/common";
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

    const parsed = JSON.parse(line);
    assert.equal(parsed.level, "error");
    assert.equal(parsed.message.message, "boom");
    assert.equal(parsed.message.detail, "Key (x)=(1) already exists.");
    assert.equal(parsed.message.self, "[Circular]");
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

  it("keeps message and stack of nested errors", () => {
    const spy = sandbox.stub(originalConsole, "error");

    const root = new Error("root cause");
    const wrapper = new Error("wrapper", { cause: root });
    const agg = new AggregateError([new Error("first")], "many");

    error({ wrapper, agg });

    const parsed = JSON.parse(spy.firstCall.args[0]);
    assert.equal(parsed.message.wrapper.cause.message, "root cause");
    assert.isString(parsed.message.wrapper.cause.stack);
    assert.equal(parsed.message.agg.errors[0].message, "first");
  });

  it("keeps Date values in metadata", () => {
    const spy = sandbox.stub(originalConsole, "error");

    error({ params: [new Date("2026-01-02T03:04:05Z")] });

    const parsed = JSON.parse(spy.firstCall.args[0]);
    assert.equal(parsed.message.params[0], "2026-01-02T03:04:05.000Z");
  });

  it("returns a Date unchanged from errorToLogObject", () => {
    const date = new Date("2026-01-02T03:04:05Z");
    assert.strictEqual(errorToLogObject(date), date);
  });

  it("does not throw when an error has a throwing getter", () => {
    const err: any = new Error("getter test");
    Object.defineProperty(err, "detail", {
      enumerable: true,
      get() {
        throw new Error("boom in getter");
      },
    });

    assert.doesNotThrow(() => errorToLogObject(err));
    const result: any = errorToLogObject(err);
    assert.equal(result.message, "getter test");
  });

  it("serializes an Error passed to debug with its message and stack", () => {
    const spy = sandbox.stub(originalConsole, "log");
    (global as any).sri4node_configuration.logdebug.channels = "all";

    debugAnyChannelAllowed("error", new Error("debug boom"));

    const parsed = JSON.parse(spy.firstCall.args[0]);
    assert.equal(parsed.message.message, "debug boom");
    assert.isString(parsed.message.stack);
  });

  it("serializes nested Errors in a debug payload", () => {
    const spy = sandbox.stub(originalConsole, "log");
    (global as any).sri4node_configuration.logdebug.channels = "all";

    debugAnyChannelAllowed("error", { params: { cause: new Error("nested") } });

    const parsed = JSON.parse(spy.firstCall.args[0]);
    assert.equal(parsed.message.params.cause.message, "nested");
  });
});
