// Columns of a user-defined type (enum): information_schema reports their data_type as 'USER-DEFINED'
import { assert } from "chai";
import { randomUUID as uuidv4 } from "crypto";
import { THttpClient } from "../httpClient";

module.exports = function (httpClient: THttpClient) {
  describe("Columns of a user-defined type (enum)", () => {
    describe("Filtering", () => {
      it("should find resources with an exact match", async () => {
        const response = await httpClient.get({
          path: "/alldatatypes?textenum=UPDATE",
          auth: "kevin",
        });
        assert.equal(response.status, 200);
        assert.equal(response.body.results.length, 1);
        assert.equal(response.body.results[0].$$expanded.id, 37);
      });

      it("should find resources with an exact match (case insensitive by default)", async () => {
        const response = await httpClient.get({
          path: "/alldatatypes?textenum=update",
          auth: "kevin",
        });
        assert.equal(response.status, 200);
        assert.equal(response.body.results.length, 1);
        assert.equal(response.body.results[0].$$expanded.id, 37);
      });

      it("should find no resources for a value that is not used", async () => {
        const response = await httpClient.get({
          path: "/alldatatypes?textenum=DELETE",
          auth: "kevin",
        });
        assert.equal(response.status, 200);
        assert.equal(response.body.results.length, 0);
      });

      it("should find resources with an In match", async () => {
        const response = await httpClient.get({
          path: "/alldatatypes?textenumIn=CREATE,UPDATE&orderBy=id",
          auth: "kevin",
        });
        assert.equal(response.status, 200);
        assert.deepEqual(
          response.body.results.map((r) => r.$$expanded.id),
          [36, 37],
        );
      });

      it("should not return the excluded value with a Not match", async () => {
        // rows 36 (CREATE), 37 (UPDATE) and 38 (no value): a Not match also returns NULL values
        const response = await httpClient.get({
          path: "/alldatatypes?textenumNot=CREATE&idGreaterOrEqual=36&idLessOrEqual=38&orderBy=id",
          auth: "kevin",
        });
        assert.equal(response.status, 200);
        assert.deepEqual(
          response.body.results.map((r) => r.$$expanded.id),
          [37, 38],
        );
      });

      it("should find resources with an exact match on an array of enums", async () => {
        const response = await httpClient.get({
          path: "/alldatatypes?textenums=DELETE,CREATE",
          auth: "kevin",
        });
        assert.equal(response.status, 200);
        assert.equal(response.body.results.length, 1);
        assert.equal(response.body.results[0].$$expanded.id, 36);
      });

      it("should find resources with an Overlaps match on an array of enums", async () => {
        const response = await httpClient.get({
          path: "/alldatatypes?textenumsOverlaps=UPDATE,DELETE&orderBy=id",
          auth: "kevin",
        });
        assert.equal(response.status, 200);
        assert.deepEqual(
          response.body.results.map((r) => r.$$expanded.id),
          [36, 37],
        );
      });
    });

    describe("Updating", () => {
      // serial columns are NOT NULL, so they have to be sent with every PUT
      const makeBody = (key: string, fields: Record<string, unknown>) => ({
        key,
        id: 1000,
        numberserial: 1000,
        numbersmallserial: 1000,
        numberbigserial: "1000",
        ...fields,
      });

      const createResource = async (key: string, textenum: string) => {
        const response = await httpClient.put({
          path: `/alldatatypes/${key}`,
          body: makeBody(key, { textenum, textenums: [textenum] }),
          auth: "kevin",
        });
        assert.equal(response.status, 201);
      };

      it("should update a resource with an enum column", async () => {
        const key = uuidv4();
        await createResource(key, "CREATE");
        try {
          const responsePut = await httpClient.put({
            path: `/alldatatypes/${key}`,
            body: makeBody(key, { textenum: "UPDATE", textenums: ["CREATE", "UPDATE"] }),
            auth: "kevin",
          });
          assert.equal(responsePut.status, 200);

          const responseGet = await httpClient.get({ path: `/alldatatypes/${key}`, auth: "kevin" });
          assert.equal(responseGet.status, 200);
          assert.equal(responseGet.body.textenum, "UPDATE");
          assert.deepEqual(responseGet.body.textenums, ["CREATE", "UPDATE"]);
        } finally {
          await httpClient.delete({ path: `/alldatatypes/${key}`, auth: "kevin" });
        }
      });

      it("should update multiple resources with an enum column in one batch", async () => {
        const keys = [uuidv4(), uuidv4()];
        await createResource(keys[0], "CREATE");
        await createResource(keys[1], "CREATE");
        try {
          const response = await httpClient.put({
            path: "/alldatatypes/batch",
            body: keys.map((key) => ({
              href: `/alldatatypes/${key}`,
              verb: "PUT",
              body: makeBody(key, { textenum: "DELETE" }),
            })),
            auth: "kevin",
          });
          assert.equal(response.status, 200);

          const responseGet = await httpClient.get({
            path: `/alldatatypes?keyIn=${keys.join(",")}`,
            auth: "kevin",
          });
          assert.equal(responseGet.status, 200);
          assert.equal(responseGet.body.results.length, 2);
          responseGet.body.results.forEach((r) => assert.equal(r.$$expanded.textenum, "DELETE"));
        } finally {
          await Promise.all(
            keys.map((key) => httpClient.delete({ path: `/alldatatypes/${key}`, auth: "kevin" })),
          );
        }
      });
    });
  });
};
