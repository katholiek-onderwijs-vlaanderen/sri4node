import assert from "assert";
import fs from "fs";
import FormData from "form-data";
import { stdout } from "test-console";
import { THttpClient } from "./httpClient";
import { handleRequestDebugLog } from "../js/common";
import { runInRequestContext } from "../js/requestContext";

const setLogLvl = async (httpClient: THttpClient, logdebug) => {
  const response = await httpClient.post({
    path: "/setlogdebug",
    body: logdebug,
    headers: { "x-sri4node-log-secret": "a-secret-for-the-logging-routes" },
  });
  assert.equal(response.status, 200);
};

module.exports = function (httpClient: THttpClient) {
  describe("Logging", () => {
    after(async () => {
      await setLogLvl(httpClient, false);
    });

    describe("request id", () => {
      const logObjectsOf = (logLines: string[]) =>
        logLines.flatMap((l) => {
          try {
            return [JSON.parse(l)];
          } catch {
            return [];
          }
        });

      it("should be logged for every log line of a request, also from response event listeners", async () => {
        await setLogLvl(httpClient, { channels: ["requests", "trace"] });
        const inspect = stdout.inspect();

        const response = await httpClient.get({
          path: "/cities/38002",
          headers: { "x-request-id": "REQ-ID-OF-A-GET" },
        });

        inspect.restore();
        await setLogLvl(httpClient, false);
        assert.equal(response.status, 200);
        const logObjects = logObjectsOf(inspect.output).filter(
          (l) => l.channel === "requests" || l.channel === "trace",
        );
        // the 'took ... ms' line is logged in the 'finish' listener of the response
        assert.ok(logObjects.some((l) => l.channel === "requests" && / took /.test(l.message)));
        logObjects.forEach((l) => assert.equal(l.reqId, "REQ-ID-OF-A-GET", JSON.stringify(l)));
      });

      it("should be known in listeners of a streaming upload (triggered by the incoming data)", async () => {
        await setLogLvl(httpClient, { channels: ["mocha"] });
        const formData = new FormData();
        formData.append("image", fs.createReadStream("test/files/test.jpg"));
        formData.append("pdf", fs.createReadStream("test/files/test.pdf"));
        const inspect = stdout.inspect();

        const response = await httpClient.post({
          path: `/persons/ab0fb783-0d36-4511-8ca5-9e29390eea4a/upStream`,
          headers: { ...formData.getHeaders(), "x-request-id": "REQ-ID-OF-AN-UPLOAD" },
          body: formData,
        });

        inspect.restore();
        await setLogLvl(httpClient, false);
        assert.equal(response.status, 200);
        const fileLogs = logObjectsOf(inspect.output).filter((l) =>
          /upStream received file/.test(l.message),
        );
        assert.equal(fileLogs.length, 2);
        fileLogs.forEach((l) => assert.equal(l.reqId, "REQ-ID-OF-AN-UPLOAD", JSON.stringify(l)));
      });
    });

    describe("logging routes", () => {
      it("setlogdebug without secret should be forbidden", async () => {
        const response = await httpClient.post({
          path: "/setlogdebug",
          body: { channels: "all" },
        });
        assert.equal(response.status, 403);
      });

      it("setlogdebug with a wrong secret should be forbidden", async () => {
        const response = await httpClient.post({
          path: "/setlogdebug",
          body: { channels: "all" },
          headers: { "x-sri4node-log-secret": "not-the-secret" },
        });
        assert.equal(response.status, 403);
      });

      it("setlogdebug without a json body should be refused", async () => {
        const response = await httpClient.post({
          path: "/setlogdebug",
          body: "channels=all",
          headers: {
            "content-type": "text/plain",
            "x-sri4node-log-secret": "a-secret-for-the-logging-routes",
          },
        });
        assert.equal(response.status, 415);
      });

      it("log without secret should be forbidden", async () => {
        const response = await httpClient.put({
          path: "/log",
          body: { stack: "client side error" },
        });
        assert.equal(response.status, 403);
      });

      it("enabling statuses during a request should not crash at the end of that request", () => {
        // a request that started before statuses got enabled, has nothing in the log buffer
        const { logdebug } = global.sri4node_configuration;
        global.sri4node_configuration.logdebug = { ...logdebug, statuses: new Set([200]) };
        try {
          assert.doesNotThrow(() =>
            runInRequestContext({ reqId: "no-buffer" }, [], () => handleRequestDebugLog(200)),
          );
        } finally {
          global.sri4node_configuration.logdebug = logdebug;
        }
      });
    });

    it("a document that fails validation should not be logged by default", async () => {
      await setLogLvl(httpClient, false);
      const inspect = stdout.inspect();

      const response = await httpClient.put({
        path: "/cities/100003",
        body: { key: 100003, name: "a-name-that-should-not-be-logged" }, // nisCode is missing
        auth: "sabine",
      });
      console.log("response", response);
      inspect.restore();
      assert.equal(response.status, 409);
      assert.ok(inspect.output.length > 0);
      assert.ok(!inspect.output.some((l) => l.includes("a-name-that-should-not-be-logged")));
    });

    it("single get - no logging", async () => {
      await setLogLvl(httpClient, false);
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities/38002" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      assert.ok(logLines.length === 0);
    });

    it("single get - default logging", async () => {
      await setLogLvl(httpClient, true); // old value true is converted to channels ['general', 'trace', 'requests'] for backwards compability
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities/38002" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;

      const logLinesTrace = logLines.filter((l) => l.includes("[trace]"));
      const logLinesRequests = logLines.filter((l) => l.includes("[requests]"));
      const logLinesDb = logLines.filter((l) => l.includes("[db]"));
      const logLinesServerTiming = logLines.filter((l) => l.includes("[server-timing]"));

      assert.ok(logLinesTrace.length > 0);
      assert.ok(logLinesRequests.length === 2);
      assert.ok(logLinesDb.length === 0);
      assert.ok(logLinesServerTiming.length === 1);
    });

    it('single get - logging "all"', async () => {
      await setLogLvl(httpClient, { channels: "all" });
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities/38002" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrTraceLogs = logObjects.filter((l) => l.channel === "trace").length;
      const nrRequestLogs = logObjects.filter((l) => l.channel === "requests").length;
      const nrDbLogs = logObjects.filter((l) => l.channel === "db").length;

      assert.ok(nrTraceLogs > 0);
      assert.ok(nrRequestLogs === 2);
      assert.ok(nrDbLogs > 0);
    });

    it("single get - logging one specific channel", async () => {
      await setLogLvl(httpClient, { channels: ["db"] });
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities/38002" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrTraceLogs = logObjects.filter((l) => l.channel === "trace").length;
      const nrRequestLogs = logObjects.filter((l) => l.channel === "requests").length;
      const nrDbLogs = logObjects.filter((l) => l.channel === "db").length;

      assert.ok(nrTraceLogs === 0);
      assert.ok(nrRequestLogs === 0);
      assert.ok(nrDbLogs > 0);
    });

    it("single get - invalid logconfig ", async () => {
      await setLogLvl(httpClient, { foo: ["bar"] });
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities/38002" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      console.log("logLines", logLines);
      assert.ok(logLines.length === 0);
    });

    it("single get - logging for specific status (200), status match", async () => {
      await setLogLvl(httpClient, { channels: ["db"], statuses: [200] });
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities/38002" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrTraceLogs = logObjects.filter((l) => l.channel === "trace").length;
      const nrRequestLogs = logObjects.filter((l) => l.channel === "requests").length;
      const nrDbLogs = logObjects.filter((l) => l.channel === "db").length;

      assert.ok(nrTraceLogs === 0);
      assert.ok(nrRequestLogs === 0);
      assert.ok(nrDbLogs > 0);
    });

    it("single get - logging for specific status (302), no status match", async () => {
      await setLogLvl(httpClient, { channels: ["db"], statuses: [302] });
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities/38002" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      assert.ok(logLines.length === 0);
    });

    it("single get - logging for specific status (401), status match", async () => {
      await setLogLvl(httpClient, { channels: ["db", "requests"], statuses: [401] });

      const inspect = stdout.inspect();

      const response = await httpClient.get({
        path: "/persons/de32ce31-af0c-4620-988e-1d0de282ee9d/",
      });
      assert.equal(response.status, 401);
      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrTraceLogs = logObjects.filter((l) => l.channel === "trace").length;
      const nrRequestLogs = logObjects.filter((l) => l.channel === "requests").length;
      const nrDbLogs = logObjects.filter((l) => l.channel === "db").length;

      assert.ok(nrTraceLogs === 0);
      assert.ok(nrRequestLogs === 2);
      assert.ok(nrDbLogs > 0);
    });

    it("list get", async () => {
      await setLogLvl(httpClient, { channels: ["db", "requests"] });
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrTraceLogs = logObjects.filter((l) => l.channel === "trace").length;
      const nrRequestLogs = logObjects.filter((l) => l.channel === "requests").length;
      const nrDbLogs = logObjects.filter((l) => l.channel === "db").length;

      assert.ok(nrTraceLogs === 0);
      assert.ok(nrRequestLogs === 2);
      assert.ok(nrDbLogs > 0);
    });

    it("list get - logging for specific status (401), status match", async () => {
      await setLogLvl(httpClient, { channels: ["db", "requests"], statuses: [401] });
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/persons" });
      assert.equal(response.status, 401);
      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrTraceLogs = logObjects.filter((l) => l.channel === "trace").length;
      const nrRequestLogs = logObjects.filter((l) => l.channel === "requests").length;
      const nrDbLogs = logObjects.filter((l) => l.channel === "db").length;

      assert.ok(nrTraceLogs === 0);
      assert.ok(nrRequestLogs === 2);
      assert.ok(nrDbLogs > 0);
    });

    it("list get - logging for specific status (401), no status match", async () => {
      await setLogLvl(httpClient, { channels: ["db", "requests"], statuses: [401] });
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      assert.ok(logLines.length === 0);
    });

    it("batch", async () => {
      await setLogLvl(httpClient, { channels: ["db", "requests", "batch"] });
      const inspect = stdout.inspect();

      const batch = [
        {
          href: "/cities/38002",
          verb: "GET",
        },
      ];
      const response = await httpClient.put({ path: "/batch", body: batch });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrTraceLogs = logObjects.filter((l) => l.channel === "trace").length;
      const nrRequestLogs = logObjects.filter((l) => l.channel === "requests").length;
      const nrDbLogs = logObjects.filter((l) => l.channel === "db").length;
      const nrBatchLogs = logObjects.filter((l) => l.channel === "batch").length;

      assert.ok(nrTraceLogs === 0);
      assert.ok(nrRequestLogs === 2);
      assert.ok(nrDbLogs > 0);
      assert.ok(nrBatchLogs > 0);
    });

    it("batch - logging for specific status (401), status match", async () => {
      await setLogLvl(httpClient, { channels: ["db", "requests", "batch"], statuses: [401] });
      const inspect = stdout.inspect();

      const batch = [
        {
          href: "/cities/38002",
          verb: "GET",
        },
        {
          href: "/persons/de32ce31-af0c-4620-988e-1d0de282ee9d",
          verb: "GET",
        },
      ];
      const response = await httpClient.put({ path: "/batch", body: batch });
      assert.equal(response.status, 401);

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrTraceLogs = logObjects.filter((l) => l.channel === "trace").length;
      const nrRequestLogs = logObjects.filter((l) => l.channel === "requests").length;
      const nrDbLogs = logObjects.filter((l) => l.channel === "db").length;
      const nrBatchLogs = logObjects.filter((l) => l.channel === "batch").length;

      assert.ok(nrTraceLogs === 0);
      assert.ok(nrRequestLogs === 2);
      assert.ok(nrDbLogs > 0);
      assert.ok(nrBatchLogs > 0);
    });

    it("batch - logging for specific status (401), no status match", async () => {
      await setLogLvl(httpClient, { channels: ["db", "requests", "batch"], statuses: [401] });
      const inspect = stdout.inspect();

      const batch = [
        {
          href: "/cities/38002",
          verb: "GET",
        },
      ];
      const response = await httpClient.put({ path: "/batch", body: batch });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      assert.ok(logLines.length === 0);
    });

    it("batch - streaming", async () => {
      await setLogLvl(httpClient, { channels: ["db", "requests", "batch"] });
      const inspect = stdout.inspect();

      const batch = [
        {
          href: "/cities/38002",
          verb: "GET",
        },
        {
          href: "/persons/de32ce31-af0c-4620-988e-1d0de282ee9d",
          verb: "GET",
        },
      ];
      const response = await httpClient.put({ path: "/batch_streaming", body: batch });
      assert.equal(response.body.status, 401); // response.status is always 200 in streaming mode -> look at response.body.status

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrTraceLogs = logObjects.filter((l) => l.channel === "trace").length;
      const nrRequestLogs = logObjects.filter((l) => l.channel === "requests").length;
      const nrDbLogs = logObjects.filter((l) => l.channel === "db").length;
      const nrBatchLogs = logObjects.filter((l) => l.channel === "batch").length;

      assert.ok(nrTraceLogs === 0);
      assert.ok(nrRequestLogs === 2);
      assert.ok(nrDbLogs > 0);
      assert.ok(nrBatchLogs > 0);
    });

    it("batch - streaming - logging for specific status (401), status match", async () => {
      await setLogLvl(httpClient, { channels: ["db", "requests", "batch"], statuses: [401] });
      const inspect = stdout.inspect();

      const batch = [
        {
          href: "/cities/38002",
          verb: "GET",
        },
        {
          href: "/persons/de32ce31-af0c-4620-988e-1d0de282ee9d",
          verb: "GET",
        },
      ];
      const response = await httpClient.put({ path: "/batch", body: batch });
      assert.equal(response.status, 401);

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrTraceLogs = logObjects.filter((l) => l.channel === "trace").length;
      const nrRequestLogs = logObjects.filter((l) => l.channel === "requests").length;
      const nrDbLogs = logObjects.filter((l) => l.channel === "db").length;
      const nrBatchLogs = logObjects.filter((l) => l.channel === "batch").length;

      assert.ok(nrTraceLogs === 0);
      assert.ok(nrRequestLogs === 2);
      assert.ok(nrDbLogs > 0);
      assert.ok(nrBatchLogs > 0);
    });

    it("batch - streaming - logging for specific status (401), no status match", async () => {
      await setLogLvl(httpClient, { channels: ["db", "requests", "batch"], statuses: [401] });
      const inspect = stdout.inspect();

      const batch = [
        {
          href: "/cities/38002",
          verb: "GET",
        },
      ];
      const response = await httpClient.put({ path: "/batch_streaming", body: batch });
      assert.equal(response.body.status, 200); // response.status is always 200 in streaming mode -> look at response.body.status

      inspect.restore();
      const logLines = inspect.output;
      assert.ok(logLines.length === 0);
    });

    it("single get - server-timing logging", async () => {
      await setLogLvl(httpClient, { channels: ["server-timing"] });
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities/38002" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrServerTimingLogs = logObjects.filter((l) => l.channel === "server-timing").length;
      assert.ok(nrServerTimingLogs === 1);
    });

    it("list get - server-timing logging", async () => {
      await setLogLvl(httpClient, { channels: ["server-timing"] });
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrServerTimingLogs = logObjects.filter((l) => l.channel === "server-timing").length;
      assert.ok(nrServerTimingLogs === 1);
    });

    it("batch - server-timing logging", async () => {
      await setLogLvl(httpClient, { channels: ["server-timing"] });
      const inspect = stdout.inspect();

      const batch = [
        {
          href: "/cities/38002",
          verb: "GET",
        },
      ];
      const response = await httpClient.put({ path: "/batch", body: batch });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrServerTimingLogs = logObjects.filter((l) => l.channel === "server-timing").length;
      assert.ok(nrServerTimingLogs === 1);
    });

    it("batch streaming - server-timing logging", async () => {
      await setLogLvl(httpClient, { channels: ["server-timing"] });
      const inspect = stdout.inspect();

      const batch = [
        {
          href: "/cities/38002",
          verb: "GET",
        },
      ];
      const response = await httpClient.put({ path: "/batch_streaming", body: batch });
      assert.equal(response.body.status, 200); // response.status is always 200 in streaming mode -> look at response.body.status

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrServerTimingLogs = logObjects.filter((l) => l.channel === "server-timing").length;
      assert.ok(nrServerTimingLogs === 1);
    });

    it("single get - all -> server-timing logging", async () => {
      await setLogLvl(httpClient, { channels: "all" });
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities/38002" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      const logObjects = logLines.map((l) => JSON.parse(l));

      const nrServerTimingLogs = logObjects.filter((l) => l.channel === "server-timing").length;
      assert.ok(nrServerTimingLogs === 1);
    });

    it("json = false", async () => {
      await setLogLvl(httpClient, { channels: "all", json: false });
      const inspect = stdout.inspect();

      const response = await httpClient.get({ path: "/cities/38002" });
      assert.equal(response.status, 200);

      inspect.restore();
      const logLines = inspect.output;
      const logLinesTrace = logLines.filter((l) => l.includes("[trace]"));
      const logLinesRequests = logLines.filter((l) => l.includes("[requests]"));
      const logLinesDb = logLines.filter((l) => l.includes("[db]"));
      const logLinesHooks = logLines.filter((l) => l.includes("[hooks]"));

      assert.ok(logLinesTrace.length > 0);
      assert.ok(logLinesRequests.length > 0);
      assert.ok(logLinesDb.length > 0);
      assert.ok(logLinesHooks.length > 0);
    });
  });
};
