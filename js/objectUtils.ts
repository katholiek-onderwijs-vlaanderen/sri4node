/**
 * Small object helpers, written to behave like the lodash functions sri4node used
 * (cloneDeep, cloneDeepWith, isEqual, get, uniq, groupBy), without the dependency.
 *
 * Why not structuredClone? It throws as soon as an object contains a function, and the
 * resource mappings that sri4node clones contain hooks and query functions.
 */

type TCloneCustomizer = (value: unknown, key: string | number | undefined) => unknown;

const objectTag = "[object Object]";
const tagOf = (value: unknown) => Object.prototype.toString.call(value);

/**
 * Deep clone like lodash's cloneDeep:
 * - arrays, plain objects and class instances (same prototype) are cloned recursively,
 *   and so are Dates, RegExps, Maps, Sets, typed arrays and Buffers
 * - functions and things that cannot be cloned (errors, promises, WeakMaps, ...) are kept by reference
 * - circular references are kept circular
 *
 * With a customizer it behaves like lodash's cloneDeepWith: the customizer is called for every
 * value (the root value with key undefined), and when it returns something other than undefined,
 * that is used instead of a clone of the value.
 */
function deepClone<T>(value: T, customizer?: TCloneCustomizer): T {
  const seen = new Map<object, unknown>();

  const clone = (val: unknown, key: string | number | undefined): unknown => {
    if (customizer) {
      const custom = customizer(val, key);
      if (custom !== undefined) {
        return custom;
      }
    }
    if (val === null || typeof val !== "object") {
      return val; // primitives and functions
    }
    if (seen.has(val)) {
      return seen.get(val);
    }

    if (Array.isArray(val)) {
      const result: unknown[] = [];
      seen.set(val, result);
      val.forEach((element, index) => {
        result[index] = clone(element, index);
      });
      return result;
    }
    if (val instanceof Date) {
      return new Date(val.getTime());
    }
    if (val instanceof RegExp) {
      const result = new RegExp(val.source, val.flags);
      result.lastIndex = val.lastIndex;
      return result;
    }
    if (Buffer.isBuffer(val)) {
      return Buffer.from(val); // a copy (Buffer's slice() would share the memory)
    }
    if (ArrayBuffer.isView(val)) {
      // typed arrays: slice() copies the elements
      return (val as unknown as { slice: () => unknown }).slice();
    }
    if (val instanceof Map) {
      const result = new Map();
      seen.set(val, result);
      val.forEach((v, k) => result.set(k, clone(v, k)));
      return result;
    }
    if (val instanceof Set) {
      const result = new Set();
      seen.set(val, result);
      val.forEach((v) => result.add(clone(v, undefined)));
      return result;
    }
    if (tagOf(val) !== objectTag) {
      return val; // errors, promises, WeakMaps, ...: keep by reference, as lodash does
    }

    const result = Object.create(Object.getPrototypeOf(val));
    seen.set(val, result);
    for (const k of Object.keys(val)) {
      result[k] = clone((val as Record<string, unknown>)[k], k);
    }
    for (const sym of Object.getOwnPropertySymbols(val)) {
      if (Object.prototype.propertyIsEnumerable.call(val, sym)) {
        result[sym] = clone((val as Record<symbol, unknown>)[sym], undefined);
      }
    }
    return result;
  };

  return clone(value, undefined) as T;
}

/**
 * Deep equality like lodash's isEqual: compares arrays, plain objects, Dates, RegExps, Maps, Sets
 * and typed arrays/Buffers by content, and primitives with SameValueZero (so NaN equals NaN).
 * Objects with different prototypes are not equal.
 */
function isDeepEqual(a: unknown, b: unknown): boolean {
  const seen = new Map<object, object>();

  const eq = (x: unknown, y: unknown): boolean => {
    if (x === y || (Number.isNaN(x) && Number.isNaN(y))) {
      return true;
    }
    if (x === null || y === null || typeof x !== "object" || typeof y !== "object") {
      return false;
    }
    if (Object.getPrototypeOf(x) !== Object.getPrototypeOf(y)) {
      return false;
    }
    if (seen.get(x) === y) {
      return true; // circular: already being compared
    }
    seen.set(x, y);

    if (x instanceof Date) {
      return eq(x.getTime(), (y as Date).getTime());
    }
    if (x instanceof RegExp) {
      return String(x) === String(y);
    }
    if (ArrayBuffer.isView(x)) {
      const xs = x as unknown as ArrayLike<unknown>;
      const ys = y as unknown as ArrayLike<unknown>;
      return xs.length === ys.length && Array.from(xs).every((v, i) => v === ys[i]);
    }
    if (Array.isArray(x)) {
      const ys = y as unknown[];
      return x.length === ys.length && x.every((v, i) => eq(v, ys[i]));
    }
    if (x instanceof Map) {
      const ym = y as Map<unknown, unknown>;
      return x.size === ym.size && [...x].every(([k, v]) => ym.has(k) && eq(v, ym.get(k)));
    }
    if (x instanceof Set) {
      const ys = y as Set<unknown>;
      return x.size === ys.size && [...x].every((v) => ys.has(v));
    }
    const xKeys = Object.keys(x);
    const yKeys = Object.keys(y);
    return (
      xKeys.length === yKeys.length &&
      xKeys.every(
        (k) =>
          Object.prototype.hasOwnProperty.call(y, k) &&
          eq((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k]),
      )
    );
  };

  return eq(a, b);
}

/**
 * Like lodash's get with a string path: when the object has a property with exactly that name
 * (for example 'my.key'), returns it; otherwise follows the dotted path ({ my: { key: ... } }).
 * Returns undefined when the path does not exist.
 */
function getPath(obj: unknown, path: string): any {
  if (obj === null || obj === undefined) {
    return undefined;
  }
  if (path in Object(obj)) {
    return (obj as Record<string, unknown>)[path];
  }
  return path
    .split(".")
    .reduce<any>(
      (current, part) => (current === null || current === undefined ? undefined : current[part]),
      obj,
    );
}

/** The distinct values, in the order of their first occurrence (like lodash's uniq). */
function uniq<T>(values: Iterable<T>): T[] {
  return [...new Set(values)];
}

/** Groups the values in an object of arrays by the (string) key that keyOf returns (like lodash's groupBy). */
function groupBy<T>(values: Iterable<T>, keyOf: (value: T) => PropertyKey): Record<string, T[]> {
  const result: Record<string, T[]> = {};
  for (const value of values) {
    const key = String(keyOf(value));
    if (Object.prototype.hasOwnProperty.call(result, key)) {
      result[key].push(value);
    } else {
      result[key] = [value];
    }
  }
  return result;
}

export { deepClone, isDeepEqual, getPath, uniq, groupBy };
