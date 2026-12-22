/* eslint-disable import/first */
/*
  The core server for the REST api.
  It is configurable, and provides a simple framework for creating REST interfaces.
*/

import { pMap, pEvent } from "./js/promiseUtils";
import { deepClone, groupBy, uniq } from "./js/objectUtils";
import * as util from "util";

import Ajv from "ajv";
import addFormats from "ajv-formats";
import {
  createDatabase,
  pgTypes,
  QueryResultError,
  textTypes,
  withoutQueryLog,
  type TSriDb,
} from "./js/db";
import type { TColumn } from "./js/sqlHelpers";

// External dependencies.
import { compileRoute } from "./js/routeMatcher";
import busboy from "busboy";
import EventEmitter from "events";
import { createHash, randomBytes, timingSafeEqual } from "crypto";

import * as stream_promises from "stream/promises";

import {
  debug,
  error,
  pgConnect,
  pgExec,
  typeToConfig,
  installVersionIncTriggerOnTable,
  settleResultsToSriResults,
  tableFromMapping,
  transformRowToObject,
  transformObjectToRow,
  startTransaction,
  startTask,
  typeToMapping,
  setServerTimingHdr,
  sqlColumnNames,
  handleRequestDebugLog,
  createDebugLogConfigObject,
  generateSriRequest,
  urlToTypeAndKey,
  parseResource,
  hrtimeToMilliseconds,
  isLogChannelEnabled,
  debugAnyChannelAllowed,
  checkSriConfigWithDb,
  createReadableStream,
  findPropertyInJsonSchema,
  errorToLogObject,
  clientAbortedSriError,
  normalizeClientAbortError,
} from "./js/common";
import * as batch from "./js/batch";
import { prepareSQL } from "./js/queryObject";
import {
  TResourceDefinition,
  TSriConfig,
  TSriRequest,
  TLogDebug,
  TInternalSriRequest,
  TSriRequestHandler,
  SriError,
  TBatchHandlerRecord,
  THttpMethod,
  TSriServerInstance,
  isLikeCustomRouteDefinition,
  isStreamingCustomRouteDefinition,
  TSriResult,
  TSriRequestHandlerForBatch,
  TSriInternalUtils,
  TSriRequestHandlerForPhaseSyncer,
  TPluginConfig,
  TResolvedSriConfig,
} from "./js/typeDefinitions";
import * as queryUtils from "./js/queryUtils";
import * as schemaUtils from "./js/schemaUtils";
import { generateOpenApiDocument } from "./js/openapi";
import { convertStandardSchemaOfResource, defineResource } from "./js/standardSchema";
import * as mapUtils from "./js/mapUtils";
import { informationSchema } from "./js/informationSchema";

import { phaseSyncedSettle } from "./js/phaseSyncedSettle";
import { applyHooks } from "./js/hooks";

import * as listResource from "./js/listResource";
import * as regularResource from "./js/regularResource";
import * as utilLib from "./js/utilLib";
import { overloadProtectionFactory } from "./js/overloadProtection";
import { getReqId, runInRequestContext } from "./js/requestContext";
import { honoAdapter } from "./js/honoAdapter";
import {
  TSriHttpAdapter,
  httpResponseOf,
  isJsonRequest,
  redirect,
  TSriHttpHandler,
  TSriHttpMiddleware,
  TSriHttpRequest,
  TSriHttpResponse,
} from "./js/httpAdapter";
import * as relationFilters from "./js/relationsFilter";

import { JsonStreamStringify } from "json-stream-stringify";

// Initialize console proxy to add timestamps to all console output
import { initializeConsoleProxy } from "./js/consoleProxy";
initializeConsoleProxy();

const ajv = new Ajv({
  // strict: an invalid or sloppy resource schema (for example an object with 'properties' &
  // 'required', but without type: 'object') makes configure() fail at startup,
  // instead of being accepted and validating less than intended
  strict: true,
  logger: {
    log: (output: string) => {
      debug("general", output);
    },
    warn: (output: string) => {
      debug("general", output);
    },
    error: error,
  },
});
addFormats(ajv);

/**
 * 'coerceTypes' will not care about the type if it can be cast to the type in the schema
 * (for example a number can be cast to a string)
 * This is currently used to check the query parameter values in a url, because we don't
 * have the proper url parser (that creates a parse tree) yet, which would allow us to
 * actually parse a url into the right types.
 * So as long as that is not finished, we need to be less strict about the query params.
 */
const ajvWithCoerceTypes = new Ajv({
  strict: true,
  coerceTypes: true,
});
addFormats(ajvWithCoerceTypes);

/**
 * Force https in production
 */
const forceSecureSockets: TSriHttpMiddleware = (req, resp, next) => {
  const isHttps = req.headers["x-forwarded-proto"] === "https";
  const host = req.headers.host ?? "";
  if (!isHttps && host.indexOf("localhost") < 0 && host.indexOf("127.0.0.1") < 0) {
    redirect(resp, `https://${host}${req.originalUrl}`);
  } else {
    next();
  }
};

function getMetaSchemaObject(path, mapping) {
  const type = mapping.metaType;
  let pattern = mapping.schema.properties?.key?.pattern;
  if (mapping.schema.properties.key.type === "number") {
    if (
      mapping.schema.properties.key.minimum !== undefined &&
      mapping.schema.properties.key.maximum !== undefined
    ) {
      // Generate regex that matches numbers in the range
      const min = mapping.schema.properties.key.minimum;
      const max = mapping.schema.properties.key.maximum;

      // Simple approach: match any sequence of digits and rely on schema validation for actual range
      const minDigits = min.toString().length;
      const maxDigits = max.toString().length;

      if (minDigits === maxDigits) {
        // All numbers have same number of digits
        pattern = `\\d{${minDigits}}`;
      } else {
        // Numbers can have varying digit lengths
        pattern = `\\d{${minDigits},${maxDigits}}`;
      }
    } else {
      pattern = "\\d+";
    }
  }
  if (pattern) {
    // Strip leading '^' if present
    if (pattern.startsWith("^")) {
      pattern = pattern.substring(1);
    }
    // Strip trailing '$' if present
    if (pattern.endsWith("$")) {
      pattern = pattern.substring(0, pattern.length - 1);
    }
  } else {
    throw new Error(
      `No pattern for key property of resource ${mapping.type}. Please define a pattern in the JSON schema of the resource or define key as numeric.`,
    );
  }
  return {
    type: "object",
    readOnly: true,
    properties: {
      created: schemaUtils.timestamp("The date and time when the resource was created."),
      modified: schemaUtils.timestamp("The date and time when the resource was last modified."),
      permalink: schemaUtils.string(
        "The permalink to this resource.",
        undefined,
        undefined,
        `^${path}/${pattern}$`,
      ),
      version: schemaUtils.integer("The version number of this resource."),
      type: schemaUtils.enumeration("The meta type of this resource.", [type]),
    },
  };
}

/**
 * The JSON schema of a resource as GET /{type}/schema returns it:
 * the schema of the resource with the $$meta properties nested in $$meta.
 */
const getSchemaWithMeta = (type: string): Record<string, unknown> => {
  const routePath = `${type}/schema`;
  const mapping = typeToMapping(type);

  // the schema is changed below in ways its JSONSchema4 type does not describe
  const schema: any = deepClone(mapping.schema);
  if (schema.properties) {
    schema.properties.$$meta = getMetaSchemaObject(routePath, mapping);

    // Move any flat "$$meta.xxxx" properties into the nested $$meta.properties object
    Object.keys(schema.properties)
      .filter((propName) => propName.startsWith("$$meta."))
      .forEach((propName) => {
        const subKey = propName.substring("$$meta.".length); // strip "$$meta." prefix
        // move the property into $$meta.properties[subKey]
        if (!Object.prototype.hasOwnProperty.call(schema.properties.$$meta.properties, subKey)) {
          schema.properties.$$meta.properties[subKey] = schema.properties[propName];
          // remove the flat property from the root
          delete schema.properties[propName];
        }
      });

    // Move any flat "$$meta.xxxx" entries from the root "required" array into
    // $$meta.required, and require the parent $$meta object if at least one
    // nested field is required.
    if (Array.isArray(schema.required)) {
      const metaRequiredSubKeys = schema.required
        .filter((propName) => propName.startsWith("$$meta."))
        .map((propName) => propName.substring("$$meta.".length));

      if (metaRequiredSubKeys.length > 0) {
        // remove the flat "$$meta.*" entries from the root required array
        schema.required = schema.required.filter((propName) => !propName.startsWith("$$meta."));

        // add the nested required entries to $$meta.required (avoid duplicates)
        const existingMetaRequired = Array.isArray(schema.properties.$$meta.required)
          ? schema.properties.$$meta.required
          : [];
        schema.properties.$$meta.required = [
          ...new Set([...existingMetaRequired, ...metaRequiredSubKeys]),
        ];

        // require the parent $$meta object itself
        if (!schema.required.includes("$$meta")) {
          schema.required.push("$$meta");
        }
      }
    }
  }

  return schema;
};

/**
 * Handle GET /{type}/schema
 */
const getSchema =
  (type: string): TSriHttpHandler =>
  async (_req, resp) => {
    resp.setHeader("Content-Type", "application/json");
    resp.send(getSchemaWithMeta(type));
  };

const getResourcesOverview: TSriHttpHandler = async (_req, resp) => {
  resp.setHeader("Content-Type", "application/json");
  const resourcesToSend = {};
  global.sri4node_configuration.resources.forEach((resource) => {
    const resourceName = resource.type.substring(1); // strip leading slash
    resourcesToSend[resourceName] = {
      schema: `${resource.type}/schema`,
      href: resource.type,
    };

    if (resource.schema) {
      resourcesToSend[resourceName].description = resource.schema.title;
    }
  });
  resp.send(resourcesToSend);
};

function checkRequiredFields(mapping, information) {
  const table = tableFromMapping(mapping);
  const idx = mapping.type;
  if (!information[idx]) {
    throw new Error(`Table '${table}' seems to be missing in the database.`);
  }
  const mandatoryFields = ["key", "$$meta.created", "$$meta.modified", "$$meta.deleted"];
  mandatoryFields.forEach((field: string) => {
    if (!(field in information[idx])) {
      throw new Error(`Mapping '${mapping.type}' lacks mandatory field '${field}'`);
    }
  });
}

const middlewareErrorWrapper =
  (fun: TSriHttpHandler): TSriHttpHandler =>
  async (req, resp) => {
    try {
      await fun(req, resp);
    } catch (err) {
      error({
        msg: `Unexpected error in middlewareErrorWrapper.`,
        error: errorToLogObject(err),
      });
      resp.setStatus(500);
      resp.send(`Internal Server Error.`);
    }
  };

process.on("unhandledRejection", (err) => {
  error({ msg: "Unhandled promise rejection.", error: errorToLogObject(err) });
  throw err;
});

const handleRequest = async (
  sriRequest: TSriRequest,
  func: TSriRequestHandler,
  mapping: TResourceDefinition | null,
): Promise<TSriResult> => {
  const { dbT } = sriRequest;
  let result;
  if (sriRequest.isBatchRequest) {
    result = await (func as TSriRequestHandlerForBatch)(
      sriRequest,
      global.sriInternalUtils as TSriInternalUtils,
    );
  } else {
    const job = [
      func as TSriRequestHandlerForPhaseSyncer,
      [dbT, sriRequest, mapping, global.sriInternalUtils as TSriInternalUtils],
    ] as const;

    [result] = settleResultsToSriResults(
      await phaseSyncedSettle([job], {
        beforePhaseHooks: global.sri4node_configuration.beforePhase,
      }),
    );
    if (result instanceof SriError || result?.__proto__?.constructor?.name === "SriError") {
      throw result;
    }

    if (sriRequest.streamStarted === undefined || !sriRequest.streamStarted()) {
      await applyHooks(
        "transform response",
        mapping?.transformResponse,
        (f) => f(dbT, sriRequest, result),
        sriRequest,
      );
    }
  }
  return result;
};

const handleServerTiming = async (
  req: TSriHttpRequest,
  resp: TSriHttpResponse,
  sriRequest: TSriRequest,
) => {
  const logEnabled = isLogChannelEnabled("server-timing");
  const hdrEnable = sriRequest.headers?.["request-server-timing"] !== undefined;
  let serverTiming = "";
  if ((logEnabled || hdrEnable) && sriRequest.serverTiming !== undefined) {
    const { bodyParsingMs } = req;
    if (typeof bodyParsingMs === "number") {
      setServerTimingHdr(sriRequest, "body-parsing", bodyParsingMs);
    }
    const notNullEntries = Object.entries(sriRequest.serverTiming).filter(
      ([_property, value]) => (value as number) > 0,
    );

    if (notNullEntries.length > 0) {
      serverTiming = notNullEntries
        .map(
          ([property, value]) =>
            `${property};dur=${(Math.round((value as number) * 100) / 100).toFixed(2)}`,
        )
        .join(", ");
      if (logEnabled) {
        debug("server-timing", serverTiming);
      }
      if (hdrEnable) {
        if (resp.headersSent) {
          // streaming mode
          resp.addTrailers({ "Server-Timing": serverTiming });
        } else {
          resp.setHeader("Server-Timing", serverTiming);
        }
      }
    }
  }
};

/**
 * Handles one HTTP request for an sri4node route. Only uses the framework-neutral
 * request/response model (cfr. httpAdapter.ts), a framework adapter connects it to a router.
 */
const handleSriRequest =
  (
    func: TSriRequestHandler,
    sriConfig: TResolvedSriConfig,
    mapping: TResourceDefinition | null,
    isStreamingRequest: boolean,
    isBatchRequest: boolean,
    readOnly0: boolean,
  ): TSriHttpHandler =>
  async (req, resp) => {
    let t: any = null;
    let endTask;
    let resolveTx;
    let rejectTx;
    let readOnly;

    // Track client disconnects from the very start. Note: req 'close' fires as soon as the
    // request body is consumed (Node >= 16), so use resp 'close' + writableFinished instead.
    let reqCancelled = false;
    let sriRequest;
    const onClose = () => {
      if (!resp.finished) {
        reqCancelled = true;
        if (sriRequest) {
          sriRequest.reqCancelled = true;
        }
      }
    };
    resp.onClose(onClose);

    const reqMsgStart = `${req.method} ${req.originalUrl}`;
    debug("requests", `${reqMsgStart} starting.`);

    const hrstart = process.hrtime();
    resp.onFinish(() => {
      const hrend = process.hrtime(hrstart);
      const ms = hrend[0] * 1000 + hrend[1] / 1e6;
      debug("requests", `${reqMsgStart} took ${ms.toFixed(2)} ms`);
    });
    debug("trace", "Starting handleSriRequest");
    // start the pipeline before the try, because the finally always ends it (also when for example
    // the batch matching fails), otherwise the number of used pipelines would become negative
    global.overloadProtection.startPipeline();
    try {
      let batchRoutingDuration = 0;
      if (isBatchRequest) {
        // evaluate batch body now to know wether the batch is completetly read-only
        // and do early error detecion

        const hrStart2 = process.hrtime();
        batch.matchBatch(req);
        const hrDuration = process.hrtime(hrStart2);
        batchRoutingDuration = hrtimeToMilliseconds(hrDuration);

        const mapReadOnly = (a) => {
          if (Array.isArray(a)) {
            return a.map(mapReadOnly);
          }
          return a.match.handler.readOnly;
        };
        readOnly = ((req.body as Array<unknown> | undefined)?.map(mapReadOnly) ?? [])
          .flat()
          .every((e) => e);
      } else {
        readOnly = readOnly0;
      }

      const reqId = getReqId();
      if (reqId !== undefined) {
        resp.setHeader("vsko-req-id", reqId);
      } else {
        debug("warning", "no reqId ???");
      }

      // Before creating the inital SriRequest object, we need to generate a task/transaction !!!
      const hrStartStartTransaction = process.hrtime();
      if (readOnly === true) {
        ({ t, endTask } = await startTask(sriConfig.dbR));
      } else {
        ({ tx: t, resolveTx, rejectTx } = await startTransaction(sriConfig.dbW));
      }
      const hrElapsedStartTransaction = process.hrtime(hrStartStartTransaction);

      sriRequest = generateSriRequest(req, resp, {
        isBatchRequest,
        readOnly,
        mapping: mapping || undefined,
        isStreamingRequest,
        dbT: t,
      });
      // copy a cancellation that happened while we were waiting for the db
      sriRequest.reqCancelled = reqCancelled;

      setServerTimingHdr(
        sriRequest,
        "db-starttask",
        hrtimeToMilliseconds(hrElapsedStartTransaction),
      );

      // If client is already gone: release the db task/transaction immediately
      // instead of processing a request nobody will receive.
      if (reqCancelled || resp.destroyed) {
        debug("requests", `${reqMsgStart} cancelled by client before processing started.`);
        if (readOnly === true) {
          await endTask();
        } else {
          await rejectTx();
        }
        t = null; // prevent a second release in the catch block
        return;
      }

      try {
        await applyHooks(
          "transform request",
          sriConfig.transformRequest,
          (func) => func(req, sriRequest, t, global.sriInternalUtils as TSriInternalUtils),
          sriRequest,
        );
      } catch (err) {
        throw normalizeClientAbortError(err, sriRequest);
      }

      setServerTimingHdr(sriRequest, "batch-routing", batchRoutingDuration);

      const result = await handleRequest(sriRequest, func, mapping);

      const terminateDb = async (error1, readOnly1) => {
        if (readOnly1 === true) {
          debug("db", "++ Processing went OK. Closing database task. ++");
          await endTask();
        } else if (error1) {
          if (req.query.dryRun === "true") {
            debug(
              "db",
              "++ Error during processing in dryRun mode. Rolling back database transaction.",
            );
          } else {
            debug("db", "++ Error during processing. Rolling back database transaction.");
          }
          await rejectTx();
        } else if (req.query.dryRun === "true") {
          debug("db", "++ Processing went OK in dryRun mode. Rolling back database transaction.");
          await rejectTx();
        } else {
          debug("db", "++ Processing went OK. Committing database transaction.");
          await resolveTx();
        }
      };

      if (resp.headersSent) {
        // we are in streaming mode
        if (result.status < 300) {
          await terminateDb(false, readOnly);
        } else {
          await terminateDb(true, readOnly);
        }
        await handleServerTiming(req, resp, sriRequest);
        sriRequest.outStream?.end();
      } else {
        if (result.status < 300) {
          await terminateDb(false, readOnly);
        } else {
          await terminateDb(true, readOnly);
        }

        await handleServerTiming(req, resp, sriRequest);
        if (result.headers) {
          resp.setHeaders(result.headers);
        }
        // resp.status(result.status).send(result.body) // OLD VERSION, now streaming JSON stringify for list resources
        resp.setStatus(result.status);
        // now stream result.body to the response
        // TODO: fix bad test to know if it's a list resource, but the code below that also adds
        // all other fields besides $$meta and results, should avoid that this is a disaster
        if (result.body && Array.isArray(result.body.results)) {
          resp.setHeader("Content-Type", "application/json; charset=utf-8");
          // VERSION WITH JSON STREAM
          // const writableJsonsStream = JSONStream.stringify(`{"$$meta": ${JSON.stringify(result.body.$$meta)}, "results":\n`, ',', '\n}');
          // writableJsonsStream.pipe(resp);
          // writableJsonsStream.write(result.body.results);
          // writableJsonsStream.end();

          // VERSION WHERE I SIMPLY PUT EACH ARRAY ITEM ON THE STREAM MYSELF (is this faster than JSONStream.striingify which seems slow looking at my first tests)
          if (result.body.$$meta) {
            resp.write(`{"$$meta": ${JSON.stringify(result.body.$$meta)}, "results": [\n`);
          }
          const total = result.body.results.length;
          result.body.results.forEach((record, index) =>
            resp.write(`${JSON.stringify(record)}${index + 1 < total ? "," : ""}\n`),
          );
          resp.write("]");
          // if result.body contains other properties, add them to the response as well
          Object.entries(result.body)
            .filter(([key]) => !["$$meta", "results"].includes(key))
            .forEach(([key, value]) => resp.write(`,\n"${key}": ${JSON.stringify(value)}`));
          resp.write("\n}");
          resp.end();
        } else if (result.body !== undefined) {
          resp.send(result.body);
        } else {
          resp.send();
        }
      }
      await applyHooks(
        "afterRequest",
        sriConfig.afterRequest || [],
        (f) => f(sriRequest),
        sriRequest,
      );
      if (
        global.sri4node_configuration.logdebug &&
        global.sri4node_configuration.logdebug.statuses !== undefined
      ) {
        setImmediate(() => {
          // use setImmediate to make sure also the last log messages are buffered before calling handleRequestDebugLog
          handleRequestDebugLog(result.status);
        });
      }
    } catch (errIn) {
      const err = normalizeClientAbortError(errIn, sriRequest);
      // A failing errorHandler hook must never prevent the db cleanup and the response
      // below: log it and continue with the original error.
      try {
        await applyHooks(
          "errorHandler",
          sriConfig.errorHandler || [],
          (f) => f(sriRequest, err),
          sriRequest,
        );
      } catch (hookErr) {
        error({
          msg: "errorHandler hook failed; continuing with the original error.",
          error: errorToLogObject(hookErr),
        });
      }

      // TODO: what with streaming errors
      if (t != null) {
        // t will be null in case of error during startTask/startTransaction
        if (readOnly === true) {
          debug("db", "++ Exception caught. Closing database task. ++");
          await endTask();
        } else {
          debug("db", "++ Exception caught. Rolling back database transaction. ++");
          await rejectTx();
        }
      }

      if (resp.headersSent) {
        if (err instanceof SriError && err.status === 499) {
          debug("requests", "client aborted the streaming request; destroying stream.");
        } else {
          error({
            msg: "Error in streaming request after headers were sent; destroying stream.",
            error: errorToLogObject(err),
          });
          resp.write(
            "\n\n\n____________________________ E R R O R (handleSriRequest)__________________________________\n\n",
          );
          resp.write("Error in streaming request after headers were sent; destroying stream.\n");
          resp.write(`Check the server logs for more details (reqId ${getReqId()}).\n`);
          resp.write(
            "\n___________________________________________________________________________________________\n",
          );
          // empty compression buffer so that the client actually receives the text
          resp.flush();
          // give the socket time to write, and break it so that the client sees
          // that the response is incomplete (no proper chunked terminator)
          setTimeout(() => resp.destroy(), 100);
        }
        resp.onDrain(() => {
          resp.destroy();
          error("[drain event] Stream is destroyed.");
        });
        resp.onFinish(() => {
          resp.destroy();
          error("[finish event] Stream is destroyed.");
        });
      } else if (err instanceof SriError || err?.__proto__?.constructor?.name === "SriError") {
        if (err.status > 0) {
          const reqId = getReqId();
          if (reqId !== undefined) {
            err.body.vskoReqId = reqId;
            err.headers["vsko-req-id"] = reqId;
          }
          resp.setHeaders(err.headers);
          resp.setStatus(err.status);
          resp.send(err.body);
        }
      } else {
        error({
          msg: "Error during request handling.",
          error: errorToLogObject(err),
        });
        resp.setStatus(500);
        resp.send(`Internal Server Error.`);
      }
      if (
        global.sri4node_configuration.logdebug &&
        global.sri4node_configuration.logdebug.statuses !== undefined
      ) {
        setImmediate(() => {
          // use setImmediate to make sure also the last log messages are buffered before calling handleRequestDebugLog
          handleRequestDebugLog(err.status ? err.status : 500);
        });
      }
    } finally {
      global.overloadProtection.endPipeline();
    }
  };

const toArray = (resource, name) => {
  // makes the property <name> of object <resource> an array
  if (resource[name] === undefined) {
    resource[name] = [];
  } else if (resource[name] === null) {
    debug("warning", `handler '${name}' was set to 'null' -> assume []`);
    resource[name] = [];
  } else if (!Array.isArray(resource[name])) {
    resource[name] = [resource[name]];
  }
};

/**
 * Exposes a bunch of utility functions.
 */
const utils = {
  // Utilities to run arbitrary SQL in validation, beforeupdate, afterupdate, etc..
  executeSQL: pgExec,
  prepareSQL,
  convertListResourceURLToSQL: listResource.getSQLFromListResource,
  addReferencingResources: utilLib.addReferencingResources,

  // removed pgInit and pgResult, but kept pgConnect for now (in case someoine wants to use the
  // db, dbW and/or dbR properties)
  pgConnect,

  // still here for backwards compatibility, in most cases we assume that using an
  // internalSriRerquest would be sufficient
  transformRowToObject,
  transformObjectToRow,

  typeToMapping,
  tableFromMapping,
  urlToTypeAndKey,
  parseResource, // should be deprecated in favour of a decent url parsing mechanism
};

const listRegisteredRoutes = (routes: Array<{ method: string; path: string }>) => {
  debug("general", "___________________________ REGISTERED ROUTES ___________________________");
  const routesByPath = new Map<string, Set<string>>();
  routes.forEach(({ method, path }) => {
    if (!routesByPath.has(path)) {
      routesByPath.set(path, new Set());
    }
    routesByPath.get(path)!.add(method);
  });

  // Sort paths and display grouped by path
  Array.from(routesByPath.entries())
    .sort(([pathA], [pathB]) => pathA.localeCompare(pathB))
    .forEach(([path, methods]) => {
      const methodsStr = Array.from(methods).sort().join(", ");
      debug("general", `${path} [${methodsStr}]`);
    });
};

/**
 * The main function that configures an sri4node api on top of an HTTP framework,
 * and based on an sriConfig object
 * @param http the adapter of the HTTP framework, for example honoAdapter(app)
 * @param sriConfig the config object
 */
async function configure(
  http: TSriHttpAdapter,
  sriConfig: TSriConfig,
): Promise<TSriServerInstance> {
  if (typeof (http as Partial<TSriHttpAdapter>)?.useJsonBodyParser !== "function") {
    throw new Error(
      "[sri4node] the first argument of configure() must be an HTTP adapter, for example sri4node.honoAdapter(app)",
    );
  }

  // Install the log configuration first, so logging during initialization already respects
  // sriConfig.logdebug. Until resolvedSriConfig is ready, only 'logdebug' is available:
  // the logging functions do not use any other field.
  const logdebug = createDebugLogConfigObject(sriConfig.logdebug ?? { channels: [] });
  global.sri4node_configuration = { logdebug } as TResolvedSriConfig;

  try {
    // a schema of a schema library (e.g. Zod) that was not given through defineResource
    sriConfig.resources.forEach(convertStandardSchemaOfResource);

    sriConfig.resources.forEach((resource) => {
      // initialize undefined hooks in all resources with empty list
      [
        "beforeRead",
        "afterRead",
        "beforeUpdate",
        "afterUpdate",
        "beforeInsert",
        "afterInsert",
        "beforeDelete",
        "afterDelete",
        "customRoutes",
        "transformResponse",
      ].forEach((name) => toArray(resource, name));
      // for backwards compability set listResultDefaultIncludeCount default to true
      if (resource.listResultDefaultIncludeCount === undefined) {
        resource.listResultDefaultIncludeCount = true;
      }
    });

    // initialize undefined global hooks with empty list
    ["beforePhase", "transformRequest", "transformInternalRequest"].forEach((name) =>
      toArray(sriConfig, name),
    );
    sriConfig.beforePhase = [
      ...(sriConfig.beforePhase || []),
      regularResource.beforePhaseQueryByKey,
    ];
    sriConfig.beforePhase = [
      ...(sriConfig.beforePhase || []),
      regularResource.beforePhaseInsertUpdateDelete,
    ];

    if (sriConfig.bodyParserLimit === undefined) {
      sriConfig.bodyParserLimit = "5mb";
    }

    sriConfig.resources.forEach((resourceDefinition) => {
      if (!resourceDefinition.onlyCustom) {
        // In case query is not defied -> use defaultFilter
        if (resourceDefinition.query === undefined) {
          resourceDefinition.query = { defaultFilter: queryUtils.defaultFilter };
        }
        // In case of 'referencing' fields -> add expected filterReferencedType query
        // if not defined.
        if (resourceDefinition.map) {
          Object.keys(resourceDefinition.map).forEach((key) => {
            if (
              resourceDefinition.map?.[key]?.references !== undefined &&
              resourceDefinition.query &&
              resourceDefinition.query?.[key] === undefined
            ) {
              resourceDefinition.query[key] = queryUtils.filterReferencedType(
                resourceDefinition.map[key].references,
                key,
              );
            }
          });
        }

        // TODO: what with custom stuff ?
        //  e.g content-api with attachments / security/query
        // TODO: implement a better way to determine key type!!
        if (resourceDefinition.schema === undefined) {
          throw new Error(`Schema definition is missing for '${resourceDefinition.type}' !`);
        }
        const keyPropertyDefinition = findPropertyInJsonSchema(resourceDefinition.schema, "key");
        if (keyPropertyDefinition === null) {
          throw new Error(`Key is not defined in the schema of '${resourceDefinition.type}' !`);
        }
        if (keyPropertyDefinition.pattern === schemaUtils.guid("foo").pattern) {
          resourceDefinition.singleResourceRegex = new RegExp(
            `^${resourceDefinition.type}/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$`,
          );
        } else if (keyPropertyDefinition.type === schemaUtils.numeric("foo").type) {
          resourceDefinition.singleResourceRegex = new RegExp(
            `^${resourceDefinition.type}/([0-9]+)$`,
          );
        } else if (keyPropertyDefinition.type === schemaUtils.string("foo").type) {
          resourceDefinition.singleResourceRegex = new RegExp(
            `^${resourceDefinition.type}/(\\w+)$`,
          );
        } else {
          throw new Error(`Key type of resource ${resourceDefinition.type} unknown!`);
        }
        resourceDefinition.listResourceRegex = new RegExp(
          `^${resourceDefinition.type}(?:[?#]\\S*)?$`,
        );

        // TODO: add descent type!
        try {
          // Compile the JSON schema to see if there are errors + store it for later usage
          debug("general", `Going to compile JSON schema of ${resourceDefinition.type}`);
          // validateKey is used with route params which are always strings,
          // so the schema needs to be checked without complaining about the fact that
          // it is a string, even when key is defined asa number for example
          resourceDefinition.validateKey = ajvWithCoerceTypes.compile(keyPropertyDefinition);
          resourceDefinition.validateSchema = ajv.compile(resourceDefinition.schema);
        } catch (err) {
          error({
            msg: `Compiling JSON schema of ${resourceDefinition.type} failed.`,
            schema: resourceDefinition.schema,
            error: errorToLogObject(err),
          });
          process.exit(1);
        }
      }
    });

    sriConfig.resources.forEach((mapping) => {
      if (mapping.metaType === undefined) {
        error(`WARNING: metaType missing for resource ${mapping.type}`);
        mapping.metaType = "NOT SPECIFIED";
      }
    });

    if (sriConfig.batchConcurrency === undefined) {
      sriConfig.batchConcurrency = 4;
    }

    // in futre we'd want to support a separate read and write datrabase by adding another
    // connection paramaters object toi the config, and if it is filled in that can be the
    // separate read database
    const db = await pgConnect(sriConfig);
    const dbR = db;
    const dbW = db;

    // before registering routes, call startUp hook
    // (with the database and pg-types, to register type parsers)
    await applyHooks("start up", sriConfig.startUp || [], (f) => f(db, pgTypes));

    const currentInformationSchema = await informationSchema(dbR, sriConfig);

    // pg-types only parses arrays of built-in types: an array of a user-defined type (e.g. an enum)
    // would be returned as the raw string '{A,B}'. Parse those like text[] (an array of strings).
    const userDefinedArrayTypes = uniq(
      Object.values(currentInformationSchema).flatMap((columns) =>
        Object.values(columns)
          .filter((c) => c.type === "ARRAY" && c.user_defined_type)
          .map((c) => c.user_defined_type as string),
      ),
    );
    if (userDefinedArrayTypes.length > 0) {
      const oids: Array<{ oid: number }> = await dbR.any(
        "SELECT DISTINCT t::regtype::oid::integer AS oid FROM unnest($1::text[]) t",
        [userDefinedArrayTypes],
      );
      const textArrayParser = textTypes.getTypeParser(1009, "text"); // text[]
      // oid 0 (InvalidOid) never has a parser: this gives the default parser of pg-types
      const defaultParser = textTypes.getTypeParser(0, "text");
      oids.forEach(({ oid }) => {
        // keep a parser the application registered itself (e.g. in a startUp hook)
        if (textTypes.getTypeParser(oid, "text") === defaultParser) {
          textTypes.setTypeParser(oid, textArrayParser);
        }
      });
    }

    const resolvedSriConfig = {
      ...sriConfig,
      informationSchema: currentInformationSchema,
      logdebug,
      utils,
      db,
      dbR,
      dbW,
    } as TResolvedSriConfig;

    global.sri4node_configuration = resolvedSriConfig; // share configuration with other modules

    // Do automatic DB updates that are part of sri4node's standard behavior (like adding version triggers)
    await pMap(
      resolvedSriConfig.resources,
      async (mapping) => {
        if (!mapping.onlyCustom) {
          const schema = resolvedSriConfig.databaseConnectionParameters?.schema;
          const schemaName = Array.isArray(schema) ? schema[0] : schema?.toString();
          await installVersionIncTriggerOnTable(dbW, tableFromMapping(mapping), schemaName);
        }
      },
      { concurrency: 1 },
    );

    checkSriConfigWithDb(resolvedSriConfig, currentInformationSchema);

    // The columns for the multi-row insert/update & delete statements (see sqlHelpers)
    const columnFor = (type: string, cname: string): TColumn => {
      const column: TColumn = { name: cname };
      const cType = resolvedSriConfig.informationSchema[type][cname].type;
      const cElementType = resolvedSriConfig.informationSchema[type][cname].element_type;
      const cUserDefinedType = resolvedSriConfig.informationSchema[type][cname].user_defined_type;
      if (cUserDefinedType) {
        // e.g. an enum: data_type is 'USER-DEFINED', which is not a valid cast
        column.cast = cUserDefinedType;
      } else if (cType !== "text") {
        column.cast = cType === "ARRAY" ? `${cElementType}[]` : cType;
      }
      if (cname === "key") {
        column.cnd = true;
      }
      return column;
    };

    resolvedSriConfig.pgColumns = Object.fromEntries(
      resolvedSriConfig.resources
        .filter((resource) => !resource.onlyCustom)
        .map((resource) => {
          const { type } = resource;
          const table = tableFromMapping(typeToMapping(type));
          const columns: string[] = JSON.parse(`[${sqlColumnNames(typeToMapping(type))}]`).filter(
            (cname) => !cname.startsWith("$$meta."),
          );
          const dummyUpdateRow = transformObjectToRow({}, resource, false);
          const updateColumns = [
            ...new Set(["key", "$$meta.modified", ...Object.keys(dummyUpdateRow)]),
          ];
          return [
            table,
            {
              // a value for a column of a user-defined type (e.g. an enum) gets a cast;
              // the other values get the type of their column (INSERT ... VALUES)
              insert: {
                table,
                columns: columns.map((cname) => {
                  const userDefinedType =
                    resolvedSriConfig.informationSchema[type][cname]?.user_defined_type;
                  return userDefinedType ? { name: cname, cast: userDefinedType } : { name: cname };
                }),
              },
              update: { table, columns: updateColumns.map((cname) => columnFor(type, cname)) },
              delete: {
                table,
                columns: ["key", "$$meta.modified", "$$meta.deleted"].map((cname) =>
                  columnFor(type, cname),
                ),
              },
            },
          ];
        }),
    );

    global.sri4node_loaded_plugins = new Map();

    global.sri4node_install_plugin = async (plugin: TPluginConfig) => {
      debug("general", `Installing plugin ${util.inspect(plugin)}`);
      // load plugins with a uuid only once; backwards compatible with old system without uuid
      if (plugin.uuid !== undefined && global.sri4node_loaded_plugins.has(plugin.uuid)) {
        return;
      }

      await plugin.install(resolvedSriConfig, dbW);

      if (plugin.uuid !== undefined) {
        debug("general", `Loaded plugin ${plugin.uuid}.`);
        global.sri4node_loaded_plugins.set(plugin.uuid, plugin);
      }
    };

    if (resolvedSriConfig.plugins !== undefined) {
      await pMap(
        resolvedSriConfig.plugins,
        async (plugin) => {
          await global.sri4node_install_plugin(plugin);
        },
        { concurrency: 1 },
      );
    }

    // own list of the registered routes, for listRegisteredRoutes
    const registeredRoutes: Array<{ method: string; path: string }> = [];
    const registerRoute = (method: string, path: string, handler: TSriHttpHandler) => {
      http.route(method, path, handler);
      registeredRoutes.push({ method: method.toUpperCase(), path });
    };

    // Run the context for each request (first, so everything after it can log the reqId).
    // Assign a unique identifier to each request.
    http.use((req, resp, next) => {
      let reqId: string | string[];
      if (req.headers["x-request-id"] !== undefined) {
        // if present use the id provided by heroku
        reqId = req.headers["x-request-id"];
      } else if (req.headers["x-amz-cf-id"] !== undefined) {
        // if present use the id provided by cloudfront
        reqId = req.headers["x-amz-cf-id"];
      } else {
        reqId = randomBytes(6).toString("base64url");
      }
      if (resolvedSriConfig.id !== undefined) {
        reqId = `${resolvedSriConfig.id}#${reqId}`;
      }
      runInRequestContext(
        { reqId: Array.isArray(reqId) ? reqId.join(",") : reqId },
        [req.bodyStream, resp.writable],
        () => next(),
      );
    });

    // the overload protection comes right after it, to drop requests as soon as possible
    global.overloadProtection = overloadProtectionFactory(resolvedSriConfig.overloadProtection);
    http.use((_req, resp, next) => {
      if (global.overloadProtection.canAccept()) {
        next();
      } else {
        debug("overloadProtection", "DROPPED REQ");
        if (resolvedSriConfig.overloadProtection?.retryAfter !== undefined) {
          resp.setHeader(
            "Retry-After",
            resolvedSriConfig.overloadProtection?.retryAfter.toString(),
          );
        }
        resp.setStatus(503);
        resp.send([
          {
            code: "too.busy",
            msg: "The request could not be processed as the server is too busy right now. Try again later.",
          },
        ]);
      }
    });

    if (resolvedSriConfig.forceSecureSockets) {
      // All URLs force SSL and allow cross origin access.
      http.use(forceSecureSockets);
    }

    http.useCompression();
    http.useJsonBodyParser({ limit: resolvedSriConfig.bodyParserLimit });

    // the logging routes are not protected by any security plugin, so they can only be used
    // with the secret from the configuration
    const withLogRoutesSecret =
      (handler: TSriHttpHandler): TSriHttpHandler =>
      async (req, resp) => {
        const secret = resolvedSriConfig.logRoutesSecret;
        const sentSecret = req.headers["x-sri4node-log-secret"];
        // compare hashes, so timingSafeEqual gets buffers of the same length
        const hash = (x: string) => createHash("sha256").update(x).digest();
        if (
          secret &&
          typeof sentSecret === "string" &&
          sentSecret !== "" &&
          timingSafeEqual(hash(secret), hash(sentSecret))
        ) {
          await handler(req, resp);
        } else {
          resp.setStatus(403);
          resp.send([{ code: "forbidden", msg: "Forbidden" }]);
        }
      };

    registerRoute(
      "PUT",
      "/log",
      withLogRoutesSecret(
        middlewareErrorWrapper(async (req, resp) => {
          const err = req.body as { stack?: unknown } | undefined;
          debug("error", "Client side error :");
          if (typeof err?.stack === "string") {
            err.stack.split("\n").forEach((line) => debug("error", line));
          }
          resp.end();
        }),
      ),
    );

    registerRoute("GET", "/resources", middlewareErrorWrapper(getResourcesOverview));

    registerRoute(
      "POST",
      "/setlogdebug",
      withLogRoutesSecret(
        middlewareErrorWrapper(async (req, resp) => {
          if (!isJsonRequest(req)) {
            resp.setStatus(415);
            resp.send([{ code: "content.type.must.be.json" }]);
            return;
          }
          resolvedSriConfig.logdebug = createDebugLogConfigObject(req.body as TLogDebug);
          resp.send("OK");
        }),
      ),
    );

    /**
     * @param healthCheck throws when not healthy, otherwise returns the body of the 200 response
     */
    const healthCheckHandler =
      (
        healthCheck: (healthLogging: boolean) => Promise<Record<string, unknown>>,
      ): TSriHttpHandler =>
      async (req, resp) => {
        const healthCheckLogging =
          resolvedSriConfig.logdebug.channels === "all" ||
          resolvedSriConfig.logdebug.channels.has("healthcheck");

        let hrstart;
        let reqMsgStart;
        if (healthCheckLogging) {
          hrstart = process.hrtime();
          reqMsgStart = `${req.method} ${req.originalUrl}`;
          debug("requests", `${reqMsgStart} starting.`);
        }

        try {
          const body = await healthCheck(healthCheckLogging);
          resp.setStatus(200);
          resp.send(body);
        } catch (err) {
          resp.setStatus(503);
          resp.send({
            status: "NOT READY",
            timestamp: new Date().toISOString(),
            error: err.toString(),
          });
        }

        if (healthCheckLogging) {
          const hrend = process.hrtime(hrstart);
          const ms = hrend[0] * 1000 + hrend[1] / 1e6;
          debug("requests", `${reqMsgStart} took ${ms.toFixed(2)} ms`);
        }
      };

    registerRoute(
      "GET",
      "/health/live",
      healthCheckHandler(async () => ({ status: "ALIVE" })),
    );
    registerRoute(
      "GET",
      "/health/ready",
      healthCheckHandler(async (healthCheckLogging) => {
        const testQuery = "SELECT 1";
        // the db logs every query on channel "sql": health checks only with healthCheckLogging
        await (healthCheckLogging
          ? dbR.query(testQuery)
          : withoutQueryLog(() => dbR.query(testQuery)));

        // TODO: check also:
        //   1> sri4node plugins
        //   2> the application itself by calling a user provided function in the config that should throw an error when not ready, and can be used to check dependencies like elasticsearch, redis, etc..
        //   3> if fetch interceptor is used for fetching a bearer token instead of basic auth, then it should be checked as well
        //         (not sure if we can integrate this in sri4node or should be done in the application health check)
        return { status: "READY", timestamp: new Date().toISOString() };
      }),
    );

    await pMap(
      resolvedSriConfig.resources,
      async (mapping) => {
        if (!mapping.onlyCustom) {
          if (mapping.map?.key === undefined) {
            // add key if missing, needed for key offset paging
            mapping.map = {
              ...mapping.map,
              key: {} as any,
            };
          }
          checkRequiredFields(mapping, resolvedSriConfig.informationSchema);

          if (mapping.query === undefined) {
            mapping.query = {};
          }

          // append relation filters if auto-detected a relation resource
          if (mapping.map.from && mapping.map.to) {
            // mapping.query.relationsFilter = mapping.query.relationsFilter(mapping.map.from, mapping.map.to);
            mapping.query = {
              ...mapping.query,
              ...relationFilters,
            };
          }

          // register schema for external usage. public.
          registerRoute(
            "GET",
            `${mapping.type}/schema`,
            middlewareErrorWrapper(getSchema(mapping.type)),
          );
        }
      },
      { concurrency: 1 },
    );

    // temporarilty allow a global /batch via config option for samenscholing
    if (resolvedSriConfig.enableGlobalBatch) {
      const globalBatchPath = `${
        resolvedSriConfig.globalBatchRoutePrefix !== undefined
          ? resolvedSriConfig.globalBatchRoutePrefix
          : ""
      }/batch`;
      ["PUT", "POST"].forEach((method) => {
        registerRoute(
          method,
          globalBatchPath,
          handleSriRequest(batch.batchOperation, resolvedSriConfig, null, false, true, false),
        );
        registerRoute(
          method,
          `${globalBatchPath}_streaming`,
          handleSriRequest(
            batch.batchOperationStreaming,
            resolvedSriConfig,
            null,
            true,
            true,
            false,
          ),
        );
      });
    }

    /**
     * array of objects with url, verb, handler and some other options
     * which can be called within a batch
     */
    const batchHandlerMap: Array<TBatchHandlerRecord> = resolvedSriConfig.resources.reduce(
      (acc: Array<TBatchHandlerRecord>, mapping) => {
        // [path, verb, func, mapping, streaming, readOnly, isBatch]
        const crudRoutes: Array<TBatchHandlerRecord> = [
          {
            route: `${mapping.type}/:key`,
            verb: "GET" as THttpMethod,
            func: regularResource.getRegularResource,
            config: resolvedSriConfig,
            mapping,
            streaming: false,
            readOnly: true,
            isBatch: false,
          },
          {
            route: `${mapping.type}/:key`,
            verb: "PUT",
            func: regularResource.createOrUpdateRegularResource,
            config: resolvedSriConfig,
            mapping,
            streaming: false,
            readOnly: false,
            isBatch: false,
          },
          {
            route: `${mapping.type}/:key`,
            verb: "PATCH",
            func: regularResource.patchRegularResource,
            config: resolvedSriConfig,
            mapping,
            streaming: false,
            readOnly: false,
            isBatch: false,
          },
          {
            route: `${mapping.type}/:key`,
            verb: "DELETE",
            func: regularResource.deleteRegularResource,
            config: resolvedSriConfig,
            mapping,
            streaming: false,
            readOnly: false,
            isBatch: false,
          },
          {
            route: mapping.type,
            verb: "GET",
            func: listResource.getListResource,
            config: resolvedSriConfig,
            mapping,
            streaming: false,
            readOnly: true,
            isBatch: false,
          },
          // // a check operation to determine wether lists A is part of list B
          {
            route: `${mapping.type}/isPartOf`,
            verb: "POST",
            func: listResource.isPartOf,
            config: resolvedSriConfig,
            mapping,
            streaming: false,
            readOnly: true,
            isBatch: false,
          },
          // the same in lower case: express matched routes case-insensitively, and clients
          // (e.g. the security api) call /ispartof
          {
            route: `${mapping.type}/ispartof`,
            verb: "POST",
            func: listResource.isPartOf,
            config: resolvedSriConfig,
            mapping,
            streaming: false,
            readOnly: true,
            isBatch: false,
          },
        ];

        const batchRoutes: Array<TBatchHandlerRecord> = [
          // [`${mapping.type}/batch`, 'PUT', batch.batchOperation, resolvedSriConfig, mapping, false, false, true],
          {
            route: `${mapping.type}/batch`,
            verb: "PUT",
            func: batch.batchOperation,
            config: resolvedSriConfig,
            mapping,
            streaming: false,
            readOnly: false,
            isBatch: true,
          },
          // [`${mapping.type}/batch`, 'POST', batch.batchOperation, resolvedSriConfig, mapping, false, false, true],
          {
            route: `${mapping.type}/batch`,
            verb: "POST",
            func: batch.batchOperation,
            config: resolvedSriConfig,
            mapping,
            streaming: false,
            readOnly: false,
            isBatch: true,
          },
          // [`${mapping.type}/batch_streaming`, 'PUT', batch.batchOperationStreaming, resolvedSriConfig, mapping, true, false, true],
          {
            route: `${mapping.type}/batch_streaming`,
            verb: "PUT",
            func: batch.batchOperationStreaming,
            config: resolvedSriConfig,
            mapping,
            streaming: true,
            readOnly: false,
            isBatch: true,
          },
          // [`${mapping.type}/batch_streaming`, 'POST', batch.batchOperationStreaming, resolvedSriConfig, mapping, true, false, true],
          {
            route: `${mapping.type}/batch_streaming`,
            verb: "POST",
            func: batch.batchOperationStreaming,
            config: resolvedSriConfig,
            mapping,
            streaming: true,
            readOnly: false,
            isBatch: true,
          },
        ];

        // TODO: check customRoutes have required fields and make sense ==> use json schema for validation

        mapping.customRoutes?.forEach((cr) => {
          const customMapping: TResourceDefinition = deepClone(mapping) as TResourceDefinition;
          if (
            isLikeCustomRouteDefinition(cr) &&
            "alterMapping" in cr &&
            cr.alterMapping !== undefined
          ) {
            cr.alterMapping(customMapping);
          } else if ("transformResponse" in cr && cr.transformResponse) {
            customMapping.transformResponse = [
              ...(customMapping.transformResponse || []),
              cr.transformResponse,
            ];
          }

          cr.httpMethods.forEach((method) => {
            if (isLikeCustomRouteDefinition(cr)) {
              const crudPath = mapping.type + cr.like;
              customMapping.query = {
                ...customMapping.query,
                ...cr.query,
              };

              const likeMatches: TBatchHandlerRecord[] = crudRoutes.filter(
                ({ route, verb }) => route === crudPath && verb === method.toUpperCase(),
              );
              if (likeMatches.length === 0) {
                debug("warning", `customRoute like ${crudPath} - ${method} not found => ignored.`);
              } else {
                const { verb, func, streaming, readOnly } = likeMatches[0];
                acc.push({
                  route: crudPath + cr.routePostfix,
                  verb,
                  func,
                  config: resolvedSriConfig,
                  mapping: customMapping,
                  streaming,
                  readOnly,
                  isBatch: false,
                  customRoute: cr,
                });
              }
            } else if (isStreamingCustomRouteDefinition(cr)) {
              const { streamingHandler } = cr;
              acc.push({
                route: mapping.type + cr.routePostfix,
                verb: method.toUpperCase() as THttpMethod,
                func: async (_phaseSyncer, tx: TSriDb, sriRequest: TSriRequest, _mapping1) => {
                  if (sriRequest.isBatchPart) {
                    throw new SriError({
                      status: 400,
                      errors: [
                        {
                          code: "streaming.not.allowed.in.batch",
                          msg: "Streaming mode cannot be used inside a batch.",
                        },
                      ],
                    });
                  }
                  if (cr.busBoy) {
                    try {
                      sriRequest.busBoy = busboy({
                        ...cr.busBoyConfig,
                        headers: sriRequest.headers,
                      });
                    } catch (err) {
                      throw new SriError({
                        status: 400,
                        errors: [
                          {
                            code: "error.initialising.busboy",
                            msg: `Error during initialisation of busboy: ${err}`,
                          },
                        ],
                      });
                    }
                  }

                  if (cr.beforeStreamingHandler !== undefined) {
                    try {
                      const result = await cr.beforeStreamingHandler(
                        tx,
                        sriRequest,
                        customMapping,
                        global.sriInternalUtils as TSriInternalUtils,
                      );
                      if (result !== undefined) {
                        const { status, headers } = result;
                        headers.forEach(([k, v]) => {
                          if (sriRequest.setHeader) {
                            sriRequest.setHeader(k, v);
                          }
                        });
                        if (sriRequest.setStatus) {
                          sriRequest.setStatus(status);
                        }
                      }
                    } catch (errIn) {
                      // a client abort while the hook consumed inStream arrives here as a plain
                      // Error: turn it into a 499 before the generic conversion to 500
                      const err = normalizeClientAbortError(errIn, sriRequest);
                      if (
                        err instanceof SriError ||
                        (err as any)?.__proto__?.constructor?.name === "SriError"
                      ) {
                        throw err;
                      } else {
                        throw new SriError({ status: 500, errors: [`${util.format(err)}`] });
                      }
                    }
                  }

                  // Only a real client disconnect (reqCancelled, set on the HTTP abort / resp 'close')
                  // is turned into a 499. inStream.destroyed/errored is NOT enough:
                  // - pipeline() also destroys inStream when busboy or the handler fails
                  //   (those errors must be preserved)
                  // - a PassThrough is auto-destroyed after it ended successfully
                  const inStreamAborted = () => sriRequest.reqCancelled === true;

                  // The client may have aborted while transformRequest or beforeStreamingHandler
                  // was awaited. Fail now, so handleSriRequest's catch rolls back the transaction,
                  // instead of starting a handler that waits for input that never comes.
                  if (inStreamAborted()) {
                    throw clientAbortedSriError();
                  }

                  let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
                  let stream;
                  const streamEndEmitter = new EventEmitter();
                  const streamDonePromise = pEvent(streamEndEmitter, "done");

                  if (cr.binaryStream) {
                    stream = sriRequest.outStream;
                  } else {
                    if (sriRequest.setHeader) {
                      sriRequest.setHeader("Content-Type", "application/json; charset=utf-8");
                    }
                    stream = createReadableStream(true);
                    const JsonStream = new JsonStreamStringify(stream);
                    JsonStream.pipe(sriRequest.outStream);
                    // after an upgrade of JsonStreamStringify, we seem to have to call this
                    // to make sure the headers will be sent already (even if nothing is
                    // written to the stream yet)
                    // An empty write does not send the headers on every runtime: Bun marks them as
                    // sent but waits for the first non-empty chunk. So flush them explicitly first
                    // (after the empty write, flushHeaders would do nothing on Bun).
                    httpResponseOf(sriRequest)?.flushHeaders();
                    // Some servers (Bun.serve) only send the headers with the first non-empty
                    // chunk: start with whitespace, which is allowed before a JSON value.
                    sriRequest.outStream.write(" ");

                    keepAliveTimer = setInterval(() => {
                      sriRequest.outStream.write(" ");
                      // flush outstream, otherwise an intermediate layer such as gzip compression
                      // might keep the keep-alive write in buffer and break the keep-alive mechanism
                      httpResponseOf(sriRequest)?.flush();
                    }, resolvedSriConfig.streamingKeepAliveTimeoutMillis || 20000);
                  }

                  // 'close' may already have fired (client disconnected early):
                  // in that case don't wait for an event that will never come.
                  if (sriRequest.outStream.destroyed || sriRequest.reqCancelled) {
                    setImmediate(() => streamEndEmitter.emit("done"));
                  } else {
                    sriRequest.outStream.on("close", () => streamEndEmitter.emit("done"));
                  }

                  const streamingHandlerPromise = streamingHandler(
                    tx,
                    sriRequest,
                    stream,
                    global.sriInternalUtils as TSriInternalUtils,
                  );

                  // Wait till busboy handler are in place (can be done in
                  // beforeStreamingHandler or streamingHandler) before piping request
                  // to busBoy (otherwise events might get lost).
                  const busBoyPipelinePromise =
                    cr.busBoy && sriRequest.busBoy
                      ? stream_promises.pipeline(sriRequest.inStream, sriRequest.busBoy)
                      : Promise.resolve();
                  let pipelineSettled = false;
                  // may reject before allSettled below is reached: mark handled now,
                  // the rejection is still reported via allSettled
                  busBoyPipelinePromise
                    .catch(() => {})
                    .finally(() => {
                      pipelineSettled = true;
                    });

                  // Cancel an unfinished parser as soon as the handler settles, otherwise the
                  // pipeline keeps waiting for input (possibly forever if the client waits for
                  // the response first), which blocks the response and keeps the transaction open.
                  // Policy:
                  // - handler rejected: its error is reported
                  // - handler resolved early: the remaining input is ignored, and the pipeline
                  //   error caused by this cancellation is NOT reported
                  let parserCancelledAfterHandlerSuccess = false;

                  // The remaining request body is never read after a cancel or parser error, so the
                  // connection cannot be reused safely: close it once the response is done. Otherwise
                  // Node keeps the keep-alive socket waiting for the rest of the body (until
                  // requestTimeout), and a client/proxy reusing it stalls.
                  // Idempotent; only closes when the request body was not fully read.
                  let connectionMarkedNotReusable = false;
                  const markConnectionNotReusable = () => {
                    if (connectionMarkedNotReusable) {
                      return;
                    }
                    connectionMarkedNotReusable = true;
                    // does nothing when the body was read completely
                    httpResponseOf(sriRequest)?.closeConnection();
                  };

                  // A parser that failed by itself (busboy destroyed itself, or the handler
                  // destroyed it) also leaves the body unread.
                  if (cr.busBoy) {
                    busBoyPipelinePromise.catch(() => markConnectionNotReusable());
                  }

                  const cancelUnfinishedParser = (reason: Error) => {
                    const bb = sriRequest.busBoy;
                    if (!cr.busBoy || !bb) {
                      return false;
                    }
                    // independent of bb.destroyed: an errored parser leaves the body unread too
                    markConnectionNotReusable();
                    if (!bb.destroyed && !pipelineSettled) {
                      bb.destroy(reason);
                      return true;
                    }
                    return false;
                  };

                  streamingHandlerPromise.then(
                    () => {
                      parserCancelledAfterHandlerSuccess = cancelUnfinishedParser(
                        new Error("streamingHandler finished before the upload was complete"),
                      );
                    },
                    (handlerErr) => {
                      cancelUnfinishedParser(
                        handlerErr instanceof Error ? handlerErr : new Error(String(handlerErr)),
                      );
                    },
                  );

                  try {
                    // Wait for BOTH to settle: the transaction must not be rolled back / released
                    // by handleSriRequest before the handler has stopped using it.
                    const [handlerResult, pipelineResult] = await Promise.allSettled([
                      streamingHandlerPromise,
                      busBoyPipelinePromise,
                    ]);
                    // Report real errors first, so a specific SriError (non-500) survives a
                    // client disconnect. normalizeClientAbortError turns only generic errors
                    // into a 499 when the client is gone.
                    // The handler error is the most informative one, so it goes first.
                    if (handlerResult.status === "rejected") {
                      throw normalizeClientAbortError(handlerResult.reason, sriRequest);
                    }
                    if (
                      pipelineResult.status === "rejected" &&
                      !parserCancelledAfterHandlerSuccess
                    ) {
                      throw normalizeClientAbortError(pipelineResult.reason, sriRequest);
                    }
                    // no reportable error, but nobody receives the response anymore
                    if (inStreamAborted()) {
                      throw clientAbortedSriError();
                    }
                  } finally {
                    if (keepAliveTimer !== null) {
                      clearInterval(keepAliveTimer);
                    }
                  }

                  if (cr.binaryStream) {
                    stream.end();
                  } else {
                    stream.push(null);
                  }

                  // wait until stream is ended
                  await streamDonePromise;

                  // The client may have disconnected while the response was still draining:
                  // 'close' then resolves streamDonePromise, but the response never fully
                  // arrived. Fail, so handleSriRequest rolls back instead of committing.
                  if (inStreamAborted()) {
                    throw clientAbortedSriError();
                  }

                  return { status: 200 };
                },
                config: resolvedSriConfig,
                mapping: customMapping,
                streaming: true,
                readOnly: method.toUpperCase() === "GET" ? true : !!cr.readOnly,
                isBatch: false,
                customRoute: cr,
              });
            } else if (cr.handler !== undefined) {
              const { handler } = cr;
              acc.push({
                route: mapping.type + cr.routePostfix,
                verb: method.toUpperCase() as THttpMethod,
                func: async (phaseSyncer, tx, sriRequest: TSriRequest, _mapping) => {
                  await phaseSyncer.phase();
                  await phaseSyncer.phase();
                  await phaseSyncer.phase();
                  if (cr.beforeHandler !== undefined) {
                    await cr.beforeHandler(
                      tx,
                      sriRequest,
                      customMapping,
                      global.sriInternalUtils as TSriInternalUtils,
                    );
                  }
                  await phaseSyncer.phase();
                  const result = await handler(
                    tx,
                    sriRequest,
                    customMapping,
                    global.sriInternalUtils as TSriInternalUtils,
                  );
                  await phaseSyncer.phase();
                  await phaseSyncer.phase();
                  if (cr.afterHandler !== undefined) {
                    await cr.afterHandler(
                      tx,
                      sriRequest,
                      customMapping,
                      result,
                      global.sriInternalUtils as TSriInternalUtils,
                    );
                  }
                  await phaseSyncer.phase();
                  return result;
                },
                config: resolvedSriConfig,
                mapping: customMapping,
                streaming: false,
                readOnly: method.toUpperCase() === "GET" ? true : !!cr.readOnly,
                isBatch: false,
                customRoute: cr,
              });
            } else {
              throw new Error("No handlers defined");
            }
          });
        });

        acc.push(...batchRoutes);

        if (!mapping.onlyCustom) {
          acc.push(...crudRoutes);
        }

        return acc;
      },
      [] as Array<TBatchHandlerRecord>,
    );

    /**
     * Sometimes one wants to do sri4node operations on its own API, but within the state
     * of the current transaction. Internal requests can be used for this purpose.
     * You provide similar input as a http request in a javascript object with the
     * database transaction to execute it on. The internal calls follow the same code path
     * as http requests (inclusive plugins like for example security checks or version tracking).
     *
     * @param internalReq
     * @returns
     */
    const internalSriRequest = async (
      internalReq: Omit<TInternalSriRequest, "protocol" | "serverTiming">,
    ): Promise<TSriResult> => {
      const match = batch.matchHref(internalReq.href, internalReq.verb);

      const sriRequest = generateSriRequest(
        undefined,
        undefined,
        undefined,
        match,
        undefined,
        undefined,
        internalReq,
      );

      await applyHooks(
        "transform internal sriRequest",
        match.handler.config.transformInternalRequest || [],
        (f) => f(internalReq.dbT, sriRequest, internalReq.parentSriRequest),
        sriRequest,
      );

      const result = await handleRequest(sriRequest, match.handler.func, match.handler.mapping);
      // we do a JSON stringify/parse cycle because certain fields like Date fields are expected
      // in string format instead of Date objects
      return JSON.parse(JSON.stringify(result));
    };

    global.sri4node_internal_interface = internalSriRequest;

    // passed to every hook that can make internal requests
    const sriInternalUtils: TSriInternalUtils = {
      internalSriRequest,
    };
    // we don't like passing this around via the global object (we also lose the typing)
    // but for now we'll stick with it because there are plenty of other cases where the global
    // has been used
    // so where we want to pass this object to a hook or handler function we'll need to use
    //  global.sriInternalUtils as TSriInternalUtils
    global.sriInternalUtils = sriInternalUtils;

    /** THIS WILL BE THE RETURN VALUE !!! */
    const sriServerInstance = {
      db,
      // informationSchema: currentInformationSchema, // maybe later

      close: async () => {
        // we don't install plugins with the same uuid twice, so we also don't close them twice!
        if (Array.isArray(resolvedSriConfig.plugins)) {
          const alreadyClosed = new Set<string>();
          await pMap(
            resolvedSriConfig.plugins,
            async (plugin) => {
              if (plugin.close) {
                try {
                  if (!plugin.uuid || !alreadyClosed.has(plugin.uuid)) {
                    await plugin.close(resolvedSriConfig, dbW);
                  }
                } catch (err) {
                  error({
                    msg: "Error closing plugin.",
                    uuid: plugin.uuid,
                    error: errorToLogObject(err),
                  });
                } finally {
                  if (plugin.uuid) {
                    alreadyClosed.add(plugin.uuid);
                  }
                }
              }
            },
            { concurrency: 1 },
          );
        }

        db && (await db.close());
      },
    };

    // register individual routes on the HTTP adapter
    batchHandlerMap.forEach(
      ({ route, verb, func, config, mapping, streaming, readOnly, isBatch }) => {
        // Also use phaseSyncedSettle like in batch to use same shared code,
        // has no direct added value in case of single request.
        registerRoute(
          verb,
          route,
          handleSriRequest(func, config, mapping, streaming, isBatch, readOnly),
        );
      },
    );

    // transform map with 'routes' to be usable in batch (translate and group by verb)
    resolvedSriConfig.batchHandlerMap = groupBy(
      batchHandlerMap.map(
        ({ route, verb, func, config, mapping, streaming, readOnly, isBatch }) => ({
          route: compileRoute(route),
          verb,
          func,
          config,
          mapping,
          streaming,
          readOnly,
          isBatch,
        }),
      ),
      (e) => e.verb,
    );

    // the OpenAPI document, generated at the first request
    const openApiOptions = resolvedSriConfig.openApi ?? {};
    if (openApiOptions.enabled !== false) {
      let openApiDocument: Record<string, unknown> | undefined;
      registerRoute(
        "GET",
        openApiOptions.path ?? "/openapi.json",
        middlewareErrorWrapper(async (_req, resp) => {
          if (openApiDocument === undefined) {
            openApiDocument = generateOpenApiDocument({
              resources: resolvedSriConfig.resources,
              informationSchema: resolvedSriConfig.informationSchema,
              routes: batchHandlerMap,
              schemaWithMeta: getSchemaWithMeta,
              globalBatchPath: resolvedSriConfig.enableGlobalBatch
                ? `${resolvedSriConfig.globalBatchRoutePrefix ?? ""}/batch`
                : undefined,
              apiDescription: resolvedSriConfig.description,
              options: openApiOptions,
            });
          }
          resp.setHeader("Content-Type", "application/json");
          resp.send(openApiDocument);
        }),
      );
    }

    registerRoute("GET", "/", async (_req, resp) => redirect(resp, "/resources"));

    listRegisteredRoutes(registeredRoutes);
    debug(
      "general",
      "___________________________ SRI4NODE INITIALIZATION DONE _____________________________",
    );
    return sriServerInstance;
  } catch (err) {
    error({
      msg: "SRI4NODE INITIALIZATION ERROR",
      error: errorToLogObject(err),
    });
    process.exit(1);
  }
}

// export = // for typescript
export {
  configure,
  honoAdapter,
  debugAnyChannelAllowed as debug, // debugAnyChannelAllowed(ch, msg) => debug(null, ch, msg)
  error,
  queryUtils,
  mapUtils,
  schemaUtils,
  utils,
  errorToLogObject,
  createDatabase,
  QueryResultError,
  defineResource,
};

export * from "./js/typeDefinitions";
export type {
  TSriHttpAdapter,
  TSriHttpHandler,
  TSriHttpMiddleware,
  TSriHttpRequest,
  TSriHttpResponse,
} from "./js/httpAdapter";
export type {
  TSriDb,
  TSriDatabase,
  TListenSubscription,
  TDatabaseConnectionParameters,
  TQuery,
  TQueryResult,
} from "./js/db";
export type {
  TStandardJSONSchema,
  TInferInput,
  TResourceDefinitionWithStandardSchema,
} from "./js/standardSchema";
