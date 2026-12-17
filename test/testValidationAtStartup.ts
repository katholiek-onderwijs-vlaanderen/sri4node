import { assert } from "chai";
import * as context from "./context";
import sinon from "ts-sinon";
import express from "express";

const sinonSandbox = sinon.createSandbox();

export default (sri4nodeHolder: { sri4node: any }, port, logdebug, dummyLogger) => {
  describe("Sri4node configure() arguments", function () {
    it("should refuse a bare express app instead of an HTTP adapter", async function () {
      let err: Error | undefined;
      try {
        await sri4nodeHolder.sri4node.configure(express(), { resources: [] });
      } catch (e) {
        err = e as Error;
      }
      assert.isDefined(err, "expected configure() to fail");
      assert.include(err?.message, "expressAdapter(app)");
    });
  });

  describe("Sri4node SCHEMA VALIDATION", function () {
    this.timeout(0);
    let server: any = null;
    let sriServerInstance: any = null;

    after(async () => {
      sinonSandbox.restore();
      console.log("Stopping express server (was not stopped as we stubbed process.exit !).");
      server && (await server.close());
      sriServerInstance && (await sriServerInstance.close());
      console.log("Done.");
    });

    it("sri4node should exit with an invalid schema", async function () {
      const consoleSpy = sinonSandbox.spy(console, "error");
      const exitStub = sinonSandbox.stub(process, "exit");
      ({ server, sriServerInstance } = await context.serve(
        sri4nodeHolder.sri4node,
        port,
        logdebug,
        dummyLogger,
        ["./context/invalidSchema"],
      ));
      assert.isTrue(exitStub.called, "expected process.exit to be called");
      const messages = consoleSpy.getCalls().map((c) => c.args.join(" "));
      assert.isTrue(
        messages.some((m) => m.includes("Compiling JSON schema of /invalidschema failed")),
        `expected logging of schema compilation error, got: ${JSON.stringify(messages)}`,
      );
    });
  });

  describe("Sri4node CONFIG VALIDATION (1)", function () {
    this.timeout(0);
    let server: any = null;
    let sriServerInstance: any = null;

    after(async () => {
      sinonSandbox.restore();
      console.log("Stopping express server (was not stopped as we stubbed process.exit !).");
      server && (await server.close());
      sriServerInstance && (await sriServerInstance.close());
      console.log("Done.");
    });

    it("sri4node should exit with invalid config (property case mismatch)", async function () {
      const consoleSpy = sinonSandbox.spy(console, "error");
      const exitStub = sinonSandbox.stub(process, "exit");
      ({ server, sriServerInstance } = await context.serve(
        sri4nodeHolder.sri4node,
        port,
        logdebug,
        dummyLogger,
        ["./context/invalidConfig1"],
      ));
      assert.isTrue(exitStub.called, "expected process.exit to be called");
      assert.isTrue(
        consoleSpy.calledWith(
          `[CONFIGURATION PROBLEM] No database column found for property 'bAr' as specified in sriConfig of resource '/invalidconfig1'. It is probably a case mismatch because we did find a column named 'bar'instead.`,
        ),
        "expected logging of mismatch between sri4node config and the database",
      );
    });
  });

  describe("Sri4node CONFIG VALIDATION (2)", function () {
    this.timeout(0);
    let server: any = null;
    let sriServerInstance: any = null;

    after(async () => {
      sinonSandbox.restore();
      console.log("Stopping express server (was not stopped as we stubbed process.exit !).");
      server && (await server.close());
      sriServerInstance && (await sriServerInstance.close());
      console.log("Done.");
    });

    it("sri4node should exit with invalid config (missing property)", async function () {
      const consoleSpy = sinonSandbox.spy(console, "error");
      const exitStub = sinonSandbox.stub(process, "exit");
      ({ server, sriServerInstance } = await context.serve(
        sri4nodeHolder.sri4node,
        port,
        logdebug,
        dummyLogger,
        ["./context/invalidConfig2"],
      ));
      assert.isTrue(exitStub.called, "expected process.exit to be called");
      assert.isTrue(
        consoleSpy.calledWith(
          `[CONFIGURATION PROBLEM] No database column found for property 'foo' as specified in sriConfig of resource '/invalidconfig2'. All available column names are $$meta.created, $$meta.deleted, $$meta.modified, $$meta.version, bar, key`,
        ),
        "expected logging of mismatch between sri4node config and the database",
      );
    });
  });
};
