/*
Reference SRI interface used in the test suite for sri4node.
You can require it, and start serving the reference API :

var context = require('./context');
context.serve();
*/

// External includes
import express from "express";
import { Hono } from "hono";
import { serve as serveWithNode } from "@hono/node-server";
import { getParentSriRequestFromRequestMap } from "../js/common";

import {
  TSriConfig,
  SriError,
  TSriRequest,
  TLogDebug,
  TSriServerInstance,
} from "../js/typeDefinitions.js";
import utils from "./utils";
import { Server } from "http";

/**
 * The test server: express (SRI4NODE_TEST_HTTP=express) or Hono (the default),
 * served by Bun.serve on Bun and by @hono/node-server on Node.js
 */
type TTestServer = Pick<Server, "close" | "closeAllConnections">;

const testHttpFramework = process.env.SRI4NODE_TEST_HTTP === "express" ? "express" : "hono";

declare const Bun: any;
import { IDatabase, IMain } from "pg-promise";
import { IClient } from "pg-promise/typescript/pg-subset";

let configCache: TSriConfig;

import * as sri4nodeTS from "../index";
import { customEnumArrayParser, errorsSeenByHook } from "./context/sharedTestState";

function config(
  sri4node: typeof sri4nodeTS,
  logdebug: TLogDebug,
  dummyLogger: Console,
  resourceFiles: Array<string>,
) {
  const config: TSriConfig = {
    // For debugging SQL can be logged.
    logdebug,
    databaseConnectionParameters: {
      // use network_mode=local when tests run in docker container
      // => connectionString stays the same (see docker-compose.yml)
      connectionString: "postgres://sri4node:sri4node@localhost:15432/postgres",
      ssl: false,
      schema: "sri4node",
      connectionInitSql: 'INSERT INTO "db_connections" DEFAULT VALUES RETURNING *;',
    },

    resources: resourceFiles.map((file) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const imported = require(file);
      // the resource files have a default export (a factory that takes sri4node)
      const factory = typeof imported === "function" ? imported : imported.default;
      return factory(sri4node);
    }),

    startUp: [
      async (db: IDatabase<unknown, IClient>, pgp: IMain) => {
        // crash if either db or pgp is undefined
        if (!db?.connect) {
          throw new Error("startUp hook error: db parameter is not what we expected");
        }
        if (!pgp?.pg) {
          throw new Error("startUp hook error: pgp parameter is not what we expected");
        }

        // add a useless trigger to the countries table
        // in order to test whether the startup hook gets executed
        // and can be used to make changes to the database
        return await db.query(`
          DO $___$
          BEGIN
            -- create trigger 'vsko_do_nothing_trigger_countries' if not yet present
            IF NOT EXISTS (
                SELECT 1 FROM information_schema.triggers
                WHERE trigger_name = 'vsko_do_nothing_trigger_countries'
                  AND trigger_schema = 'sri4node'
                  AND event_object_table = 'countries'
              ) THEN
                CREATE TRIGGER vsko_do_nothing_trigger_countries BEFORE UPDATE ON "countries"
                FOR EACH ROW EXECUTE PROCEDURE vsko_do_nothing_function();
            END IF;
          END
          $___$
          LANGUAGE 'plpgsql';
              `);
      },
      async (db: IDatabase<unknown, IClient>, pgp: IMain) => {
        // register a custom parser for an array of a user-defined type: sri4node should keep it
        const { oid } = await db.one(
          "SELECT 'sri4node._operationenum'::regtype::oid::integer AS oid",
        );
        pgp.pg.types.setTypeParser(oid, customEnumArrayParser);
      },
    ],
    beforePhase: [
      async (sriRequestMap, _jobMap, pendingJobs) => {
        (Array.from(sriRequestMap) as Array<[string, TSriRequest]>).forEach(
          ([psId, sriRequest]) => {
            if (pendingJobs.has(psId)) {
              // generateErrorInPhases: generate the error in the beforePhase n phases from now
              if (sriRequest.userData.generateErrorInPhases !== undefined) {
                sriRequest.userData.generateErrorInPhases -= 1;
                if (sriRequest.userData.generateErrorInPhases === 0) {
                  delete sriRequest.userData.generateErrorInPhases;
                  sriRequest.generateError = true;
                }
              }
              // generateUnlinkedError: an error that can not be linked to a single request
              if (sriRequest.userData.generateUnlinkedError === true) {
                delete sriRequest.userData.generateUnlinkedError;
                throw new SriError({ status: 400, errors: [{ code: "bar" }] });
              }
              if (sriRequest.generateError === true) {
                sriRequest.generateError = false;
                throw new SriError({
                  status: 400,
                  errors: [{ code: "foo" }],
                  sriRequestID: sriRequest.id,
                });
              }
            }
          },
        );
      },

      // count the number of calls to beforePhase
      async (sriRequestMap: Map<string, TSriRequest>, _jobMap, _pendingJobs) => {
        // find parent sriRequest
        const sriRequest = getParentSriRequestFromRequestMap(sriRequestMap, true);
        if (sriRequest.userData.beforePhaseCntr === undefined) {
          if (sriRequest.userData) {
            sriRequest.userData.beforePhaseCntr = 0;
          } else {
            sriRequest.userData = {
              beforePhaseCntr: 0,
            };
          }
        }
        sriRequest.userData.beforePhaseCntr += 1;
      },
    ],

    transformRequest: [
      utils.lookForBasicAuthUser,
      async (req, sriRequest, _tx, internalUtils) => {
        // test hook: check the arguments (cfr. testHooks.ts)
        if (req.headers["x-check-transform-request-args"] !== undefined) {
          const problems = [
            typeof req.isComplete !== "function" && "no TSriHttpRequest",
            req.native === undefined && "no native request",
            req.path !== sriRequest.path && "path differs from sriRequest.path",
            typeof internalUtils?.internalSriRequest !== "function" && "no internalUtils",
          ].filter(Boolean);
          if (problems.length > 0) {
            throw new sriRequest.SriError({
              status: 500,
              errors: [{ code: "wrong.transform.request.args", msg: problems.join(", ") }],
            });
          }
        }
        // test hook: consume the streaming body, so a client abort surfaces in
        // transformRequest (as a plain Error) before the streaming route is reached
        if (req.path === "/persons/consume_body_aborted_transform" && sriRequest.inStream) {
          for await (const _chunk of sriRequest.inStream) {
            // discard
          }
        }
      },
    ],
    transformInternalRequest: [utils.copyUserInfo],

    afterRequest: [
      (sriRequest) => {
        dummyLogger.log(`afterRequest hook of ${sriRequest.id}`);
        dummyLogger.log(`final beforePhaseCntr: ${sriRequest.userData.beforePhaseCntr}`);
      },
    ],

    errorHandler: [
      (sriRequest, err) => {
        // sriRequest is undefined when the error happened before it was created
        const testId = sriRequest?.query?.testId;
        if (typeof testId === "string") {
          errorsSeenByHook.set(testId, {
            status: err?.status,
            code: err?.body?.errors?.[0]?.code,
            message: err?.message,
          });
        }
      },
    ],

    // temporarily global batch for samenscholing
    enableGlobalBatch: true,

    // send keep alive characters every 3 seconds, so we can more quickly test
    // if this mechanism works
    streamingKeepAliveTimeoutMillis: 3_000,

    logRoutesSecret: "a-secret-for-the-logging-routes",
  };

  configCache = config;
  return config;
}

async function serve(
  sri4node,
  port,
  logdebug: TLogDebug,
  dummyLogger,
  resourceFiles,
): Promise<{ server: TTestServer; sriServerInstance: TSriServerInstance }> {
  const theConfig = config(sri4node, logdebug, dummyLogger, resourceFiles);

  if (testHttpFramework === "express") {
    const app = express();
    const sriServerInstance = await sri4node.configure(sri4node.expressAdapter(app), theConfig);
    const server = await app.listen(port);
    console.log(`Node app (express) is running at localhost:${port}`);
    return { server, sriServerInstance };
  }

  const app = new Hono({ strict: false });
  const sriServerInstance = await sri4node.configure(sri4node.honoAdapter(app), theConfig);
  if (typeof Bun !== "undefined") {
    // idleTimeout 0: no timeout, the streaming tests have long gaps
    const bunServer = Bun.serve({ port, fetch: app.fetch, idleTimeout: 0 });
    console.log(`Node app (hono on Bun.serve) is running at localhost:${port}`);
    const server = {
      close: (callback?: (err?: Error) => void) => {
        bunServer.stop(true).then(() => callback?.(), callback);
      },
      closeAllConnections: () => {},
    } as unknown as TTestServer;
    return { server, sriServerInstance };
  }
  const server = await new Promise<Server>((resolve) => {
    const s = serveWithNode({ fetch: app.fetch, port }, () => resolve(s as Server));
  });
  console.log(`Node app (hono on @hono/node-server) is running at localhost:${port}`);
  return { server, sriServerInstance };
}

function getConfiguration() {
  if (!configCache) {
    throw new Error("please first configure the context");
  }

  return configCache;
}

export { config, serve, getConfiguration };
export type { TTestServer };
