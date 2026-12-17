import { assert } from "chai";
import { deepClone, isDeepEqual, getPath, uniq, groupBy } from "../../js/objectUtils";

class Point {
  constructor(
    public x: number,
    public y: number,
  ) {}

  norm() {
    return Math.hypot(this.x, this.y);
  }
}

describe("objectUtils", () => {
  describe("deepClone", () => {
    it("clones nested objects and arrays, so changing the clone leaves the original alone", () => {
      const original = { a: { b: [1, { c: 2 }] } };
      const clone = deepClone(original);
      (clone.a.b[1] as { c: number }).c = 99;
      (clone.a.b as unknown[]).push(3);
      assert.deepEqual(original, { a: { b: [1, { c: 2 }] } });
    });

    it("keeps functions by reference (unlike structuredClone, which throws)", () => {
      const hook = () => "hook";
      const mapping = { type: "/persons", beforeRead: [hook], query: { name: hook } };
      const clone = deepClone(mapping);
      assert.strictEqual(clone.beforeRead[0], hook);
      assert.strictEqual(clone.query.name, hook);
      assert.notStrictEqual(clone.beforeRead, mapping.beforeRead);
    });

    it("clones class instances with their prototype", () => {
      const original = { p: new Point(3, 4) };
      const clone = deepClone(original);
      assert.notStrictEqual(clone.p, original.p);
      assert.instanceOf(clone.p, Point);
      assert.equal(clone.p.norm(), 5);
    });

    it("copies Dates, RegExps, Maps, Sets and Buffers", () => {
      const original = {
        d: new Date("2020-01-01T00:00:00Z"),
        r: /a+/gi,
        m: new Map([["k", { v: 1 }]]),
        s: new Set([1, 2]),
        b: Buffer.from("abc"),
      };
      const clone = deepClone(original);
      assert.notStrictEqual(clone.d, original.d);
      assert.equal(clone.d.getTime(), original.d.getTime());
      assert.equal(String(clone.r), "/a+/gi");
      assert.notStrictEqual(clone.m.get("k"), original.m.get("k"));
      assert.deepEqual([...clone.s], [1, 2]);
      clone.b[0] = 0x78;
      assert.equal(original.b.toString(), "abc");
    });

    it("keeps circular references circular", () => {
      const original: Record<string, unknown> = { name: "loop" };
      original.self = original;
      const clone = deepClone(original);
      assert.strictEqual(clone.self, clone);
      assert.notStrictEqual(clone, original);
    });

    it("uses the customizer result for every key it returns something for, at every depth", () => {
      const seenKeys: unknown[] = [];
      const clone = deepClone(
        { created: "2020-01-01", nested: { created: "2021-01-01" } },
        (v, key) => {
          seenKeys.push(key);
          return key === "created" ? new Date(v as string).getTime() : undefined;
        },
      );
      assert.deepEqual(clone, {
        created: Date.parse("2020-01-01"),
        nested: { created: Date.parse("2021-01-01") },
      });
      assert.equal(seenKeys[0], undefined, "the customizer is called first for the root value");
    });
  });

  describe("isDeepEqual", () => {
    it("compares objects and arrays by content", () => {
      assert.isTrue(isDeepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }));
      assert.isFalse(isDeepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] }));
      assert.isFalse(isDeepEqual({ a: 1 }, { a: 1, b: undefined }));
      assert.isFalse(isDeepEqual([1, 2], [2, 1]));
    });

    it("compares Dates, BigInts and NaN by value", () => {
      assert.isTrue(isDeepEqual(new Date(5), new Date(5)));
      assert.isFalse(isDeepEqual(new Date(5), new Date(6)));
      assert.isTrue(isDeepEqual({ n: BigInt(10) }, { n: BigInt(10) }));
      assert.isTrue(isDeepEqual(NaN, NaN));
    });

    it("does not consider objects with different prototypes equal", () => {
      assert.isFalse(isDeepEqual(new Point(1, 2), { x: 1, y: 2 }));
      assert.isFalse(isDeepEqual([1], { 0: 1 }));
    });

    it("handles circular references", () => {
      const a: Record<string, unknown> = { v: 1 };
      a.self = a;
      const b: Record<string, unknown> = { v: 1 };
      b.self = b;
      assert.isTrue(isDeepEqual(a, b));
    });
  });

  describe("getPath", () => {
    it("prefers a property with exactly the given name", () => {
      assert.equal(getPath({ "my.key": "flat", my: { key: "nested" } }, "my.key"), "flat");
    });

    it("follows a dotted path otherwise", () => {
      assert.equal(getPath({ my: { key: "nested" } }, "my.key"), "nested");
    });

    it("returns undefined for a missing path or a missing object", () => {
      assert.isUndefined(getPath({ my: {} }, "my.key.deeper"));
      assert.isUndefined(getPath(undefined, "a"));
    });
  });

  it("uniq keeps the first occurrence of each value, in order", () => {
    assert.deepEqual(uniq([3, 1, 3, 2, 1]), [3, 1, 2]);
  });

  it("groupBy groups values by key", () => {
    assert.deepEqual(
      groupBy(["apple", "avocado", "banana"], (s) => s[0]),
      {
        a: ["apple", "avocado"],
        b: ["banana"],
      },
    );
  });
});
