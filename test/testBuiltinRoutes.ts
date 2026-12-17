import assert from "assert";
import { THttpClient } from "./httpClient";

const logSecretHeader = { "x-sri4node-log-secret": "a-secret-for-the-logging-routes" };

export default function (httpClient: THttpClient) {
  describe("Built-in routes", () => {
    it("GET /health/live should answer ALIVE", async () => {
      const response = await httpClient.get({ path: "/health/live" });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { status: "ALIVE" });
    });

    it("GET /health/ready should answer READY", async () => {
      const response = await httpClient.get({ path: "/health/ready" });
      assert.equal(response.status, 200);
      assert.equal(response.body.status, "READY");
      assert.ok(!Number.isNaN(Date.parse(response.body.timestamp)));
    });

    it("GET / should redirect to /resources", async () => {
      const response = await httpClient.get({ path: "/" });
      assert.equal(response.status, 302);
      assert.equal(response.headers.location, "/resources");
    });

    it("GET /resources should list the resources", async () => {
      const response = await httpClient.get({ path: "/resources" });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.persons?.href, "/persons");
      assert.deepEqual(response.body.persons?.schema, "/persons/schema");
    });

    it("GET /{type}/schema should return the schema of that type", async () => {
      const response = await httpClient.get({ path: "/persons/schema" });
      assert.equal(response.status, 200);
      assert.ok(response.body.properties.$$meta);
      assert.equal(
        response.body.properties.$$meta.properties.permalink.pattern.startsWith("^/persons/"),
        true,
      );
    });

    it("the logging routes should refuse a request without the secret", async () => {
      const r1 = await httpClient.post({ path: "/setlogdebug", body: { channels: [] } });
      assert.equal(r1.status, 403);
      const r2 = await httpClient.put({ path: "/log", body: { stack: "x" } });
      assert.equal(r2.status, 403);
      const r3 = await httpClient.post({
        path: "/setlogdebug",
        body: { channels: [] },
        headers: { "x-sri4node-log-secret": "wrong" },
      });
      assert.equal(r3.status, 403);
    });

    it("POST /setlogdebug should refuse a body that is not JSON", async () => {
      const response = await httpClient.post({
        path: "/setlogdebug",
        body: "channels=all",
        headers: { ...logSecretHeader, "content-type": "text/plain" },
      });
      assert.equal(response.status, 415);
    });

    it("PUT /log should accept a client side error with the secret", async () => {
      const response = await httpClient.put({
        path: "/log",
        body: { stack: "Error: a client side error\n    at somewhere" },
        headers: logSecretHeader,
      });
      assert.equal(response.status, 200);
    });
  });
}
