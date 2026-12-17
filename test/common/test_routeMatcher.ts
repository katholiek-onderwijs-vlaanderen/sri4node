import { assert } from "chai";
import { compileRoute } from "../../js/routeMatcher";

/**
 * The expected results were checked against the route-parser package (0.0.5)
 * before it was replaced by routeMatcher.ts.
 */
const cases: Array<[string, string, Record<string, string> | false]> = [
  ["/persons/:key", "/persons/abc", { key: "abc" }],
  ["/persons/:key", "/persons/abc?x=1", { key: "abc" }],
  ["/persons/:key", "/persons/abc/", false],
  ["/persons/:key", "/persons/", false],
  ["/persons/:key", "/persons", false],
  ["/persons/:key", "/persons/a%20b%2Fc", { key: "a b/c" }],
  ["/persons/:key", "/persons/abc/simple", false],
  ["/persons/:key/simple", "/persons/abc/simple", { key: "abc" }],
  ["/persons/:key/simple", "/persons/abc/simple_slow", false],
  ["/persons/batch", "/persons/batch", {}],
  ["/persons/batch", "/persons/batch_streaming", false],
  ["/persons/batch", "/persons/batchX", false],
  ["/persons", "/persons?limit=5", {}],
  ["/persons", "/personsX", false],
  ["/store/packages/:key", "/store/packages/k1", { key: "k1" }],
  ["/a.b/:key", "/aXb/1", false],
  ["/a.b/:key", "/a.b/1", { key: "1" }],
  ["/x/:a/y/:b", "/x/1/y/2?z", { a: "1", b: "2" }],
  ["/x/:a/y/:b", "/x/1/y/", false],
  ["/persons/:key", "/PERSONS/abc", false],
  ["/persons/:key", "persons/abc", false],
  ["/cities/:key", "/cities/38002#frag", { key: "38002#frag" }],
];

describe("routeMatcher", () => {
  cases.forEach(([route, path, expected]) => {
    it(`'${route}' matching '${path}' gives ${JSON.stringify(expected)}`, () => {
      assert.deepEqual(compileRoute(route).match(path), expected);
    });
  });

  it("keeps the route it was made for", () => {
    assert.equal(compileRoute("/persons/:key").route, "/persons/:key");
  });

  ["/files/*rest", "/persons(/:key)", "/persons/:key?"].forEach((route) => {
    it(`refuses the unsupported route '${route}'`, () => {
      assert.throws(() => compileRoute(route), /is not supported/);
    });
  });
});
