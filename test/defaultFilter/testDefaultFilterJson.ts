// Utility methods for calling the SRI interface
import { assert } from "chai";
import { THttpClient } from "../httpClient";

module.exports = function (httpClient: THttpClient) {
  describe("Generic Filters", () => {
    describe("Json fields", () => {
      it("should find resources by a property inside a json column", async () => {
        const response = await httpClient.get({
          path: "/jsonb?foo.href=/foo/362c4fd7-42e1-4668-8cfc-a479cc8e374a",
        });
        assert.equal(response.status, 200);
        assert.equal(response.body.results.length, 1);
        assert.equal(response.body.results[0].href, "/jsonb/10f00e9a-f953-488b-84fe-24b31ee9d504");
      });

      it("should treat a quote in the json path as part of the property name", async () => {
        // without escaping, this would end up as: (("foo")::json->>'x' OR 'a'='a') = ...
        const jsonPath = encodeURIComponent("foo.x' OR 'a'='a");
        const response = await httpClient.get({
          path: `/jsonb?${jsonPath}=whatever`,
        });
        assert.equal(response.status, 200);
        assert.equal(response.body.results.length, 0);
      });

      it("should treat a backslash in the json path as part of the property name", async () => {
        const jsonPath = encodeURIComponent("foo.x\\' OR 'a'='a");
        const response = await httpClient.get({
          path: `/jsonb?${jsonPath}=whatever`,
        });
        assert.equal(response.status, 200);
        assert.equal(response.body.results.length, 0);
      });
    });
  });
};
