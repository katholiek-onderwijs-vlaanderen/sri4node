/// <reference types="node" />
import { EventEmitter } from "events";
/**
 * Information that needs to be available everywhere while handling a request
 * (without passing it around), like the request id for logging.
 */
type TRequestContext = {
    reqId: string;
};
/**
 * Run fun (and everything it triggers) in a new request context.
 * The emitters (the express request and response) are bound to that same context.
 */
declare function runInRequestContext<T>(context: TRequestContext, emitters: Array<EventEmitter>, fun: () => T): T;
/**
 * @returns the id of the request currently being handled, or undefined outside of a request
 */
declare function getReqId(): string | undefined;
export { runInRequestContext, getReqId };
export type { TRequestContext };
