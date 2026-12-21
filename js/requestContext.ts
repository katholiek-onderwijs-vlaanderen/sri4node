import { AsyncLocalStorage } from "async_hooks";
import { EventEmitter } from "events";

/**
 * Information that needs to be available everywhere while handling a request
 * (without passing it around), like the request id for logging.
 */
type TRequestContext = {
  reqId: string;
};

/**
 * Node's built-in AsyncLocalStorage replaces express-http-context (cls-hooked), which uses
 * async_hooks to track every promise and was a lot slower (sri4node creates a lot of promises).
 *
 * The storage is kept on globalThis so all module instances share it, even if this module is loaded
 * multiple times (the bundle and the TypeScript sources each contain their own copy of this module,
 * so otherwise a plugin that loads the other one would not see the context of the request).
 */
const STORAGE_KEY = Symbol.for("sri4node.requestContextStorage");

const g = globalThis as any;

if (!g[STORAGE_KEY]) {
  g[STORAGE_KEY] = new AsyncLocalStorage<TRequestContext>();
}

const requestContextStorage: AsyncLocalStorage<TRequestContext> = g[STORAGE_KEY];

/**
 * Run the emit of an event emitter (like the request body stream and the response stream) in the given context,
 * so all listeners of this request have the context, also when the event is triggered by something
 * outside of the request (for example the socket emitting data of the incoming request body).
 * This replaces cls-hooked's bindEmitter.
 */
function bindEmitterToContext(emitter: EventEmitter, context: TRequestContext) {
  const originalEmit = emitter.emit;
  emitter.emit = function (...args: Parameters<EventEmitter["emit"]>) {
    return requestContextStorage.run(context, () => originalEmit.apply(this, args));
  };
}

/**
 * Run fun (and everything it triggers) in a new request context.
 * The emitters (the request body stream and the response stream) are bound to that same context.
 */
function runInRequestContext<T>(
  context: TRequestContext,
  emitters: Array<EventEmitter>,
  fun: () => T,
): T {
  emitters.forEach((emitter) => bindEmitterToContext(emitter, context));
  return requestContextStorage.run(context, fun);
}

/**
 * @returns the id of the request currently being handled, or undefined outside of a request
 */
function getReqId(): string | undefined {
  return requestContextStorage.getStore()?.reqId;
}

export { runInRequestContext, getReqId };
export type { TRequestContext };
