import { assert } from "chai";
import express, { Request, Response } from "express";
import http from "http";
import { AddressInfo } from "net";
import {
  bindHttpResponse,
  expressHttpRequest,
  expressHttpResponse,
  httpResponseOf,
  TSriHttpRequest,
  TSriHttpResponse,
  toExpressHandler,
} from "../../js/httpAdapter";

/**
 * Starts an express server with one route, sends one request to it and returns
 * the status, headers, body and whether the server closed the connection afterwards.
 */
async function roundTrip(
  handler: (req: TSriHttpRequest, resp: TSriHttpResponse) => Promise<void>,
  requestBody?: { chunks: string[]; end: boolean },
) {
  const app = express();
  app.use(express.json({ strict: false }));
  app.post("/things/:key", toExpressHandler(handler));
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<{
      status: number;
      headers: http.IncomingHttpHeaders;
      body: string;
      socketClosed: boolean;
    }>((resolve, reject) => {
      const agent = new http.Agent({ keepAlive: true });
      const clientReq = http.request(
        {
          port,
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
            const socket = clientReq.socket;
            // give the server the chance to close the connection
            setTimeout(() => {
              resolve({
                status: res.statusCode as number,
                headers: res.headers,
                body,
                socketClosed: socket.destroyed || !socket.writable,
              });
              agent.destroy();
            }, 100);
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
    server.closeAllConnections();
    server.close();
  }
}

describe("httpAdapter (express)", () => {
  it("maps the express request onto the neutral model", async () => {
    let seen: TSriHttpRequest | undefined;
    await roundTrip(async (req, resp) => {
      seen = req;
      resp.send({ ok: true });
    });
    assert.isDefined(seen);
    const req = seen as TSriHttpRequest;
    assert.equal(req.method, "POST");
    assert.equal(req.path, "/things/abc");
    assert.equal(req.originalUrl, "/things/abc?x=1");
    assert.deepEqual({ ...req.query }, { x: "1" });
    assert.deepEqual({ ...req.params }, { key: "abc" });
    assert.deepEqual(req.body, { a: 1 });
    assert.equal(req.protocol, "http");
    assert.isTrue(req.isComplete());
    assert.isDefined(req.native);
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

  it("adds a charset to a Content-Type without one, like express does", async () => {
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
      resp.flush(); // must not fail without a compression layer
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
    assert.isFalse(res.socketClosed);
    assert.notEqual(res.headers.connection, "close");
  });

  it("closeConnection closes the connection when the body was not read completely", async () => {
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
    assert.isTrue(res.socketClosed);
  });

  it("binds a response to an sriRequest without adding a property", () => {
    const sriRequest = {};
    const resp = expressHttpResponse({} as Request, { headersSent: false } as unknown as Response);
    assert.isUndefined(httpResponseOf(sriRequest));
    bindHttpResponse(sriRequest, resp);
    assert.strictEqual(httpResponseOf(sriRequest), resp);
    assert.deepEqual(Object.keys(sriRequest), []);
    assert.isFunction(expressHttpRequest);
  });
});
