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

  it("returns a Date as ISO string from errorToLogObject", () => {
    const date = new Date("2026-01-02T03:04:05Z");
    assert.strictEqual(errorToLogObject(date), "2026-01-02T03:04:05.000Z");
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

  it("serializes bigint metadata as a string instead of throwing", () => {
    const spy = sandbox.stub(originalConsole, "error");

    const err: any = new Error("bigint boom");
    err.id = 123n;

    assert.doesNotThrow(() => error(err));

    const parsed = JSON.parse(spy.firstCall.args[0]);
    assert.equal(parsed.message.message, "bigint boom");
    assert.equal(parsed.message.id, "123");
  });

  it("keeps Map entries in error metadata", () => {
    const spy = sandbox.stub(originalConsole, "error");

    const err: any = new Error("map boom");
    err.context = new Map([["resource", "/persons/123"]]);

    error(err);

    const parsed = JSON.parse(spy.firstCall.args[0]);
    assert.deepEqual(parsed.message.context.entries, [["resource", "/persons/123"]]);
  });

  it("keeps Set entries in error metadata", () => {
    const spy = sandbox.stub(originalConsole, "error");

    const err: any = new Error("set boom");
    err.ids = new Set(["a", "b"]);

    error(err);

    const parsed = JSON.parse(spy.firstCall.args[0]);
    assert.deepEqual(parsed.message.ids.values, ["a", "b"]);
  });

  it("keeps Map entries in text mode", () => {
    (global as any).sri4node_configuration.logdebug.json = false;
    const spy = sandbox.stub(console, "error");

    const err: any = new Error("map text boom");
    err.context = new Map([["resource", "/persons/123"]]);

    error(err);

    const printed = spy.firstCall.args.map(String).join(" ");
    assert.include(printed, "/persons/123");
  });

  it("passes primitives through unchanged", () => {
    assert.strictEqual(errorToLogObject(undefined), undefined);
    assert.strictEqual(errorToLogObject(null), null);
    assert.strictEqual(errorToLogObject("txt"), "txt");
    assert.strictEqual(errorToLogObject(42), 42);
  });

  it("logs a plain string as a string in JSON mode", () => {
    const spy = sandbox.stub(originalConsole, "error");
    error("just text");
    const parsed = JSON.parse(spy.firstCall.args[0]);
    assert.equal(parsed.message, "just text");
    assert.equal(parsed.level, "error");
  });

  it("does not mark shared (non-circular) references as circular", () => {
    const shared = { a: 1 };
    const result: any = errorToLogObject({ first: shared, second: shared });
    assert.deepEqual(result.first, { a: 1 });
    assert.deepEqual(result.second, { a: 1 });
  });

  it("handles a cycle through an array", () => {
    const arr: any[] = [];
    arr.push(arr);
    const result: any = errorToLogObject({ arr });
    assert.equal(result.arr[0], "[Circular]");
  });

  it("handles a circular Map", () => {
    const map = new Map<string, unknown>();
    map.set("self", map);
    const result: any = errorToLogObject({ map });
    assert.equal(result.map.entries[0][1], "[Circular]");
  });

  it("normalizes Errors nested in a Map and Set", () => {
    const result: any = errorToLogObject({
      map: new Map([["e", new Error("in map")]]),
      set: new Set([new Error("in set")]),
    });
    assert.equal(result.map.entries[0][1].message, "in map");
    assert.equal(result.set.values[0].message, "in set");
  });

  it("keeps Map entries with non-string keys", () => {
    const result: any = errorToLogObject({ map: new Map([[1, "one"]]) });
    assert.deepEqual(result.map.entries, [[1, "one"]]);
  });

  it("logs a SriError-like object that does not extend Error", () => {
    class SriError {
      status = 400;
      body = { errors: [{ code: "x", msg: "bad" }] };
    }
    const result: any = errorToLogObject(new SriError());
    assert.equal(result.name, "SriError");
    assert.equal(result.status, 400);
    assert.equal(result.body.errors[0].code, "x");
  });

  it("keeps a non-Error cause", () => {
    const err = new Error("outer", { cause: "string cause" });
    const result: any = errorToLogObject(err);
    assert.equal(result.cause, "string cause");
  });

  it("does not throw when message, name or stack are throwing getters", () => {
    const err: any = new Error("x");
    for (const key of ["name", "message", "stack"]) {
      Object.defineProperty(err, key, {
        get() {
          throw new Error(`boom in ${key}`);
        },
      });
    }
    assert.doesNotThrow(() => errorToLogObject(err));
  });

  it("does not throw in JSON mode when metadata has a throwing getter", () => {
    const spy = sandbox.stub(originalConsole, "error");
    const err: any = new Error("getter json");
    Object.defineProperty(err, "detail", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    assert.doesNotThrow(() => error(err));
    const parsed = JSON.parse(spy.firstCall.args[0]);
    assert.equal(parsed.message.message, "getter json");
  });

  it("returns the fallback object when normalization throws", () => {
    const proxy = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("proxy boom");
        },
      },
    );
    const result: any = errorToLogObject(proxy);
    assert.equal(result.value, "[Unserializable error]");
  });

  it("serializes bigint in nested arrays and debug payloads", () => {
    const result: any = errorToLogObject({ ids: [1n, 2n] });
    assert.deepEqual(result.ids, ["1", "2"]);
  });

  it("debug accepts a function that returns an object", () => {
    const spy = sandbox.stub(originalConsole, "log");
    (global as any).sri4node_configuration.logdebug.channels = "all";
    debugAnyChannelAllowed("general", () => ({ a: 1 }));
    const parsed = JSON.parse(spy.firstCall.args[0]);
    assert.equal(parsed.message.a, 1);
  });

  it("debug does not log when the channel is not enabled", () => {
    const spy = sandbox.stub(originalConsole, "log");
    debugAnyChannelAllowed("general", "hidden");
    assert.equal(spy.callCount, 0);
  });

  it("logs an Error in text mode with its message", () => {
    (global as any).sri4node_configuration.logdebug.json = false;
    const spy = sandbox.stub(console, "error");
    error(new Error("text boom"));
    const printed = spy.firstCall.args.map(String).join(" ");
    assert.include(printed, "text boom");
  });

  it("logs a plain string in text mode", () => {
    (global as any).sri4node_configuration.logdebug.json = false;
    const spy = sandbox.stub(console, "error");
    error("plain text");
    assert.include(spy.firstCall.args.map(String).join(" "), "plain text");
  });

  it("does not copy a throwing toJSON hook from an error", () => {
    const spy = sandbox.stub(originalConsole, "error");

    const err: any = new Error("toJSON boom");
    err.toJSON = () => {
      throw new Error("toJSON threw");
    };

    assert.doesNotThrow(() => error(err));

    const parsed = JSON.parse(spy.firstCall.args[0]);
    assert.equal(parsed.message.message, "toJSON boom");
    assert.notProperty(parsed.message, "toJSON");
  });

  it("does not copy a throwing toJSON hook from nested metadata", () => {
    const result: any = errorToLogObject({
      nested: {
        toJSON() {
          throw new Error("nested toJSON threw");
        },
        value: 1,
      },
    });
    assert.equal(result.nested.value, 1);
    assert.doesNotThrow(() => JSON.stringify(result));
  });

  it("keeps a non-callable toJSON property as metadata", () => {
    const result: any = errorToLogObject({ toJSON: "just data", value: 1 });
    assert.equal(result.toJSON, "just data");
    assert.equal(result.value, 1);
  });

  it("keeps own metadata fields named like Object.prototype members", () => {
    const err: any = new Error("proto names");
    err.constructor = "my-constructor";
    err.toString = "my-toString";
    err.hasOwnProperty = "my-hasOwnProperty";

    const result: any = errorToLogObject(err);
    assert.equal(result.constructor, "my-constructor");
    assert.equal(result.toString, "my-toString");
    assert.equal(result.hasOwnProperty, "my-hasOwnProperty");
  });

  it("keeps an own __proto__ field as data", () => {
    const obj = JSON.parse('{"__proto__": {"x": 1}, "y": 2}');
    const result: any = errorToLogObject(obj);
    assert.deepEqual(Object.getOwnPropertyDescriptor(result, "__proto__")?.value, { x: 1 });
    assert.equal(result.y, 2);
  });

  it("keeps an explicit null name field", () => {
    const result: any = errorToLogObject({ name: null, id: 1 });
    assert.property(result, "name");
    assert.isNull(result.name);
    assert.equal(result.id, 1);
  });

  it("keeps an explicit name field with value 'Object'", () => {
    const result: any = errorToLogObject({ name: "Object", id: 1 });
    assert.equal(result.name, "Object");
  });

  it("does not add a name for plain objects", () => {
    const result: any = errorToLogObject({ id: 1 });
    assert.notProperty(result, "name");
  });
});
