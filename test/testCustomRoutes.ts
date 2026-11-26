// Utility methods for calling the SRI interface
import { assert } from "chai";
import sleep from "await-sleep";
import fs from "fs";
import * as streamEqual from "stream-equal";
import zlib from "zlib";
import FormData from "form-data";
import { performance } from "perf_hooks";
import http from "http";

import { waitForUploadFile } from "./context/sharedTestState";

module.exports = function (httpClient) {
  describe("Custom routes", () => {
    it("should return the response for the custom route", async () => {
      const response = await httpClient.get({
        path: "/persons/de32ce31-af0c-4620-988e-1d0de282ee9d/simple",
        auth: "kevin",
      });
      assert.equal(response.body.firstname, "Kevin");
      assert.equal(response.body.lastname, "Boon");
    });

    it("should forbid the custom route because of a secure function", async () => {
      const response = await httpClient.get({
        path: "/persons/da6dcc12-c46f-4626-a965-1a00536131b2/simple",
        auth: "ingrid",
      });
      assert.equal(response.status, 403);
    });

    it("should return a server error for a problematic custom handler", async () => {
      const result = await httpClient.get({
        path: "/persons/00000000-0000-0000-0000-000000000000/simple",
        auth: "kevin",
      });
      assert.equal(result.status, 500);
    });

    it("should return the response for the custom 'like' route with alterMapping", async () => {
      const response = await httpClient.get({
        path: "/persons/de32ce31-af0c-4620-988e-1d0de282ee9d/simpleLike",
        auth: "kevin",
      });
      assert.equal(Object.keys(response.body).length, 2);
      assert.equal(response.body.firstname, "Kevin");
      assert.equal(response.body.lastname, "Boon");
    });

    it("should return the response for the custom 'like' route with transformResponse", async () => {
      const response = await httpClient.get({
        path: "/persons/de32ce31-af0c-4620-988e-1d0de282ee9d/simpleLike2",
        auth: "kevin",
      });
      assert.equal(Object.keys(response.body).length, 2);
      assert.equal(response.body.firstname, "Kevin");
      assert.equal(response.body.lastname, "Boon");
    });

    it("should return the response for the custom 'like' route for forbidden user in 'original' route", async () => {
      await httpClient.get({
        path: "/persons/da6dcc12-c46f-4626-a965-1a00536131b2/simpleLike",
        auth: "ingrid",
      });
    });

    it("no auth should be forbidden for the custom 'like' route", async () => {
      const result = await httpClient.get({
        path: "/persons/da6dcc12-c46f-4626-a965-1a00536131b2/simpleLike",
        auth: null,
      });
      assert.equal(result.status, 401);
    });
    it("\"query\" overwrite should worki for the custom 'like' route", async () => {
      const result = await httpClient.get({
        path: "http://localhost:5000/persons/likeWithCommunitiesError?communities=/communities/8bf649b4-c50a-4ee9-9b02-877aa0a71849",
        auth: "sabine",
      });
      assert.equal(result.status, 404);
      assert.equal(result.body.errors[0].code, "invalid.query.parameter");
    });
    it("streaming is not allowed in batch", async () => {
      // create a batch array
      const batch = [
        {
          href: "/persons/downStreamJSON",
          verb: "GET",
        },
      ];
      const result = await httpClient.put({ path: "/persons/batch", body: batch, auth: "kevin" });
      assert.equal(result.status, 400);
      assert.equal(result.body[0].body.errors[0].code, "streaming.not.allowed.in.batch");
    });

    it("streamingHandler JSON stream should work", async function () {
      const start = Date.now();
      const { status, headers, body } = await httpClient.get({
        path: `/persons/downStreamJSON`,
        auth: "sabine",
        streaming: true,
      });
      const duration = Date.now() - start;

      assert.equal(status, 200);
      assert.equal(headers["content-type"], "application/json; charset=utf-8");

      const bufArr: any[] = [];
      for await (const data of body) {
        bufArr.push(data);
      }
      const result = JSON.parse(bufArr.join(""));

      assert.equal(result[0].firstname, "Rita");
      assert.equal(result[0].lastname, "James");
      assert.equal(result[1].firstname, "Regina");
      assert.equal(result[1].lastname, "Sullivan");

      assert.isBelow(
        duration,
        500,
        `Streaming request took more than 500ms (${duration}) before starting to stream !`,
      );
    }).timeout(4000);

    it("streamingHandler binary stream should work", async () => {
      const fileRead = fs.createReadStream("test/files/test.jpg");

      const { status, headers, body } = await httpClient.get({
        path: `/persons/downStreamBinary`,
        auth: "kevin",
        streaming: true,
      });
      assert.equal(status, 200);
      assert.equal(headers["content-type"], "image/jpeg");
      assert.equal(headers["content-disposition"], "inline; filename=test.jpg");

      const equal = await streamEqual.default(body, fileRead);
      assert.equal(equal, true);
    });

    it("streaming file upload (multipart form) with incorrect data should return error", async () => {
      const result = await httpClient.post({
        path: "/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a/upStream",
        body: {},
        auth: "kevin",
      });
      assert.equal(result.status, 400);
      assert.equal(result.body.errors[0].code, "error.initialising.busboy");
    });

    it("streaming file upload (multipart form) should work", async () => {
      const formData = new FormData();
      formData.append("image", fs.createReadStream("test/files/test.jpg"));
      formData.append("pdf", fs.createReadStream("test/files/test.pdf"));

      const response = await httpClient.post({
        path: `/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a/upStream`,
        headers: formData.getHeaders(),
        body: formData,
      });

      assert.equal(response.status, 200);
      assert.deepStrictEqual(response.body, ["OK"]);

      // Here we have a race condition if we immediatly read the person: as the transaction of the upload
      // is only commited after finishing the stream, the read start task can start before the commit is
      // done -> work around with sleep (maybe sri4node should be redesigned, to support streaming request
      // but sending a non-streaming answer)
      await sleep(500);

      const p = await httpClient.get({
        path: "/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a",
        auth: "eddy",
      });
      assert.notEqual(p.body.picture, null);
    });

    /**
     * Start a multipart upload, wait until the server-side busboy handler received the
     * file part (so the request really holds a transaction), then abort it.
     */
    const abortedUpload = async (testId: string) => {
      const boundary = "----sri4nodeTestBoundary";
      const arrived = waitForUploadFile(testId, 3000); // register before sending
      const req = http.request({
        host: "localhost",
        port: 5000,
        method: "POST",
        path: `/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a/upStreamSignalled?testId=${testId}`,
        headers: {
          "content-type": `multipart/form-data; boundary=${boundary}`,
          "transfer-encoding": "chunked",
        },
      });
      req.on("error", () => {}); // the abort is intended
      req.write(
        `--${boundary}\r\n` +
          'Content-Disposition: form-data; name="image"; filename="test.jpg"\r\n' +
          "Content-Type: image/jpeg\r\n\r\n" +
          "partial content without closing boundary",
      );
      try {
        await arrived;
      } finally {
        req.destroy(); // client abort mid-upload (also on timeout: don't leave it open)
      }
    };

    /** Fail clearly instead of hanging until the mocha timeout. */
    const withTimeout = <T>(p: Promise<T>, ms: number, msg: string): Promise<T> => {
      let timer: NodeJS.Timeout;
      return Promise.race([
        p,
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(msg)), ms);
        }),
      ]).finally(() => clearTimeout(timer));
    };

    it("streaming file upload (multipart form) interrupted by the client should not hang or leak", async () => {
      const poolSize = 16; // cfr. db pool max in test config
      const nrOfAborts = poolSize + 4;
      let reachedBusboy = 0;

      // sequential on purpose: if every abort leaked its connection, upload nr poolSize+1
      // would never get a connection, never reach busboy, and fail with a clear timeout
      for (let i = 0; i < nrOfAborts; i++) {
        await abortedUpload(`abort-${Date.now()}-${i}`);
        reachedBusboy++;
      }
      assert.isAbove(
        reachedBusboy,
        poolSize,
        "not enough uploads reached busboy to prove there is no connection leak",
      );

      // give the server time to roll back
      await sleep(500);

      for (let i = 0; i < 5; i++) {
        const response = await withTimeout(
          httpClient.get({
            path: "/persons?communities=/communities/8bf649b4-c50a-4ee9-9b02-877aa0a71849",
            auth: "sabine",
          }),
          2000,
          "request did not finish: db connections leaked by aborted uploads?",
        );
        assert.equal(response.status, 200);
      }
    }).timeout(30000);

    it("onlyCustom should work", async () => {
      const response = await httpClient.get({ path: "/onlyCustom", auth: "kevin" });
      assert.equal(response.body.bar, "foo");
    });

    it("streaming custom route: status and headers set via beforeStreamingHandler should be returned to client", async () => {
      const { status, headers } = await httpClient.post({
        path: "/persons/test_before_streaming_handler",
        body: {},
        auth: "kevin",
        streaming: true,
      });
      assert.equal(status, 204);
      assert.equal(
        headers["MyTestHeader".toLowerCase()],
        "MyTestValue",
        "expected header is missing",
      );
    });

    it("streaming custom route: a body fully consumed in beforeStreamingHandler should not be treated as an aborted request", async () => {
      // text/plain: bodyParser.json skips it, so the body really arrives via sriRequest.inStream
      const payload = "some plain text body ".repeat(100);
      const { status, body } = await new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const req = http.request(
            {
              host: "localhost",
              port: 5000,
              method: "POST",
              path: "/persons/consume_body_in_before_streaming_handler",
              headers: {
                "content-type": "text/plain",
                authorization: `Basic ${Buffer.from("kevin@email.be:pwd").toString("base64")}`,
              },
            },
            (res) => {
              let data = "";
              res.setEncoding("utf8");
              res.on("data", (c) => (data += c));
              res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
              res.on("error", reject);
            },
          );
          req.on("error", reject);
          req.end(payload);
        },
      );

      // a false positive of the abort check would give 499 and skip the streamingHandler
      assert.equal(status, 200, `unexpected status ${status}: ${body}`);
      const parsed = JSON.parse(body);
      assert.equal(parsed.length, 1);
      // make sure the test really covers the case: the stream ended AND was auto-destroyed
      assert.equal(parsed[0].inStreamDestroyed, true);
      assert.equal(parsed[0].consumedBody, payload);
    });

    it("streaming file upload interrupted by the client: transaction stays usable until the handler settled", async () => {
      const testId = `t${Date.now()}`;
      const boundary = "----sri4nodeTestBoundary";
      const req = http.request({
        host: "localhost",
        port: 5000,
        method: "POST",
        path: `/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a/upStreamSlowHandler?testId=${testId}`,
        headers: {
          "content-type": `multipart/form-data; boundary=${boundary}`,
          "transfer-encoding": "chunked",
        },
      });
      req.on("error", () => {}); // the abort is intended
      req.write(
        `--${boundary}\r\n` +
          'Content-Disposition: form-data; name="image"; filename="test.jpg"\r\n' +
          "Content-Type: image/jpeg\r\n\r\n" +
          "partial content without closing boundary",
      );
      await sleep(300);
      req.destroy(); // client abort mid-upload

      // handler waits 300ms after the abort before doing its db work
      await sleep(1000);

      const response = await httpClient.get({
        path: `/persons/late_db_work_result/${testId}`,
        auth: "kevin",
      });
      assert.equal(response.status, 200);
      assert.equal(
        response.body.result,
        "ok",
        "transaction was released before the streaming handler settled",
      );
    }).timeout(10000);

    it("streaming file upload: an application/parser error before the input ended should not be reported as a client abort (499)", async () => {
      const boundary = "----sri4nodeTestBoundary";
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "localhost",
            port: 5000,
            method: "POST",
            path: "/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a/upStreamRejectFile",
            headers: {
              "content-type": `multipart/form-data; boundary=${boundary}`,
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
            req.destroy(); // we got the answer, stop sending
          },
        );
        req.on("error", () => {}); // server may close the socket while we are still sending
        setTimeout(() => reject(new Error("no response received")), 5000);
        // the client does NOT abort and does NOT end the body: input stays unfinished
        req.write(
          `--${boundary}\r\n` +
            'Content-Disposition: form-data; name="image"; filename="test.jpg"\r\n' +
            "Content-Type: image/jpeg\r\n\r\n" +
            "partial content without closing boundary",
        );
      });

      assert.notEqual(status, 499, "application error was replaced by a false client abort");
      assert.equal(status, 413);
    }).timeout(10000);

    it("streaming file upload: handler rejecting during an unfinished upload should report its error and not hang", async () => {
      const boundary = "----sri4nodeTestBoundary";
      const sendUnfinishedUpload = () =>
        new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              host: "localhost",
              port: 5000,
              method: "POST",
              path: "/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a/upStreamHandlerThrows",
              headers: {
                "content-type": `multipart/form-data; boundary=${boundary}`,
                "transfer-encoding": "chunked",
              },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
              req.destroy();
            },
          );
          req.on("error", () => {}); // server may close the socket while we are still sending
          setTimeout(() => {
            req.destroy();
            reject(new Error("no response: parser kept waiting after the handler rejected"));
          }, 3000);
          // body is NOT ended and NOT aborted: the upload stays unfinished
          req.write(
            `--${boundary}\r\n` +
              'Content-Disposition: form-data; name="image"; filename="test.jpg"\r\n' +
              "Content-Type: image/jpeg\r\n\r\n" +
              "partial content without closing boundary",
          );
        });

      // more than the pool size: a held transaction per request would exhaust the pool
      for (let i = 0; i < 20; i++) {
        const status = await sendUnfinishedUpload();
        assert.equal(status, 422, "the original handler error should be reported");
      }
    }).timeout(30000);

    /**
     * Send part of a text body to `path`, abort it while a hook is consuming it,
     * and return the server error log lines that were written meanwhile.
     */
    const abortWhileBodyIsConsumed = async (path: string): Promise<string[]> => {
      const logged: string[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
        origError(...args);
      };
      try {
        const req = http.request({
          host: "localhost",
          port: 5000,
          method: "POST",
          path,
          headers: { "content-type": "text/plain", "transfer-encoding": "chunked" },
        });
        req.on("error", () => {}); // the abort is intended
        req.write("partial body, never finished");
        await sleep(300); // let the hook start reading
        req.destroy();
        await sleep(500); // let the server handle the abort
      } finally {
        console.error = origError;
      }
      return logged.filter((l) => /Unexpected error|internal\.server\.error|"status":500/.test(l));
    };

    it("client abort while a hook consumes the body should not be handled as a server error", async () => {
      const serverErrors = await abortWhileBodyIsConsumed("/persons/consume_body_aborted");
      assert.deepEqual(serverErrors, [], "client abort was handled as a server error");
    }).timeout(10000);

    it("client abort while transformRequest consumes the body should not be handled as a server error", async () => {
      const serverErrors = await abortWhileBodyIsConsumed(
        "/persons/consume_body_aborted_transform",
      );
      assert.deepEqual(
        serverErrors,
        [],
        "client abort in transformRequest was handled as a server error",
      );
    }).timeout(10000);

    it("streaming custom route: error handling of error in streamingHandler", async () => {
      const bufArr: any[] = [];
      let catchedErr = null;
      let headers = null;
      try {
        const result = await httpClient.post({
          path: "/persons/bad_request",
          body: {},
          auth: "kevin",
          streaming: true,
        });
        const body = result.body;
        headers = result.headers;
        for await (const data of body) {
          bufArr.push(data);
        }
      } catch (err) {
        catchedErr = err;
      }
      assert.equal(catchedErr !== null, true, "expected a http error");
      assert.equal((catchedErr as any).code, "UND_ERR_SOCKET", "expected a connection reset error");

      const partialBody = bufArr.toString();
      assert.equal(
        partialBody.includes(
          "Error in streaming request after headers were sent; destroying stream.",
        ),
        true,
        "expected generic error message in partial body",
      );
      const reqId = headers !== null ? headers["vsko-req-id"] : undefined;
      assert.equal(reqId !== undefined, true, "expected vsko-req-id to be set");
      assert.equal(
        partialBody.includes(reqId),
        true,
        "expected error code missing in partial body",
      );
    });

    it("streaming file upload: handler resolving during an unfinished upload should finish the response and not hang", async () => {
      const boundary = "----sri4nodeTestBoundary";
      const sendUnfinishedUpload = () =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          let timer: NodeJS.Timeout;
          const req = http.request(
            {
              host: "localhost",
              port: 5000,
              method: "POST",
              path: "/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a/upStreamHandlerResolvesEarly",
              headers: {
                "content-type": `multipart/form-data; boundary=${boundary}`,
                "transfer-encoding": "chunked",
              },
            },
            (res) => {
              let body = "";
              res.setEncoding("utf8");
              res.on("data", (c) => (body += c));
              // wait for the END of the response: with JSON streaming the 200 header is sent early
              res.on("end", () => {
                clearTimeout(timer);
                req.destroy();
                resolve({ status: res.statusCode ?? 0, body });
              });
              res.on("error", () => {});
            },
          );
          req.on("error", () => {}); // server may close the socket while we are still sending
          timer = setTimeout(() => {
            req.destroy();
            reject(
              new Error("response not finished: parser kept waiting after the handler resolved"),
            );
          }, 3000);
          // body is NOT ended and NOT aborted: the client waits for the response first
          req.write(
            `--${boundary}\r\n` +
              'Content-Disposition: form-data; name="image"; filename="test.jpg"\r\n' +
              "Content-Type: image/jpeg\r\n\r\n" +
              "partial content without closing boundary",
          );
        });

      // more than the pool size: a held transaction per request would exhaust the pool
      for (let i = 0; i < 20; i++) {
        const { status, body } = await sendUnfinishedUpload();
        assert.equal(status, 200);
        assert.deepEqual(JSON.parse(body), [{ result: "accepted" }]);
      }
    }).timeout(30000);

    it("streaming file upload: a specific SriError from the handler should survive a client disconnect", async () => {
      const testId = `t${Date.now()}`;
      const boundary = "----sri4nodeTestBoundary";
      const req = http.request({
        host: "localhost",
        port: 5000,
        method: "POST",
        path: `/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a/upStreamThrowsAfterDisconnect?testId=${testId}`,
        headers: {
          "content-type": `multipart/form-data; boundary=${boundary}`,
          "transfer-encoding": "chunked",
        },
      });
      req.on("error", () => {}); // the abort is intended
      req.write(
        `--${boundary}\r\n` +
          'Content-Disposition: form-data; name="image"; filename="test.jpg"\r\n' +
          "Content-Type: image/jpeg\r\n\r\n" +
          "partial content without closing boundary",
      );
      await sleep(300);
      req.destroy(); // client disconnects mid-upload
      await sleep(500); // let the server handle the error

      const response = await httpClient.get({
        path: `/persons/error_seen_by_hook/${testId}`,
        auth: "kevin",
      });
      assert.equal(response.status, 200);
      assert.deepEqual(
        response.body.error,
        { status: 422, code: "handler.failed.after.disconnect" },
        "the handler error was replaced by a 499",
      );
    }).timeout(10000);

    it("streaming file upload: after early cancellation the connection is closed, so a reusing keep-alive client does not stall", async () => {
      const boundary = "----sri4nodeTestBoundary";
      // one socket only: a follow-up request would have to reuse the upload's socket
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      try {
        let socket: import("net").Socket | undefined;

        // 1) unfinished upload; the client does NOT destroy the request, it only waits for the response
        const { status, body } = await withTimeout(
          new Promise<{ status: number; body: string }>((resolve, reject) => {
            const req = http.request(
              {
                agent,
                host: "localhost",
                port: 5000,
                method: "POST",
                path: "/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a/upStreamHandlerResolvesEarly",
                headers: {
                  "content-type": `multipart/form-data; boundary=${boundary}`,
                  "transfer-encoding": "chunked",
                },
              },
              (res) => {
                let data = "";
                res.setEncoding("utf8");
                res.on("data", (c) => (data += c));
                res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
                res.on("error", reject);
              },
            );
            req.on("socket", (s) => {
              socket = s;
            });
            req.on("error", () => {}); // the server may close the socket while we are still sending
            req.write(
              `--${boundary}\r\n` +
                'Content-Disposition: form-data; name="image"; filename="test.jpg"\r\n' +
                "Content-Type: image/jpeg\r\n\r\n" +
                "partial content without closing boundary",
            );
          }),
          3000,
          "response not finished after the handler resolved",
        );
        assert.equal(status, 200);
        assert.deepEqual(JSON.parse(body), [{ result: "accepted" }]);
        assert.isDefined(socket, "test setup: no socket captured");

        // 2) the server must close the half-read connection instead of waiting for the rest of the body
        const s = socket as import("net").Socket;
        if (!s.destroyed) {
          await withTimeout(
            new Promise<void>((resolve) => s.once("close", () => resolve())),
            2000,
            "server kept the connection with an unfinished request body open",
          );
        }

        // 3) a follow-up request via the same agent must succeed and not stall on the old socket
        const followUp = await withTimeout(
          new Promise<number>((resolve, reject) => {
            const req = http.request(
              {
                agent,
                host: "localhost",
                port: 5000,
                method: "GET",
                path: "/persons/de32ce31-af0c-4620-988e-1d0de282ee9d/simple",
                headers: {
                  authorization: `Basic ${Buffer.from("kevin@email.be:pwd").toString("base64")}`,
                },
              },
              (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
                res.on("error", reject);
              },
            );
            req.on("error", reject);
            req.end();
          }),
          2000,
          "follow-up request on the keep-alive agent stalled",
        );
        assert.equal(followUp, 200);
      } finally {
        agent.destroy(); // never leave keep-alive sockets open: they keep mocha alive
      }
    }).timeout(10000);

    it("streaming file upload: an unrelated database error after a client disconnect should not become a 499", async () => {
      const testId = `dberr-${Date.now()}`;
      const boundary = "----sri4nodeTestBoundary";
      const req = http.request({
        host: "localhost",
        port: 5000,
        method: "POST",
        path: `/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a/upStreamDbErrorAfterDisconnect?testId=${testId}`,
        headers: {
          "content-type": `multipart/form-data; boundary=${boundary}`,
          "transfer-encoding": "chunked",
        },
      });
      req.on("error", () => {}); // the abort is intended
      req.write(
        `--${boundary}\r\n` +
          'Content-Disposition: form-data; name="image"; filename="test.jpg"\r\n' +
          "Content-Type: image/jpeg\r\n\r\n" +
          "partial content without closing boundary",
      );
      await sleep(300);
      req.destroy(); // client disconnects mid-upload
      await sleep(500); // let the server handle the error

      const response = await httpClient.get({
        path: `/persons/error_seen_by_hook/${testId}`,
        auth: "kevin",
      });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const seen = response.body.error;
      assert.isNotNull(seen, "errorHandler did not see an error");
      // the unrelated database error must be reported as a server error, not as a client abort
      assert.deepEqual(
        { status: seen.status, code: seen.code },
        { status: 500, code: "internal.server.error" },
        "the database error was replaced by a 499",
      );
    }).timeout(10000);

    it("streaming binary upload: handler that ends the response before returning still gets its half-read connection closed", async () => {
      const boundary = "----sri4nodeTestBoundary";
      // one socket only: a follow-up request would have to reuse the upload's socket
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      try {
        let socket: import("net").Socket | undefined;

        // 1) unfinished upload; the client does NOT destroy the request, it only waits for the response
        const { status, body } = await withTimeout(
          new Promise<{ status: number; body: string }>((resolve, reject) => {
            const req = http.request(
              {
                agent,
                host: "localhost",
                port: 5000,
                method: "POST",
                path: "/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a/upStreamBinaryEndsResponseEarly",
                headers: {
                  "content-type": `multipart/form-data; boundary=${boundary}`,
                  "transfer-encoding": "chunked",
                },
              },
              (res) => {
                let data = "";
                res.setEncoding("utf8");
                res.on("data", (c) => (data += c));
                res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
                res.on("error", reject);
              },
            );
            req.on("socket", (s) => {
              socket = s;
            });
            req.on("error", () => {}); // the server may close the socket while we are still sending
            req.write(
              `--${boundary}\r\n` +
                'Content-Disposition: form-data; name="image"; filename="test.jpg"\r\n' +
                "Content-Type: image/jpeg\r\n\r\n" +
                "partial content without closing boundary",
            );
          }),
          3000,
          "response not finished after the handler ended it",
        );
        assert.equal(status, 200);
        assert.equal(body, "OK");
        assert.isDefined(socket, "test setup: no socket captured");

        // 2) the server must close the half-read connection, although 'finish' fired before the cancel
        const s = socket as import("net").Socket;
        if (!s.destroyed) {
          await withTimeout(
            new Promise<void>((resolve) => s.once("close", () => resolve())),
            2000,
            "server kept the connection with an unfinished request body open",
          );
        }

        // 3) a follow-up request via the same agent must succeed and not stall on the old socket
        const followUp = await withTimeout(
          new Promise<number>((resolve, reject) => {
            const req = http.request(
              {
                agent,
                host: "localhost",
                port: 5000,
                method: "GET",
                path: "/persons/de32ce31-af0c-4620-988e-1d0de282ee9d/simple",
                headers: {
                  authorization: `Basic ${Buffer.from("kevin@email.be:pwd").toString("base64")}`,
                },
              },
              (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
                res.on("error", reject);
              },
            );
            req.on("error", reject);
            req.end();
          }),
          2000,
          "follow-up request on the keep-alive agent stalled",
        );
        assert.equal(followUp, 200);
      } finally {
        agent.destroy(); // never leave keep-alive sockets open: they keep mocha alive
      }
    }).timeout(10000);

    describe("keep-alive mechanism (send something on a regular interval to keep the connection alive)", () => {
      const streamingKeepAliveTimeoutMillis = 3_000; // cfr. ./context.js should be the same value !

      it("should kick in when there are huge time gaps within the stream", async () => {
        const { body } = await httpClient.get({ path: "/customStreaming", streaming: true });

        let maxIntervalWithoutData = 0;
        let lastRcv = performance.now();
        const bufArr: string[] = [];
        for await (const data of body) {
          const curTime = performance.now();
          const duration = curTime - lastRcv;
          if (duration > maxIntervalWithoutData) {
            maxIntervalWithoutData = duration;
          }
          bufArr.push(data.toString());
          lastRcv = curTime;
        }
        // expect(maxIntervalWithoutData).to.be.below(streamingKeepAliveTimeoutMillis + 500);
        assert.strictEqual(maxIntervalWithoutData < streamingKeepAliveTimeoutMillis + 500, true);
        assert.deepEqual(JSON.parse(bufArr.join("")), ["f", "o", "o", "b", "a", "r", "!"]);
      });

      it("should kick in when there are huge time gaps within the stream with gzip compression enabled", async () => {
        const { body } = await httpClient.get({
          path: "/customStreaming?slowstart",
          streaming: true,
          headers: { "Accept-Encoding": "gzip" },
        });
        let maxIntervalWithoutData = 0;
        let lastRcv = performance.now();
        const bufArr: any[] = [];
        for await (const data of body) {
          const curTime = performance.now();
          const duration = curTime - lastRcv;
          if (duration > maxIntervalWithoutData) {
            maxIntervalWithoutData = duration;
          }
          bufArr.push(data);
          lastRcv = curTime;
        }
        // make sure context.ts sets streamingKeepAliveTimeoutMillis to 3_000 seconds
        // expect(maxIntervalWithoutData).to.be.below(streamingKeepAliveTimeoutMillis + 500);
        assert.strictEqual(maxIntervalWithoutData < streamingKeepAliveTimeoutMillis + 500, true);
        const jsonTxt = zlib.gunzipSync(Buffer.concat(bufArr));
        assert.deepEqual(JSON.parse(jsonTxt.toString()), ["foo"]);
      });
    });
  });
};
