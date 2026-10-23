import { assert } from "chai";
import { maskDatabaseConnectionParameters } from "../../js/common";

describe("maskDatabaseConnectionParameters(...)", () => {
  it("should mask the password property", () => {
    const cn = { host: "localhost", user: "sri4node", password: "secret", max: 16 };
    const masked = maskDatabaseConnectionParameters(cn);
    assert.deepEqual(masked, { host: "localhost", user: "sri4node", password: "***", max: 16 });
    assert.equal(cn.password, "secret", "the original object should not be modified");
  });

  it("should mask the password inside a connection string url", () => {
    const masked = maskDatabaseConnectionParameters({
      connectionString: "postgres://sri4node:s3cr:et@localhost:5432/postgres?ssl=true",
    });
    assert.equal(
      masked.connectionString,
      "postgres://sri4node:***@localhost:5432/postgres?ssl=true",
    );
  });

  it("should mask a password parameter inside a connection string", () => {
    const masked = maskDatabaseConnectionParameters({
      connectionString: "postgres://localhost/postgres?user=sri4node&password=secret&ssl=true",
    });
    assert.equal(
      masked.connectionString,
      "postgres://localhost/postgres?user=sri4node&password=***&ssl=true",
    );
  });

  it("should mask the complete password when it contains an @", () => {
    const masked = maskDatabaseConnectionParameters({
      connectionString: "postgres://sri4node:prefix@secret@localhost/postgres",
    });
    assert.equal(masked.connectionString, "postgres://sri4node:***@localhost/postgres");
  });

  it("should mask an url-encoded password parameter inside a connection string", () => {
    const masked = maskDatabaseConnectionParameters({
      connectionString: "postgres://localhost/postgres?pass%77ord=secret",
    });
    assert.notInclude(masked.connectionString, "secret");
  });

  it("should completely mask a connection string that can not be parsed", () => {
    const masked = maskDatabaseConnectionParameters({
      connectionString: "host=localhost password=secret",
    });
    assert.equal(masked.connectionString, "***");
  });

  it("should leave a connection string without password untouched", () => {
    const masked = maskDatabaseConnectionParameters({
      connectionString: "postgres://sri4node@localhost:5432/postgres",
    });
    assert.equal(masked.connectionString, "postgres://sri4node@localhost:5432/postgres");
  });
});
