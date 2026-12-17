/**
 * The Hono implementation of TSriHttpAdapter (cfr. httpAdapter.ts).
 *
 * Hono works with the Fetch API (Request, Response and web streams), so it runs on Bun.serve,
 * Deno and Node.js (via @hono/node-server). This adapter only uses that API, plus Node's stream
 * and zlib modules (also available on Bun), and never imports hono itself: an app that uses the
 * express adapter does not need hono.
 *
 * Differences with the express adapter, because the Fetch API has no equivalent:
 *  - addTrailers does nothing: a Fetch Response has no trailers, so in streaming mode the
 *    Server-Timing information is only logged, not sent to the client.
 *  - closeConnection can only close the socket itself on @hono/node-server (which gives access
 *    to the Node.js request and response). Elsewhere (Bun.serve, ...) it can only send a
 *    'Connection: close' header, so a streaming response to a request whose body has not been
 *    read completely when the response starts always gets that header.
 */
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "http";
import { PassThrough, Readable, Writable } from "stream";
import zlib from "zlib";
import type {
  TSriHttpAdapter,
  TSriHttpHandler,
  TSriHttpMiddleware,
  TSriHttpRequest,
  TSriHttpResponse,
} from "./httpAdapter";

/** The part of a Hono Context that this adapter uses. */
type THonoContextLike = {
  req: {
    raw: Request;
    /** the route parameters (only filled in inside a route handler) */
    param(): Record<string, string>;
  };
  /** the bindings of the server: { incoming, outgoing } on @hono/node-server */
  env: unknown;
};

/** The part of a Hono app that this adapter uses. */
type THonoAppLike = {
  use(
    handler: (c: THonoContextLike, next: () => Promise<void>) => Promise<Response | void>,
  ): unknown;
  on(method: string, path: string, handler: (c: THonoContextLike) => Promise<Response>): unknown;
};

type TNodeBindings = { incoming?: IncomingMessage; outgoing?: ServerResponse };

const hasBody = (headers: IncomingHttpHeaders) =>
  headers["transfer-encoding"] !== undefined ||
  (headers["content-length"] !== undefined && headers["content-length"] !== "0");

const statusesWithoutBody = new Set([101, 103, 204, 205, 304]);

/** content types worth compressing (cfr. the compressible types of the compression middleware) */
const isCompressible = (contentType: string | null) =>
  contentType !== null && /^(text\/|application\/(.+\+)?(json|javascript|xml))/i.test(contentType);

/** what the compression middleware does too: no compression for small complete bodies */
const compressionThreshold = 1024;

/**
 * Parses a size limit like the one of express.json(): a number of bytes or a string like '50mb'.
 */
const parseSizeLimit = (limit: string | number | undefined): number => {
  if (limit === undefined) {
    return 100 * 1024; // default of express.json()
  }
  if (typeof limit === "number") {
    return limit;
  }
  const match = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?\s*$/i.exec(limit);
  if (!match) {
    throw new Error(`[honoAdapter] invalid body size limit '${limit}'`);
  }
  const units = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 };
  return Math.floor(parseFloat(match[1]) * units[(match[2] ?? "b").toLowerCase()]);
};

/** adds a charset to a JSON or text Content-Type without one, like express does */
const withCharset = (contentType: string) =>
  /;\s*charset=/i.test(contentType) || !/^(text\/|application\/json)/i.test(contentType)
    ? contentType
    : `${contentType}; charset=utf-8`;

/**
 * The response body of a streaming response. Writing to it (or ending it) starts the response,
 * like the first write to an http.ServerResponse sends its headers.
 */
class ResponseBodyStream extends PassThrough {
  private readonly onFirstUse: () => void;

  constructor(onFirstUse: () => void) {
    super();
    this.onFirstUse = onFirstUse;
  }

  write(...args: any[]): boolean {
    this.onFirstUse();
    return (super.write as (...a: any[]) => boolean)(...args);
  }

  end(...args: any[]): this {
    this.onFirstUse();
    return (super.end as (...a: any[]) => this)(...args);
  }
}

type TRequestState = {
  req: TSriHttpRequest;
  resp: TSriHttpResponse;
  /** resolves with the Response for the server, as soon as the response starts */
  response: Promise<Response>;
  body: unknown;
  bodyParsingMs?: number;
};

const createRequestState = (c: THonoContextLike, compress: () => boolean): TRequestState => {
  const raw = c.req.raw;
  const url = new URL(raw.url);
  const bindings = (c.env ?? {}) as TNodeBindings;

  const headers: IncomingHttpHeaders = {};
  raw.headers.forEach((value, name) => {
    headers[name] = value;
  });

  const query: Record<string, string | string[]> = {};
  url.searchParams.forEach((value, name) => {
    const existing = query[name];
    if (existing === undefined) {
      query[name] = value;
    } else {
      query[name] = Array.isArray(existing) ? [...existing, value] : [existing, value];
    }
  });

  let bodyStream: Readable | undefined;
  let bodyComplete = raw.body === null;
  const getBodyStream = () => {
    if (bodyStream === undefined) {
      bodyStream =
        raw.body === null
          ? Readable.from([])
          : Readable.fromWeb(raw.body as import("stream/web").ReadableStream);
      bodyStream.once("end", () => {
        bodyComplete = true;
      });
      // A client abort makes the web stream (and so this stream) fail. Like an
      // http.IncomingMessage, that must not crash the process when nobody reads the body:
      // the abort is reported via onClose, and consumers still see the error.
      bodyStream.on("error", () => {});
    }
    return bodyStream;
  };

  // ------------------------------------------------------------------ response
  let resolveResponse!: (r: Response) => void;
  const response = new Promise<Response>((resolve) => {
    resolveResponse = resolve;
  });
  let status = 200;
  const respHeaders = new Headers();
  let started = false;
  let finished = false;
  let gzip: zlib.Gzip | undefined;
  const finishListeners: Array<() => void> = [];
  const closeListeners: Array<() => void> = [];
  let closed = false;

  const emitClose = () => {
    if (!closed) {
      closed = true;
      closeListeners.forEach((l) => l());
    }
  };
  const markFinished = () => {
    if (!finished) {
      finished = true;
      finishListeners.forEach((l) => l());
      setImmediate(emitClose);
    }
  };
  raw.signal?.addEventListener("abort", () => {
    if (!finished) {
      emitClose();
    }
  });

  const acceptsGzip = () => /\bgzip\b/i.test(headers["accept-encoding"] ?? "");

  /** starts a streaming response, the body is what is written to writable */
  const startStreaming = () => {
    if (started) {
      return;
    }
    started = true;
    if (statusesWithoutBody.has(status)) {
      writable.resume(); // discard
      writable.once("end", markFinished);
      resolveResponse(new Response(null, { status, headers: respHeaders }));
      return;
    }
    if (!bindings.outgoing && hasBody(headers) && !bodyComplete) {
      // Without access to the socket (Bun.serve, ...), closeConnection can only work through
      // this header, which must be sent now: if the request body ends up not read completely,
      // the connection must not be reused. The cost is a new connection after a streaming upload.
      respHeaders.set("Connection", "close");
    }
    let body: Readable = writable;
    if (compress() && acceptsGzip() && isCompressible(respHeaders.get("content-type"))) {
      gzip = zlib.createGzip();
      gzip.on("error", () => {}); // cfr. the error listener on writable
      body = writable.pipe(gzip);
      writable.once("error", (err) => gzip?.destroy(err));
      respHeaders.set("Content-Encoding", "gzip");
      respHeaders.append("Vary", "Accept-Encoding");
      respHeaders.delete("Content-Length");
    }
    body.once("end", markFinished);
    body.once("close", emitClose);
    resolveResponse(
      new Response(Readable.toWeb(body) as unknown as ReadableStream, {
        status,
        headers: respHeaders,
      }),
    );
  };

  /** sends a complete response */
  const sendComplete = (body: string | Uint8Array | null) => {
    if (started) {
      throw new Error("[honoAdapter] the response has already been started");
    }
    started = true;
    let content = statusesWithoutBody.has(status) ? null : body;
    if (
      content !== null &&
      content.length >= compressionThreshold &&
      compress() &&
      acceptsGzip() &&
      isCompressible(respHeaders.get("content-type"))
    ) {
      content = zlib.gzipSync(content);
      respHeaders.set("Content-Encoding", "gzip");
      respHeaders.append("Vary", "Accept-Encoding");
    }
    respHeaders.delete("Content-Length"); // Response computes it
    resolveResponse(
      new Response(content as ConstructorParameters<typeof Response>[0], {
        status,
        headers: respHeaders,
      }),
    );
    markFinished();
  };

  const writable = new ResponseBodyStream(startStreaming);
  // When the client goes away, the web stream is cancelled and this stream fails. Like an
  // http.ServerResponse, that must not crash the process: it is reported via onClose.
  writable.on("error", () => {});
  writable.once("close", () => {
    if (!finished) {
      emitClose();
    }
  });

  const setHeader = (name: string, value: string | number | readonly string[]) => {
    if (Array.isArray(value)) {
      respHeaders.delete(name);
      value.forEach((v) => respHeaders.append(name, String(v)));
    } else if (name.toLowerCase() === "content-type") {
      respHeaders.set(name, withCharset(String(value)));
    } else {
      respHeaders.set(name, String(value));
    }
  };

  const resp: TSriHttpResponse = {
    get headersSent() {
      return started;
    },
    get finished() {
      return finished;
    },
    get destroyed() {
      return writable.destroyed || raw.signal?.aborted === true;
    },
    setStatus: (s) => {
      status = s;
    },
    setHeader,
    setHeaders: (hdrs) => {
      Object.entries(hdrs).forEach(([name, value]) => setHeader(name, value));
    },
    flushHeaders: startStreaming,
    flush: () => {
      gzip?.flush();
    },
    supportsTrailers: false,
    addTrailers: () => {
      // a Fetch Response has no trailers
    },
    write: (chunk) => writable.write(chunk),
    end: (chunk) => {
      if (!started) {
        sendComplete(chunk === undefined ? null : chunk);
      } else if (chunk === undefined) {
        writable.end();
      } else {
        writable.end(chunk);
      }
    },
    send: (body) => {
      if (body === undefined || body === null) {
        sendComplete(null);
      } else if (typeof body === "string") {
        if (!respHeaders.has("content-type")) {
          respHeaders.set("Content-Type", "text/html; charset=utf-8");
        }
        sendComplete(body);
      } else if (body instanceof Uint8Array) {
        if (!respHeaders.has("content-type")) {
          respHeaders.set("Content-Type", "application/octet-stream");
        }
        sendComplete(body);
      } else {
        if (!respHeaders.has("content-type")) {
          respHeaders.set("Content-Type", "application/json; charset=utf-8");
        }
        sendComplete(JSON.stringify(body));
      }
    },
    destroy: () => {
      writable.destroy();
      if (!started) {
        started = true;
        resolveResponse(Response.error());
      }
    },
    closeConnection: () => {
      const { incoming, outgoing } = bindings;
      if (incoming ? incoming.complete : bodyComplete) {
        return; // body fully read: the connection can be reused
      }
      if (!started) {
        // the server closes the connection after the response
        respHeaders.set("Connection", "close");
      }
      if (!incoming || !outgoing) {
        // no access to the socket: a streaming response already got 'Connection: close'
        return;
      }
      // @hono/node-server: the headers may already be sent, close the socket explicitly
      const closeSocket = () => {
        if (!incoming.complete && incoming.socket && !incoming.socket.destroyed) {
          incoming.socket.end(); // flushes the response, then closes
        }
      };
      if (outgoing.writableFinished) {
        closeSocket();
      } else {
        outgoing.once("finish", closeSocket);
      }
    },
    onClose: (listener) => {
      closeListeners.push(listener);
    },
    onFinish: (listener) => {
      finishListeners.push(listener);
    },
    onDrain: (listener) => {
      writable.on("drain", listener);
    },
    writable: writable as Writable,
  };

  const state: TRequestState = {
    resp,
    response,
    body: undefined,
    req: undefined as unknown as TSriHttpRequest,
  };

  state.req = {
    method: raw.method,
    path: url.pathname,
    originalUrl: `${url.pathname}${url.search}`,
    query,
    get params() {
      return c.req.param() ?? {};
    },
    headers,
    protocol: url.protocol.replace(/:$/, ""),
    get body() {
      return state.body;
    },
    get bodyStream() {
      return getBodyStream();
    },
    // @hono/node-server: the Node.js request knows it first (the web stream may lag behind)
    isComplete: () => (bindings.incoming ? bindings.incoming.complete : bodyComplete),
    onClose: (listener) => {
      raw.signal?.addEventListener("abort", listener);
      if (bindings.incoming) {
        // the abort signal of @hono/node-server is not always fired on a client disconnect
        bindings.incoming.once("close", listener);
      }
    },
    get bodyParsingMs() {
      return state.bodyParsingMs;
    },
    native: c,
  };
  return state;
};

/**
 * The Hono implementation of TSriHttpAdapter: registers everything on the given Hono app.
 * The app is typed structurally, so sri4node does not depend on (a version of) hono.
 */
const honoAdapter = (app: THonoAppLike): TSriHttpAdapter => {
  let compressionEnabled = false;
  const states = new WeakMap<Request, TRequestState>();
  const stateOf = (c: THonoContextLike) => {
    let state = states.get(c.req.raw);
    if (state === undefined) {
      state = createRequestState(c, () => compressionEnabled);
      states.set(c.req.raw, state);
    }
    return state;
  };

  const use = (middleware: TSriHttpMiddleware) => {
    app.use(async (c, next) => {
      const state = stateOf(c);
      let nextPromise: Promise<void> | undefined;
      await middleware(state.req, state.resp, () => {
        nextPromise = next();
      });
      if (nextPromise !== undefined) {
        await nextPromise;
        return undefined;
      }
      // the middleware answered the request itself
      return state.response;
    });
  };

  return {
    use,
    route: (method: string, path: string, handler: TSriHttpHandler) => {
      app.on(method.toUpperCase(), path, async (c) => {
        const state = stateOf(c);
        handler(state.req, state.resp)
          .catch((err) => {
            console.error("[honoAdapter] unhandled error in route handler", err);
            if (!state.resp.headersSent) {
              state.resp.setStatus(500);
              state.resp.send("Internal Server Error.");
            } else {
              state.resp.destroy();
            }
          })
          .finally(() => {
            // a handler that did not answer (for example because the client is gone)
            if (!state.resp.headersSent) {
              state.resp.end();
            }
          });
        return state.response;
      });
    },
    // Not Hono's compress() middleware: its CompressionStream cannot be flushed, so it holds back
    // the keep-alive spaces of a streaming response, and proxies (CloudFront, a load balancer)
    // then close a connection that stays silent too long. Tested: the keep-alive test with gzip
    // fails with it. The adapter's own gzip (zlib) can be flushed (cfr. resp.flush).
    useCompression: () => {
      compressionEnabled = true;
    },
    useJsonBodyParser: ({ limit }) => {
      const maxBytes = parseSizeLimit(limit);
      use(async (req, resp, next) => {
        const mediaType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
        if (!hasBody(req.headers) || mediaType !== "application/json") {
          next();
          return;
        }
        const state = stateOf(req.native as THonoContextLike);
        const start = performance.now();
        const fail = (s: number, msg: string) => {
          resp.setStatus(s);
          resp.send(msg);
        };
        if (Number(req.headers["content-length"] ?? 0) > maxBytes) {
          fail(413, "request entity too large");
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        try {
          for await (const chunk of req.bodyStream) {
            size += chunk.length;
            if (size > maxBytes) {
              fail(413, "request entity too large");
              return;
            }
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
        } catch (err) {
          fail(400, "request aborted");
          return;
        }
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          // like express.json() with strict: false: any JSON value, and {} for an empty body
          state.body = text.trim() === "" ? {} : JSON.parse(text);
        } catch (err) {
          fail(400, `invalid JSON: ${(err as Error).message}`);
          return;
        }
        state.bodyParsingMs = performance.now() - start;
        next();
      });
    },
  };
};

export { honoAdapter };
export type { THonoAppLike, THonoContextLike };
