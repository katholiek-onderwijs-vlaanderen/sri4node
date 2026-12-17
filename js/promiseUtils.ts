/**
 * Small promise and event helpers, written to behave like the p-map, p-filter, p-each-series,
 * p-settle, p-event and emitter-queue packages as sri4node used them, without the dependencies.
 * They only use standard JavaScript and node:events, so they work on Node.js and Bun.
 */
import { EventEmitter } from "events";

type TMaybePromise<T> = T | Promise<T>;

/**
 * Like p-map: maps the input with an async mapper, running at most `concurrency` mappers at
 * the same time, and keeps the order of the input in the result.
 * Rejects with the first error; after an error no new mappers are started.
 */
async function pMap<T, R>(
  input: Iterable<TMaybePromise<T>>,
  mapper: (element: T, index: number) => TMaybePromise<R>,
  { concurrency = Infinity }: { concurrency?: number } = {},
): Promise<R[]> {
  if (!(concurrency >= 1)) {
    throw new TypeError(`Expected concurrency to be a number >= 1, got ${concurrency}`);
  }
  const elements = Array.from(input);
  const results: R[] = new Array(elements.length);
  let nextIndex = 0;
  let failed = false;

  const worker = async () => {
    while (!failed && nextIndex < elements.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await mapper(await elements[index], index);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };

  const workerCount = Math.min(concurrency, elements.length);
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

/**
 * Like p-filter: keeps the elements for which the async filterer returns true.
 */
async function pFilter<T>(
  input: Iterable<TMaybePromise<T>>,
  filterer: (element: T, index: number) => TMaybePromise<boolean>,
  options: { concurrency?: number } = {},
): Promise<T[]> {
  const elements = await Promise.all(Array.from(input));
  const keep = await pMap(elements, filterer, options);
  return elements.filter((_element, index) => keep[index]);
}

/**
 * Like p-each-series: calls the async iterator for each element, one after the other.
 * Returns the (awaited) input elements.
 */
async function pEachSeries<T>(
  input: Iterable<TMaybePromise<T>>,
  iterator: (element: T, index: number) => unknown,
): Promise<T[]> {
  const elements: T[] = [];
  let index = 0;
  for (const element of input) {
    const value = await element;
    await iterator(value, index);
    elements.push(value);
    index += 1;
  }
  return elements;
}

type TSettledResult<T> =
  | { isFulfilled: true; isRejected: false; value: T }
  | { isFulfilled: false; isRejected: true; reason: unknown };

/**
 * Like p-settle: waits for all promises and describes the outcome of each one.
 */
async function pSettle<T>(promises: Iterable<TMaybePromise<T>>): Promise<TSettledResult<T>[]> {
  const settled = await Promise.allSettled(promises);
  return settled.map((result) =>
    result.status === "fulfilled"
      ? { isFulfilled: true, isRejected: false, value: result.value }
      : { isFulfilled: false, isRejected: true, reason: result.reason },
  );
}

type TEventSource = {
  on(eventName: string, listener: (...args: any[]) => void): unknown;
  removeListener(eventName: string, listener: (...args: any[]) => void): unknown;
};

/**
 * Like p-event: resolves with the first argument of the first of the given events,
 * and rejects when the emitter emits 'error' first.
 *
 * It subscribes with on(), so it also gets the events a QueueingEmitter stored before.
 */
function pEvent(emitter: TEventSource, eventNames: string | string[]): Promise<any> {
  const names = Array.isArray(eventNames) ? eventNames : [eventNames];
  const waitForError = !names.includes("error");

  return new Promise((resolve, reject) => {
    let settled = false;
    const subscribed: string[] = [];

    const cleanup = () => {
      subscribed.forEach((name) => emitter.removeListener(name, onEvent));
      if (waitForError) {
        emitter.removeListener("error", onError);
      }
    };
    function onEvent(value?: unknown) {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(value);
      }
    }
    function onError(err: unknown) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    }

    if (waitForError) {
      emitter.on("error", onError);
    }
    for (const name of names) {
      // a QueueingEmitter can call the listener right away, inside on()
      subscribed.push(name);
      emitter.on(name, onEvent);
      if (settled) {
        cleanup();
        break;
      }
    }
  });
}

/**
 * Like emitter-queue: an EventEmitter with a queue() method that emits the event when there is
 * a listener, and otherwise stores it until the next listener for that event is added with on().
 * That listener then gets all the stored events at once.
 */
class QueueingEmitter extends EventEmitter {
  #queued = new Map<string | symbol, unknown[][]>();

  queue(eventName: string | symbol, ...args: unknown[]): void {
    if (this.listenerCount(eventName) > 0) {
      this.emit(eventName, ...args);
    } else {
      const queued = this.#queued.get(eventName) ?? [];
      queued.push(args);
      this.#queued.set(eventName, queued);
    }
  }

  on(eventName: string | symbol, listener: (...args: any[]) => void): this {
    super.on(eventName, listener);
    const queued = this.#queued.get(eventName);
    if (queued) {
      this.#queued.delete(eventName);
      queued.forEach((args) => listener.apply(this, args));
    }
    return this;
  }

  addListener(eventName: string | symbol, listener: (...args: any[]) => void): this {
    return this.on(eventName, listener);
  }
}

export { pMap, pFilter, pEachSeries, pSettle, pEvent, QueueingEmitter };
export type { TSettledResult };
