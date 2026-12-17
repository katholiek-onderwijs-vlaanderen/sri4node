import assert from "assert";
import { THttpClient } from "./httpClient";

export default function (httpClient: THttpClient) {
  const requestServerTimingHdr = {
    "Request-Server-Timing": "true",
  };

  describe("ServerTiming", () => {
    it("single get", async () => {
      const response = await httpClient.get({
        path: "/cities/38002",
        headers: requestServerTimingHdr,
      });
      assert.strictEqual(
        response.headers["server-timing"] !== undefined,
        true,
        "Server-Timing header is missing in headers.",
      );
    });

    it("list get", async () => {
      const response = await httpClient.get({ path: "/cities", headers: requestServerTimingHdr });
      assert.strictEqual(
        response.headers["server-timing"] !== undefined,
        true,
        "Server-Timing header is missing in headers.",
      );
    });

    it("batch should report the body parsing time", async () => {
      const batch = [[{ href: "/cities/38002", verb: "GET" }]];
      const response = await httpClient.put({
        path: "/batch",
        body: batch,
        headers: requestServerTimingHdr,
      });
      assert.match(response.headers["server-timing"] as string, /(^|, )body-parsing;dur=/);
    });

    it("a get without a body should not report body parsing", async () => {
      const response = await httpClient.get({
        path: "/cities/38002",
        headers: requestServerTimingHdr,
      });
      assert.doesNotMatch(response.headers["server-timing"] as string, /body-parsing/);
    });

    it("batch", async () => {
      const batch = [
        [
          {
            href: "/cities/38002",
            verb: "GET",
          },
        ],
      ];

      const response = await httpClient.put({
        path: "/batch",
        body: batch,
        headers: requestServerTimingHdr,
      });
      assert.strictEqual(
        response.headers["server-timing"] !== undefined,
        true,
        "Server-Timing header is missing in headers.",
      );
    });

    it("batch - streaming", async () => {
      const batch = [
        [
          {
            href: "/cities/38002",
            verb: "GET",
          },
        ],
      ];
      const response = await httpClient.put({
        path: "/batch_streaming",
        body: batch,
        headers: requestServerTimingHdr,
        streaming: true,
      });

      if (process.env.SRI4NODE_TEST_HTTP !== "express") {
        // Hono (Fetch API) cannot send trailers: then no trailer may be announced either
        assert.strictEqual(response.headers["trailer"], undefined);
        for await (const _data of response.body) {
          // just throw away data
        }
        return;
      }
      // Do not check response.trailers here: undici keeps reading the socket in the background and
      // fills in the trailers object as soon as the response is complete, so for a small response the
      // trailers can already be present before the body is consumed (flaky on slow CI runners).
      assert.strictEqual(
        response.headers["trailer"],
        "Server-Timing",
        "Trailer header announcing Server-Timing is missing.",
      );
      assert.strictEqual(
        response.headers["server-timing"],
        undefined,
        "Server-Timing should be sent as a trailer, not as a regular header.",
      );
      for await (const _data of response.body) {
        // just throw away data
      }
      // now, after the stream is consumed, the http trailers should be set
      assert.strictEqual(
        response.trailers["server-timing"] !== undefined,
        true,
        "Server-Timing header is missing in trailers.",
      );
    });
  });
}
