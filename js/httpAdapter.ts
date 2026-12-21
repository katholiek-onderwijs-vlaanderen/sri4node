/**
 * Framework-neutral model of an HTTP request and response, as used by sri4node's request
 * handling. The framework adapter (honoAdapter.ts) translates its own request and response
 * objects into this model, so the core never touches framework objects directly.
 */
import type { IncomingHttpHeaders } from "http";
import type stream from "stream";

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
   * The framework's own request object (the Hono Context). Only for code that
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
 * registered, plus compression and JSON body parsing.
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

export { bindHttpResponse, httpResponseOf, isJsonRequest, redirect };
