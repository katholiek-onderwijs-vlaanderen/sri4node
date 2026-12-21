import { assert } from "chai";
import { Hono } from "hono";
import http from "http";
import { honoAdapter } from "../../js/honoAdapter";
import {
  bindHttpResponse,
  httpResponseOf,
  TSriHttpRequest,
  TSriHttpResponse,
} from "../../js/httpAdapter";
import { serveHono } from "../serveHono";

/**
 * Starts a Hono server with one route (through the Hono adapter), sends one request to it and
 * returns the status, headers and body.
 */
async function roundTrip(
  handler: (req: TSriHttpRequest, resp: TSriHttpResponse) => Promise<void>,
  requestBody?: { chunks: string[]; end: boolean },
) {
  const app = new Hono({ strict: false });
  const adapter = honoAdapter(app);
  adapter.useJsonBodyParser({});
  adapter.route("POST", "/things/:key", handler);
  const server = await serveHono(app, 0);
  try {
    return await new Promise<{
      status: number;
      headers: http.IncomingHttpHeaders;
      body: string;
    }>((resolve, reject) => {
      const agent = new http.Agent({ keepAlive: true });
      const clientReq = http.request(
        {
          port: server.port,
          agent,
          method: "POST",
          path: "/things/abc?x=1",
          headers: requestBody
            ? { "content-type": "application/octet-stream", "transfer-encoding": "chunked" }
            : { "content-type": "application/json" },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => {
            resolve({ status: res.statusCode as number, headers: res.headers, body });
            agent.destroy();
          });
        },
      );
      clientReq.on("error", reject);
      if (requestBody) {
        requestBody.chunks.forEach((c) => clientReq.write(c));
        if (requestBody.end) {
          clientReq.end();
        }
      } else {
        clientReq.end(JSON.stringify({ a: 1 }));
      }
    });
  } finally {
    await server.close();
  }
}

describe("httpAdapter (hono)", () => {
  it("maps the Hono request onto the neutral model", async () => {
    let seen: Record<string, unknown> | undefined;
    await roundTrip(async (req, resp) => {
      // read everything inside the handler: the route parameters are only known there
      seen = {
        method: req.method,
        path: req.path,
        originalUrl: req.originalUrl,
        query: { ...req.query },
        params: { ...req.params },
        body: req.body,
        protocol: req.protocol,
        isComplete: req.isComplete(),
        native: req.native,
      };
      resp.send({ ok: true });
    });
    assert.isDefined(seen);
    assert.equal(seen?.method, "POST");
    assert.equal(seen?.path, "/things/abc");
    assert.equal(seen?.originalUrl, "/things/abc?x=1");
    assert.deepEqual(seen?.query, { x: "1" });
    assert.deepEqual(seen?.params, { key: "abc" });
    assert.deepEqual(seen?.body, { a: 1 });
    assert.equal(seen?.protocol, "http");
    assert.isTrue(seen?.isComplete);
    assert.isDefined(seen?.native);
  });

  it("sends status, headers and a JSON body", async () => {
    const res = await roundTrip(async (_req, resp) => {
      resp.setStatus(201);
      resp.setHeaders({ "x-one": "1" });
      resp.setHeader("x-two", "2");
      resp.send({ ok: true });
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers["x-one"], "1");
    assert.equal(res.headers["x-two"], "2");
    assert.deepEqual(JSON.parse(res.body), { ok: true });
  });

  it("adds a charset to a JSON Content-Type without one", async () => {
    const res = await roundTrip(async (_req, resp) => {
      resp.setHeader("Content-Type", "application/json");
      resp.end("{}");
    });
    assert.equal(res.headers["content-type"], "application/json; charset=utf-8");
  });

  it("streams writes and reports headersSent", async () => {
    const sentStates: boolean[] = [];
    const res = await roundTrip(async (_req, resp) => {
      sentStates.push(resp.headersSent);
      resp.flushHeaders();
      sentStates.push(resp.headersSent);
      resp.write("a");
      resp.flush(); // must not fail without compression
      resp.end("b");
    });
    assert.deepEqual(sentStates, [false, true]);
    assert.equal(res.body, "ab");
  });

  it("closeConnection keeps the connection when the body was read completely", async () => {
    const res = await roundTrip(async (_req, resp) => {
      resp.closeConnection();
      resp.send("done");
    });
    assert.notEqual(res.headers.connection, "close");
  });

  it("closeConnection asks to close the connection when the body was not read completely", async () => {
    const res = await roundTrip(
      async (req, resp) => {
        assert.isFalse(req.isComplete());
        resp.closeConnection();
        resp.send("done");
      },
      { chunks: ["part of the body"], end: false },
    );
    assert.equal(res.body, "done");
    assert.equal(res.headers.connection, "close");
  });

  it("binds a response to an sriRequest without adding a property", () => {
    const sriRequest = {};
    const resp = { headersSent: false } as unknown as TSriHttpResponse;
    assert.isUndefined(httpResponseOf(sriRequest));
    bindHttpResponse(sriRequest, resp);
    assert.strictEqual(httpResponseOf(sriRequest), resp);
    assert.deepEqual(Object.keys(sriRequest), []);
  });
});
