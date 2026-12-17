/**
 * Framework-neutral model of an HTTP request and response, as used by sri4node's request
 * handling. A framework adapter (express for now) translates its own request and response
 * objects into this model, so the core never touches framework objects directly.
 */
import type { IncomingHttpHeaders } from "http";
import type stream from "stream";
import express, { Application, Request, Response } from "express";
import compression from "compression";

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
  /**
   * The framework's own request object (for example an express Request). Only for code that
   * knows which framework adapter is used: it ties that code to the framework.
   */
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
  /** false when the framework cannot send trailers (then addTrailers does nothing) */
  readonly supportsTrailers: boolean;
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

/** Calls next() to pass the request on, or sends a response itself. */
export type TSriHttpMiddleware = (
  req: TSriHttpRequest,
  resp: TSriHttpResponse,
  next: () => void,
) => void | Promise<void>;

/**
 * What sri4node needs from an HTTP framework: middleware and routes in the order they are
 * registered, plus the compression and JSON body parsing of the framework itself.
 */
export type TSriHttpAdapter = {
  use(middleware: TSriHttpMiddleware): void;
  /** path in the form /persons/:key */
  route(method: string, path: string, handler: TSriHttpHandler): void;
  useCompression(): void;
  /**
   * Parses JSON bodies (also a JSON value that is not an object or array) into req.body,
   * and measures how long that takes in req.bodyParsingMs.
   */
  useJsonBodyParser(options: { limit?: string | number }): void;
};

/**
 * @returns true if the request has a body with media type application/json
 */
const isJsonRequest = (req: TSriHttpRequest): boolean => {
  const hasBody =
    req.headers["transfer-encoding"] !== undefined ||
    (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0");
  const mediaType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  return hasBody && mediaType === "application/json";
};

/** Sends a 302 redirect. */
const redirect = (resp: TSriHttpResponse, location: string) => {
  resp.setStatus(302);
  resp.setHeader("Location", location);
  resp.end();
};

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

// getters, because a middleware can wrap the request before the body is parsed
// or before the router has set the route parameters
const expressHttpRequest = (req: Request, resp: Response): TSriHttpRequest => ({
  method: req.method,
  get path() {
    return req.path;
  },
  originalUrl: req.originalUrl,
  get query() {
    return req.query as Record<string, any>;
  },
  get params() {
    return req.params;
  },
  headers: req.headers,
  get protocol() {
    return req.protocol;
  },
  get body() {
    return req.body;
  },
  bodyStream: req,
  isComplete: () => req.complete,
  onClose: (listener) => {
    req.on("close", listener);
  },
  // measured by timeBodyParsing
  get bodyParsingMs() {
    return resp.locals?.sri4nodeBodyParsingMs;
  },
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
  supportsTrailers: true,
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

type TExpressMiddleware = (req: Request, res: Response, next: (err?: unknown) => void) => void;

/**
 * Wraps a body parsing middleware to measure how long it takes to receive and parse the body.
 * The duration is stored in res.locals, the neutral request exposes it as bodyParsingMs.
 */
const timeBodyParsing =
  (bodyParser: TExpressMiddleware): TExpressMiddleware =>
  (req, res, next) => {
    const hasBody =
      req.headers["transfer-encoding"] !== undefined ||
      (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0");
    if (!hasBody) {
      next();
      return;
    }
    const start = performance.now();
    bodyParser(req, res, (err?: unknown) => {
      res.locals.sri4nodeBodyParsingMs = performance.now() - start;
      next(err);
    });
  };

/**
 * The express implementation of TSriHttpAdapter: registers everything on the given app.
 */
const expressAdapter = (app: Application): TSriHttpAdapter => {
  // make sure no x-powered-by header is being sent
  app.disable("x-powered-by");
  return {
    use: (middleware) => {
      app.use((req, resp, next) => {
        // express 4 does not handle a rejected promise of a middleware itself
        Promise.resolve(
          middleware(expressHttpRequest(req, resp), expressHttpResponse(req, resp), () => next()),
        ).catch(next);
      });
    },
    route: (method, path, handler) => {
      const verb = method.toLowerCase();
      if (!["get", "put", "post", "delete", "patch", "head", "options"].includes(verb)) {
        throw new Error(`[expressAdapter] unsupported HTTP method ${method}`);
      }
      app[verb](path, (req: Request, resp: Response, next: (err?: unknown) => void) => {
        toExpressHandler(handler)(req, resp).catch(next);
      });
    },
    useCompression: () => {
      app.use(compression());
    },
    useJsonBodyParser: ({ limit }) => {
      // option 'strict: false' allows also valid JSON like a single boolean
      app.use(timeBodyParsing(express.json({ limit, strict: false })));
    },
  };
};

export {
  bindHttpResponse,
  httpResponseOf,
  isJsonRequest,
  redirect,
  expressHttpRequest,
  expressHttpResponse,
  toExpressHandler,
  expressAdapter,
};
