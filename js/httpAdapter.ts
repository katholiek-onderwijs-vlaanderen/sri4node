/**
 * Framework-neutral model of an HTTP request and response, as used by sri4node's request
 * handling. A framework adapter (express for now) translates its own request and response
 * objects into this model, so the core never touches framework objects directly.
 */
import type { IncomingHttpHeaders } from "http";
import type stream from "stream";
import type { Request, Response } from "express";

export type TSriHttpRequest = {
  method: string;
  /** path without query string */
  path: string;
  /** path + query string as received */
  originalUrl: string;
  query: Record<string, any>;
  /** route parameters, filled in by the framework's router */
  params: Record<string, string>;
  headers: IncomingHttpHeaders;
  protocol: string;
  /** the parsed (JSON) body, undefined if there was none */
  body: unknown;
  /** the raw request body, for streaming requests */
  bodyStream: stream.Readable;
  /** true when the whole request body has been received */
  isComplete(): boolean;
  /** called when the underlying request is closed */
  onClose(listener: () => void): void;
  /** time spent receiving and parsing the body, reported as 'body-parsing' in Server-Timing */
  bodyParsingMs?: number;
  /** the framework's own request object (passed to the transformRequest hook) */
  native: unknown;
};

export type TSriHttpResponse = {
  readonly headersSent: boolean;
  /** true when the whole response has been handed over to the operating system */
  readonly finished: boolean;
  readonly destroyed: boolean;
  setStatus(status: number): void;
  setHeader(name: string, value: string | number | readonly string[]): void;
  setHeaders(headers: Record<string, string | number | readonly string[]>): void;
  /** sends the headers right away, without waiting for the first body chunk */
  flushHeaders(): void;
  /** pushes buffered output (for example of a compression layer) to the client */
  flush(): void;
  addTrailers(trailers: Record<string, string>): void;
  write(chunk: string | Buffer): boolean;
  end(chunk?: string | Buffer): void;
  /** sends a complete, non-streaming response (objects and arrays as JSON) */
  send(body?: unknown): void;
  destroy(): void;
  /**
   * Makes sure the connection is not reused after this response. Needed when the request body
   * was not read completely: its remainder would otherwise be taken for the next request.
   * Does nothing when the request body was read completely.
   */
  closeConnection(): void;
  onClose(listener: () => void): void;
  onFinish(listener: () => void): void;
  onDrain(listener: () => void): void;
  /** the response as a Node stream, to pipe streaming output into */
  writable: stream.Writable;
};

export type TSriHttpHandler = (req: TSriHttpRequest, resp: TSriHttpResponse) => Promise<void>;

/**
 * The HTTP response that belongs to an sriRequest, for the code that streams its output.
 * Kept outside the sriRequest object, so that it is not copied into batch parts or logs.
 */
const httpResponses = new WeakMap<object, TSriHttpResponse>();
const bindHttpResponse = (sriRequest: object, resp: TSriHttpResponse) => {
  httpResponses.set(sriRequest, resp);
};
const httpResponseOf = (sriRequest: object): TSriHttpResponse | undefined =>
  httpResponses.get(sriRequest);

// ---------------------------------------------------------------------------------------------
// express
// ---------------------------------------------------------------------------------------------

const expressHttpRequest = (req: Request, resp: Response): TSriHttpRequest => ({
  method: req.method,
  path: req.path,
  originalUrl: req.originalUrl,
  query: req.query as Record<string, any>,
  params: req.params,
  headers: req.headers,
  protocol: req.protocol,
  body: req.body,
  bodyStream: req,
  isComplete: () => req.complete,
  onClose: (listener) => {
    req.on("close", listener);
  },
  // measured by the body parsing middleware (cfr. timeBodyParsing in sri4node.ts)
  bodyParsingMs: resp.locals?.sri4nodeBodyParsingMs,
  native: req,
});

const expressHttpResponse = (req: Request, resp: Response): TSriHttpResponse => ({
  get headersSent() {
    return resp.headersSent;
  },
  get finished() {
    return resp.writableFinished;
  },
  get destroyed() {
    return resp.destroyed;
  },
  setStatus: (status) => {
    resp.status(status);
  },
  // express' set() also adds a charset to a Content-Type without one
  setHeader: (name, value) => {
    resp.set(name, value as string | string[]);
  },
  setHeaders: (headers) => {
    resp.set(headers);
  },
  flushHeaders: () => {
    if (!resp.headersSent) {
      resp.flushHeaders();
    }
  },
  flush: () => {
    // added by the compression middleware
    const { flush } = resp as unknown as { flush?: () => void };
    if (typeof flush === "function") {
      flush.call(resp);
    }
  },
  addTrailers: (trailers) => resp.addTrailers(trailers),
  write: (chunk) => resp.write(chunk),
  end: (chunk) => {
    if (chunk === undefined) {
      resp.end();
    } else {
      resp.end(chunk);
    }
  },
  send: (body) => {
    resp.send(body);
  },
  destroy: () => {
    resp.destroy();
  },
  closeConnection: () => {
    if (req.complete) {
      return;
    }
    if (!resp.headersSent) {
      // Node then closes the socket itself after the response
      resp.setHeader("Connection", "close");
    }
    // the headers are often already sent (streaming): close explicitly
    const closeSocket = () => {
      if (!req.complete && req.socket && !req.socket.destroyed) {
        req.socket.end(); // flushes the response, then closes
      }
    };
    // the response may already be complete (a binaryStream handler ends it itself):
    // 'finish' has then already fired
    if (resp.writableFinished) {
      closeSocket();
    } else {
      resp.once("finish", closeSocket);
    }
  },
  onClose: (listener) => {
    resp.on("close", listener);
  },
  onFinish: (listener) => {
    resp.on("finish", listener);
  },
  onDrain: (listener) => {
    resp.on("drain", listener);
  },
  writable: resp,
});

/** Turns a framework-neutral handler into an express route handler. */
const toExpressHandler =
  (handler: TSriHttpHandler) =>
  (req: Request, resp: Response): Promise<void> =>
    handler(expressHttpRequest(req, resp), expressHttpResponse(req, resp));

export {
  bindHttpResponse,
  httpResponseOf,
  expressHttpRequest,
  expressHttpResponse,
  toExpressHandler,
};
