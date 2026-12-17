/* Internal utilities for sri4node */
import { pEvent } from "./promiseUtils";
import { URL } from "url";
import Express, { Application, Request, Response } from "express";
import pgPromise, { IInitOptions } from "pg-promise";
import monitor from "pg-monitor";
import { randomUUID as uuidv4 } from "crypto";
import util from "util";

import stream, { Readable } from "stream";
// import { DEFAULT_MAX_VERSION } from 'tls';
// import { generateFlatQueryStringParserGrammar } from './url_parsing/flat_url_parser';

import { deepClone, isDeepEqual } from "./objectUtils";

import { trace, context } from "@opentelemetry/api";

// import * as flatUrlParser from "./url_parsing/flat_url_parser";
// import * as schemaUtils from "./schemaUtils";
import {
  TResourceDefinition,
  TSriConfig,
  TSriRequest,
  IExtendedDatabaseConnectionParameters,
  TDebugChannel,
  TInternalSriRequest,
  THttpMethod,
  TDebugLogFunction,
  TErrorLogFunction,
  SriError,
  TLogDebug,
  TInformationSchema,
  TResolvedLogDebug,
  TResolvedSriConfig,
} from "./typeDefinitions";
// import { generateNonFlatQueryStringParser } from "./url_parsing/non_flat_url_parser";
import url from "url";
import EventEmitter from "events";
import path from "path";
// import peggy from "peggy";
import { getReqId } from "./requestContext";
import * as emt from "./express-middleware-timer";
import { JSONSchema4 } from "json-schema";
import { IClient } from "pg-promise/typescript/pg-subset";
import { originalConsole } from "./consoleProxy";

let pgp: pgPromise.IMain; // will be initialized at pgConnect

const logBuffer: { [k: string]: string[] } = {};

const CLIENT_ABORTED_MSG = "client aborted the request";

/**
 * Marks the error sri4node uses to destroy inStream on a real client abort.
 * Symbol.for: shared across bundles/versions in the same process.
 */
const CLIENT_ABORT_MARKER = Symbol.for("sri4node.clientAbortError");

/** The error inStream is destroyed with when the client really aborted the request. */
function createClientAbortError(): Error {
  const err = new Error(CLIENT_ABORTED_MSG);
  Object.defineProperty(err, CLIENT_ABORT_MARKER, { value: true });
  return err;
}

/**
 * True if err is the marked client-abort error, or wraps it via `cause`
 * (a hook may rethrow with `new Error("...", { cause })`).
 */
function isClientAbortError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: any = err;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    if (current[CLIENT_ABORT_MARKER] === true) {
      return true;
    }
    seen.add(current);
    current = current.cause;
  }
  return false;
}

/**
 * A client abort is not a server error: 499 (nginx convention 'client closed request').
 */
function clientAbortedSriError() {
  return new SriError({
    status: 499,
    errors: [{ code: "client.aborted.request", msg: CLIENT_ABORTED_MSG }],
  });
}

/**
 * Converts ONLY the failure caused by the client abort itself into an SriError 499.
 * Every other error (database, application, parser, any SriError) is returned unchanged,
 * even when the client has disconnected, so its diagnostics reach the logs and errorHandler.
 *
 * sriRequest is kept in the signature for compatibility with existing callers.
 */
// returns any on purpose: callers treat the result like the original caught error (implicitly any)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeClientAbortError(err: any, _sriRequest?: TSriRequest): any {
  return isClientAbortError(err) ? clientAbortedSriError() : err;
}

/**
 * Base class for every error that is being thrown throughout the lifetime of an sri request
 */

/**
 * process.hrtime() method can be used to measure execution time, but returns an array
 *
 * @param {Array<Integer>} hrtime tuple [seconds, nanoseconds]
 * @returns the input translated to milliseconds
 */
function hrtimeToMilliseconds([seconds, nanoseconds]: [number, number]): number {
  return seconds * 1000 + nanoseconds / 1000000;
}

const isLogChannelEnabled = (channel: TDebugChannel | "all"): boolean => {
  return (
    channel === "error" ||
    channel === "warning" ||
    global.sri4node_configuration === undefined ||
    (global.sri4node_configuration.logdebug &&
      (global.sri4node_configuration.logdebug.channels === "all" ||
        (channel !== "all" && global.sri4node_configuration.logdebug.channels.has(channel))))
  );
};

/**
 * Reads a property without invoking getters, so a throwing accessor cannot break logging.
 */
function readDataProperty(obj: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(obj, key);
  if (descriptor && "value" in descriptor) {
    return descriptor.value;
  }
  // inherited properties (for example Error.prototype.name) or accessors: only read data values
  let proto = Object.getPrototypeOf(obj);
  while (proto && proto !== Object.prototype) {
    const inherited = Object.getOwnPropertyDescriptor(proto, key);
    if (inherited) {
      return "value" in inherited ? inherited.value : undefined;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return undefined;
}

function errorToLogObject(err: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  try {
    return normalizeForLog(err, seen);
  } catch {
    // never let normalization break the caller (for example inside a catch block)
    return { value: "[Unserializable error]", errorType: typeof err };
  }
}

/**
 * The 'stack' of an Error is an accessor in recent V8 versions, so readDataProperty() does not
 * see it. The V8 stack getter is not user code, but we still guard it.
 */
function readErrorStack(err: object): unknown {
  try {
    return (err as { stack?: unknown }).stack;
  } catch {
    return undefined;
  }
}

/**
 * Turns an Error (or any object, like SriError which does not extend Error) into a plain
 * object so logging keeps name, message, stack and own properties (for example PostgreSQL's
 * 'detail' and 'constraint', or SriError's 'status' and 'body').
 *
 * Nested values are normalized the same way (for example an Error's 'cause' or the items of
 * an AggregateError's 'errors'). Circular references are replaced by "[Circular]".
 */
function normalizeForLog(err: unknown, seen: WeakSet<object>): unknown {
  if (typeof err === "bigint") {
    return err.toString();
  }
  if (typeof err !== "object" || err === null) {
    return err;
  }
  if (err instanceof Date) {
    // convert here instead of relying on Date.prototype.toJSON, which could be overridden
    return Number.isNaN(err.getTime()) ? "Invalid Date" : Date.prototype.toISOString.call(err);
  }
  if (seen.has(err)) {
    return "[Circular]";
  }
  seen.add(err);

  if (Array.isArray(err)) {
    const result = err.map((item) => errorToLogObject(item, seen));
    seen.delete(err);
    return result;
  }

  if (err instanceof Map) {
    const entries = errorToLogObject(Array.from(err.entries()), seen);
    seen.delete(err);
    return { name: "Map", entries };
  }
  if (err instanceof Set) {
    const values = errorToLogObject(Array.from(err.values()), seen);
    seen.delete(err);
    return { name: "Set", values };
  }

  const ctor = readDataProperty(Object.getPrototypeOf(err) ?? {}, "constructor");
  const ctorName = typeof ctor === "function" ? ctor.name : undefined;
  const hasOwnName = Object.prototype.hasOwnProperty.call(err, "name");
  // an explicit own 'name' (even null or "Object") is metadata and must be preserved;
  // only the name inferred from the prototype/constructor is suppressed for plain objects
  const inferredName = readDataProperty(err, "name") ?? ctorName;
  const name = hasOwnName
    ? readDataProperty(err, "name")
    : inferredName === "Object"
      ? undefined
      : inferredName;
  // null prototype: the `key in out` check below must only match fields initialized here,
  // not inherited Object.prototype members like constructor, toString or __proto__
  const out: Record<string, unknown> = Object.assign(Object.create(null), {
    name,
    message: readDataProperty(err, "message"),
    stack: readErrorStack(err),
  });
  for (const key of Object.getOwnPropertyNames(err)) {
    if (!(key in out)) {
      const value = readDataProperty(err, key);
      // never copy callable serialization hooks: JSON.stringify would invoke them
      // outside of our guard, and a throwing toJSON would break the logging
      if (key !== "toJSON" || typeof value !== "function") {
        out[key] = value;
      }
    }
  }
  const result = Object.fromEntries(
    Object.entries(out)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, errorToLogObject(v, seen)]),
  );
  seen.delete(err);
  return result;
}
function logToJson(level: string, channel: string, reqId: string | undefined, message: unknown) {
  const span = trace.getSpan(context.active());
  const spanCtx = span?.spanContext();

  return JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    channel,
    reqId,
    traceId: spanCtx?.traceId,
    spanId: spanCtx?.spanId,
    message,
  });
}

/**
 * Logging output: each debug call is 'tagged' with a 'channel' (first parameter).
 * If the 'channel' of a debug call is in the selected set of debug channels in the
 * sri4node configuration (logdebug.channels), output (second parameter) is logged.
 * Otherwise output is discared.
 * (see https://github.com/katholiek-onderwijs-vlaanderen/sri4node#logging for more
 * information).
 *
 * This function is available for sri4node plugins and applications using sri4, which
 * are allowed to use logchannels of their own.
 *
 * @param channel one of the predefined log channels
 * @param output string or string generating function to log
 */
const debugAnyChannelAllowed: TDebugLogFunction = (channel, output) => {
  if (isLogChannelEnabled(channel)) {
    const reqId = getReqId();
    const value = typeof output === "function" ? output() : output;

    let logLine;
    if (global.sri4node_configuration?.logdebug.json) {
      logLine = logToJson("info", channel, reqId, errorToLogObject(value));
    } else {
      const text =
        typeof value === "string"
          ? value
          : util.inspect(value, { depth: 3, breakLength: Infinity });
      logLine = `${reqId ? `[reqId:${reqId}]` : ""}[${channel}] ${text}`;
    }

    if (global.sri4node_configuration?.logdebug.statuses !== undefined && reqId !== undefined) {
      if (!logBuffer[reqId]) {
        logBuffer[reqId] = [logLine];
      } else {
        logBuffer[reqId].push(logLine);
      }
      return;
    }

    if (global.sri4node_configuration?.logdebug.json) {
      // bypass the timestamp proxy: the JSON already contains a timestamp,
      // and a prefix would make the line invalid JSON
      originalConsole.log(logLine);
    } else {
      console.log(logLine);
    }
  }
};

/**
 * Logging output: each debug call is 'tagged' with a 'channel' (first parameter).
 * If the 'channel' of a debug call is in the selected set of debug channels in the
 * sri4node configuration (logdebug.channels), output (second parameter) is logged.
 * Otherwise output is discared.
 * (see https://github.com/katholiek-onderwijs-vlaanderen/sri4node#logging for more
 * information).
 *
 * This function is for internal (sri4node) usage where logchannels are restricted
 * to pre-defined debug channels. Restricting channels avoids errors and will make
 * it possible for vscode to do auto-completion.
 * @param channel one of the predefined log channels
 * @param output string or string generating function to log
 */
const debug: TDebugLogFunction = (channel, output) => {
  debugAnyChannelAllowed(channel, output);
};

const error: TErrorLogFunction = function (output: unknown) {
  const reqId = getReqId();
  if (global.sri4node_configuration?.logdebug.json) {
    const line = logToJson("error", "error", reqId, errorToLogObject(output));
    originalConsole.error(line);
    return;
  }
  const text =
    typeof output === "string" ? output : util.inspect(output, { depth: 6, breakLength: Infinity });
  if (reqId) {
    console.error(`[reqId:${reqId}]`, text);
  } else {
    console.error(text);
  }
};

// /**
//  * Given the generated grammar, generate and return the parser
//  *
//  * @param {*} grammar
//  * @returns
//  */
// function generateQueryStringParser(
//   grammar: string,
//   allowedStartRules: string[] | undefined = undefined,
// ): any {
//   const pegConf = allowedStartRules
//     ? {
//         // Array of rules the parser will be allowed to start parsing from (default: the first rule in the grammar).
//         allowedStartRules,
//       }
//     : {};
//   return peggy.generate(grammar, pegConf);
// }

// /**
//  *
//  * @param {pegSyntaxError} e
//  * @param {String} input
//  * @returns a string
//  */
// function pegSyntaxErrorToErrorMessage(e: { [prop: string]: any }, input = "") {
//   if (e.location) {
//     const searchParams = input;

//     // const markedPart = ' >> ' + searchParams.slice(e.location.start.offset, e.location.end.offset) + ' << ' +

//     // Since we can expect to be in a UTF-8 environment we can use some UTF-8 niftyness
//     //   https://www.fileformat.info/info/unicode/block/combining_diacritical_marks/index.htm
//     //   a character that modifies the previous one (like adding underline or something)
//     //   try them all with for (let i = 0x0300; i < 0x036F; i ++) { console.log( "hello".split('').map(c => `${c}${String.fromCharCode(i)}`).join('') + ' = 0x' + i.toString(16)); }

//     const markedPart = searchParams
//       .slice(e.location.start.offset, e.location.end.offset)
//       .split("")
//       .map((c) => `${c}\u0333`) // \u0330 (tilde below) \u0332 (underline) \u0333 (double underline) \u0347 (also double underline)
//       .join("");

//     const markedErrorString = (
//       searchParams.slice(0, e.location.start.offset) +
//       markedPart +
//       searchParams.slice(e.location.end.offset)
//     )
//       .split("\n")
//       .map((l, lineNr) => `${`0000${lineNr}`.slice(-3)} ${l}`)
//       .filter(
//         (_l, lineNr) => lineNr > e.location.start.line - 3 && lineNr < e.location.start.line + 3,
//       )
//       .join("\n");

//     return `${e.message} at line ${e.location.start.line}, column ${e.location.start.column}\n\n${markedErrorString}`;
//   }
//   return e.toString(); // not recognized as pegSyntaxError
// }

// /**
//  * If the url object has been parsed, it's easy to check if some filters that
//  * have implicit values, are missing from the 'normalized' url.
//  *
//  * This function just generates a list of missing properties, so they can easily
//  * be added to an existing parsed url object.
//  *
//  * Examples: _LIMIT=30&_EXPANSION=FULL&$$meta.deleted_IN=false
//  * (but in parseTree format = an array of objects)
//  *
//  * @param {UrlQueryParamsParseTree} parseTree
//  * @param {} mapping
//  * @returns {UrlQueryParamsParseTree}
//  */
// function generateMissingDefaultsForParseTree(parseTree: any, mapping: TResourceDefinition) {
//   const DEFAULT_LIMIT = 30; // if not configured in mapping file
//   const DEFAULT_MAX_LIMIT = 500; // if not configured in mapping file
//   const DEFAULT_EXPANSION = "FULL";
//   const DEFAULT_INCLUDECOUNT = false;
//   const DEFAULT_LIST_ORDER_BY = ["$$meta.created", "key"];
//   const DEFAULT_LIST_ORDER_DESCENDING = false;

//   const retVal: any[] = [];

//   if (!parseTree.find((f: any) => f.operator === "LIST_LIMIT")) {
//     retVal.push({
//       operator: "LIST_LIMIT",
//       value: Math.min(mapping.defaultlimit || DEFAULT_LIMIT, mapping.maxlimit || DEFAULT_MAX_LIMIT),
//     });
//   }
//   if (!parseTree.find((f: any) => f.operator === "EXPANSION")) {
//     retVal.push({
//       operator: "EXPANSION",
//       value: mapping.defaultexpansion || DEFAULT_EXPANSION,
//     });
//   }
//   if (!parseTree.find((f: any) => f.operator === "LIST_META_INCLUDE_COUNT")) {
//     retVal.push({
//       operator: "LIST_META_INCLUDE_COUNT",
//       value: DEFAULT_INCLUDECOUNT,
//     });
//   }
//   if (!parseTree.find((f: any) => f.property === "$$meta.deleted" && f.operator === "IN")) {
//     retVal.push({
//       property: "$$meta.deleted",
//       operator: "IN",
//       value: [false],
//       caseInsensitive: true,
//       invertOperator: false,
//     });
//   }
//   if (!parseTree.find((f: any) => f.operator === "LIST_ORDER_BY")) {
//     retVal.push({
//       operator: "LIST_ORDER_BY",
//       value: DEFAULT_LIST_ORDER_BY,
//     });
//   }
//   if (!parseTree.find((f: any) => f.operator === "LIST_ORDER_DESCENDING")) {
//     retVal.push({
//       operator: "LIST_ORDER_DESCENDING",
//       value: DEFAULT_LIST_ORDER_DESCENDING,
//     });
//   }
//   return retVal;
// }

// /**
//  * Will modify the parameter array into a sorted param array.
//  *
//  * @param {*} parseTree
//  * @returns the in-place sorted parseTree
//  */
// function sortUrlQueryParamParseTree(parseTree: any[]) {
//   const compareProperties = (a: any, b: any, properties: string[]) =>
//     properties.reduce((acc, cur) => {
//       if (acc !== 0) return acc;
//       if (a[cur] === b[cur]) return acc;
//       if ((a[cur] || "") > (b[cur] || "")) {
//         return 1;
//       }
//       return -1;
//     }, 0);

//   return parseTree.sort((a, b) =>
//     compareProperties(a, b, ["property", "operator", "invertOperator", "caseInsensitive", "value"]),
//   );
// }

// const hrefToParsedObjectFactoryThis: any = {};

// /**
//  * This factory function will return a function that can parse an href
//  * into an object containing the parseTree, and a normalizedUrl.
//  *
//  * This function should change the given href into an object
//  * - that contains the "parse tree" (a translation of the url into a data structure
//  *   that expresses what it does)
//  * - [MAYBE] that also contains a translated URL object that should be easier to handle
//  *   later on in all the processes because all the defaults have been explicitly
//  *   applied, and all the 'stupid' url prameters have been translated into parameters
//  *   more closely aligned with what sri4node and sri-query spec should support by default.
//  *
//  * Examples:
//  *  * /persons would become /persons?$$meta.deleted_IN=false&_LIMIT=30
//  *  * /persons?hrefs=1,2,3 would become
//  *    /persons?$$meta.deleted_IN=false&$$meta.permalink_IN=1,2,3&_LIMIT=30
//  *  * /persons?$$meta.deleted=any would become /persons?$$meta.deleted_IN=false,true&_LIMIT=30
//  *  * and maybe also sort the query params + for 'lists' (href_IN=B,C,A) we could even sort the list itself
//  *    tag_IN=B,C,A => tag_IN=A,B,C
//  *  * limit=* and expand is NONE => _EXPAND=NONE (and no limit clause as we want all the results)
//  *  * froms => from.href_IN
//  *  * fromTypes => (from.href).type_IN ??? can we invent a proper default for this?
//  *  * orderBy is by default on key I think (needed to make keyOffset work properly)
//  *  * we could imagine that booleanPropGreater=false and booleanPropGreaterOrEqual=false could be
//  *    rewritten to booleanProp_IN=true (and a lot of other variations)
//  *  * should omit be rewritten to _OMIT, or to a positive selector like _INCLUDEFIELDS=...
//  *
//  * This way, there is no other place in the code where we should take into account
//  * default values for certain parameters (like limit & $$meta.deleted).
//  * Also: everything is translated into a format that we'd like to support in the futere
//  * where all the 'operators' are visually more clearly separated from the property names.
//  * key_IN is easier to understand than keys or keyIn
//  * birthDate_GT is easier to understand than birthDateGreater
//  *
//  * This also makes things easier to optimize (for example sri4node security plugin would become
//  * easier with less exceptions, especially for $$meta.deleted=any) because after nomalisation
//  * /persons and /persons?$$meta.deleted=false will be the same.
//  *
//  * But the good thing is that all the 'old' stuff is still supported, so we stay backwards
//  * compatible, while allowing the API's to evolve into a more mature way of querying.
//  * Also, by prefixing all 'non-filtering' query params with an _ like _LIMIT or _OFFSET,
//  * it is more clear that these are no filters related to a specific property like the other ones.
//  *
//  * What to do with things like rootWithContextContains?
//  * Do we think they should start with an underscore (because root is no property)?
//  * We could forbid the user to configure filters with arbitrary names and say:
//  *  * your filter has to start with an underscore
//  *  * OR it has to start with a property name, followed by an underscore and then some capitals
//  *    to help 'custom filters' to also follow the '<property>_<operator>' spec.
//  *
//  * It could be that we'll provide more options in the mapping section of sri4node config
//  * to control aliases and default values maybe (if they don't exist already)
//  *
//  * With rewriting, can we support easy-to-use params for everything with a start- and an enddate?
//  * like _ACTIVE=true&_DATE=2021-09-07
//  * can/should this be translated in (default date would be 'now') startDate_LTE=<now>&endDate_GTE=now
//  * (in the case of dates we mstly assume that null means an open-ended period, so it's still running)
//  * so endDate_GTEN (greater than or equal to or null)
//  * (normalizing it to ?(startDate_GTE=...;startDate_ISNULL) is no option I guess)
//  *
//  * Why I use the term 'normalized url':
//  * https://en.wikipedia.org/wiki/Canonical_form#Computing
//  * "In computing, the reduction of data to any kind of canonical form is commonly called data normalization."
//  * also check: https://en.wikipedia.org/wiki/Canonical_form
//  *
//  * @param {object} sri4nodeConfigObject the sri4node config (and mainly the mapping section)
//  *                                      holds most info we need to know
//  * @param {boolean} flat if true, will generate a 'flat' parseTree, otherwise a non-flat parseTree
//  *                       (filters grouped per type) will be generated
//  */
// function hrefToParsedObjectFactory(
//   sriConfig: TSriConfig = { resources: [], databaseConnectionParameters: {} },
//   flat = false,
// ) {
//   const parseQueryStringPartByPart = "PART_BY_PART" as "NORMAL" | "PART_BY_PART" | "VALUES_APART"; // 'PARTBYPART';

//   // assuming sriConfig will always be the same, we optimize with
//   // some simple memoization of a few calculated helper data structures
//   if (hrefToParsedObjectFactoryThis.sriConfig !== sriConfig) {
//     try {
//       hrefToParsedObjectFactoryThis.sriConfig = sriConfig;
//       hrefToParsedObjectFactoryThis.mappingByPathMap = Object.fromEntries(
//         sriConfig.resources.map((r) => [r.type, r]),
//       );
//       hrefToParsedObjectFactoryThis.flattenedJsonSchemaByPathMap = Object.fromEntries(
//         sriConfig.resources.map((r) => [r.type, schemaUtils.flattenJsonSchema(r.schema)]),
//       );
//       hrefToParsedObjectFactoryThis.flatQueryStringParserByPathMap = Object.fromEntries(
//         sriConfig.resources.map((r) => {
//           const grammar = flatUrlParser.generateFlatQueryStringParserGrammar(
//             hrefToParsedObjectFactoryThis.flattenedJsonSchemaByPathMap[r.type],
//           );
//           try {
//             switch (parseQueryStringPartByPart) {
//               case "NORMAL":
//                 return [r.type, generateQueryStringParser(grammar)];
//               case "PART_BY_PART":
//                 return [r.type, generateQueryStringParser(grammar, ["QueryStringPart"])];
//               case "VALUES_APART":
//                 return [
//                   r.type,
//                   {
//                     filterParser: generateQueryStringParser(grammar, ["FilterName"]),
//                     singleValueParser: generateQueryStringParser(grammar, ["SingleValue"]),
//                     multiValueParser: generateQueryStringParser(grammar, ["MultiValue"]),
//                   },
//                 ];
//               default:
//                 throw new Error(
//                   `parseQueryStringPartByPart has an unsupported value (${parseQueryStringPartByPart})`,
//                 );
//             }
//           } catch (e) {
//             console.log(pegSyntaxErrorToErrorMessage(e, grammar));
//             throw e;
//           }
//         }),
//       );
//       hrefToParsedObjectFactoryThis.nonFlatQueryStringParserByPathMap = Object.fromEntries(
//         sriConfig.resources.map((r) => {
//           // const grammar = generateNonFlatQueryStringParserGrammar(hrefToParsedObjectFactoryThis.flattenedJsonSchemaByPathMap[r.type], sriConfig);
//           try {
//             // return [r.type, generateQueryStringParser(grammar)];
//             // sriConfigDefaults?:{ defaultlimit: number, [k:string]: any }, sriConfigResourceDefinition?:ResourceDefinition, allowedStartRules
//             return [r.type, generateNonFlatQueryStringParser(sriConfig, r)];
//           } catch (e) {
//             console.log(pegSyntaxErrorToErrorMessage(e));
//             throw e;
//           }
//         }),
//       );
//     } catch (e) {
//       delete hrefToParsedObjectFactoryThis.sriConfig;
//       console.log("Uh oh, something went wrong while setting up flattenedJsonSchema and parsers");
//       console.log(pegSyntaxErrorToErrorMessage(e));
//       throw e;
//     }
//   }

//   if (flat) {
//     return function hrefToFlatParsedObject(href: string) {
//       const urlToWorkOn = new URL(`https://domain.com${href}`);
//       const searchParamsToWorkOn = urlToWorkOn.searchParams;

//       const flatQueryStringParser =
//         hrefToParsedObjectFactoryThis.flatQueryStringParserByPathMap[urlToWorkOn.pathname];
//       try {
//         const parseTree = {
//           NORMAL: () => flatQueryStringParser.parse(searchParamsToWorkOn.toString()),
//           PART_BY_PART: () =>
//             [...searchParamsToWorkOn.entries()].map(([k, v]) =>
//               flatQueryStringParser.parse(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`),
//             ),
//           // TODO !!!
//           VALUES_APART: () =>
//             [...searchParamsToWorkOn.entries()].map(([k, v]) => {
//               const { expectedValue, ...parsedFilter } = flatQueryStringParser.filterParser.parse(
//                 encodeURIComponent(k),
//               );
//               // now that we know if the expected input is an array or not, we can parse it as such
//               const value = flatQueryStringParser.valueParser.parse(encodeURIComponent(v), [
//                 expectedValue.inputShouldBeArray ? "MultiValue" : "SingleValue",
//               ]);
//               return { ...parsedFilter, value };
//             }),
//         }[parseQueryStringPartByPart]();

//         const missingDefaultsParseTree = generateMissingDefaultsForParseTree(
//           parseTree,
//           hrefToParsedObjectFactoryThis.mappingByPathMap[urlToWorkOn.pathname],
//         );

//         // validateQueryParam(
//         //   '_LIMIT',
//         //   limit => limit < (mapping.maxlimit || MAX_LIMIT),
//         //   limit => `Limit of ${limit} is higher than configured max limit of ${mapping.maxlimit}`
//         // );

//         // validateQueryParam(
//         //   '_EXPANSION',
//         //   expansion => ['NONE','FULL','SUMMARY'].includes(expansion),
//         //   expansion => `_EXPAND=${expansion} is not one of 'NONE','FULL','SUMMARY'`,
//         // );

//         const normalizedParseTree = sortUrlQueryParamParseTree([
//           ...parseTree,
//           ...missingDefaultsParseTree,
//         ])
//           // remove 'expectedValue' to make sure tests still work
//           .map((x) => {
//             const { expectedValue: _expectedValue, ...rest } = x;
//             return rest;
//           });

//         const parsedUrlObject = {
//           parseTree: normalizedParseTree,
//           // TODO normalizedUrl: urlQueryStringParseTreeToNormalizedURLSearchParams(parseTree),
//         };

//         return parsedUrlObject;
//       } catch (e) {
//         console.log(pegSyntaxErrorToErrorMessage(e, searchParamsToWorkOn.toString()));
//         throw e;
//       }
//     };
//   }

//   return function hrefToNonFlatParsedObject(href: string) {
//     const urlToWorkOn = new URL(href, "https://domain.com");
//     const searchParamsToWorkOn = urlToWorkOn.searchParams;

//     const nonFlatQueryStringParser =
//       hrefToParsedObjectFactoryThis.nonFlatQueryStringParserByPathMap[urlToWorkOn.pathname];
//     try {
//       const parseTree = nonFlatQueryStringParser.parse(searchParamsToWorkOn.toString());

//       // validateQueryParam(
//       //   '_LIMIT',
//       //   limit => limit < (mapping.maxlimit || MAX_LIMIT),
//       //   limit => `Limit of ${limit} is higher than configured max limit of ${mapping.maxlimit}`
//       // );

//       // validateQueryParam(
//       //   '_EXPANSION',
//       //   expansion => ['NONE','FULL','SUMMARY'].includes(expansion),
//       //   expansion => `_EXPAND=${expansion} is not one of 'NONE','FULL','SUMMARY'`,
//       // );

//       const parsedUrlObject = {
//         parseTree,
//         // TODO normalizedUrl: urlQueryStringParseTreeToNormalizedURLSearchParams(parseTree),
//       };

//       return parsedUrlObject;
//     } catch (e) {
//       console.log(pegSyntaxErrorToErrorMessage(e, searchParamsToWorkOn.toString()));
//       throw e;
//     }
//   };
// }

/**
 * @param sriRequest
 * @param recurse if set, return top sriRequest
 * @returns the parent sri request if it exists (otherwise the same request is returned!)
 */
function getParentSriRequest(sriRequest: TSriRequest, recurse = false) {
  return sriRequest.parentSriRequest
    ? recurse
      ? getParentSriRequest(sriRequest.parentSriRequest)
      : sriRequest.parentSriRequest
    : sriRequest;
}

function installEMT(app: Application) {
  app.use(emt.init());
  return emt;
}

function setServerTimingHdr(sriRequest: TSriRequest, property, value) {
  const parentSriRequest = getParentSriRequest(sriRequest);
  if ((parentSriRequest as TSriRequest).serverTiming === undefined) {
    parentSriRequest.serverTiming = {};
  }
  if (parentSriRequest.serverTiming[property] === undefined) {
    parentSriRequest.serverTiming[property] = value;
  } else {
    parentSriRequest.serverTiming[property] += value;
  }
}

function emtReportToServerTiming(req: Request, res: Response, sriRequest: TSriRequest) {
  try {
    const report = emt.calculate(req, res);
    Object.keys(report.timers).forEach((timer) => {
      const duration = report.timers[timer].took;
      if (duration > 0 && timer !== "express-wrapper") {
        setServerTimingHdr(sriRequest, timer, duration);
      }
    });
  } catch (err) {
    error({
      msg: "[emtReportToServerTiming] it does not work anymore",
      error: errorToLogObject(err),
    });
    throw err;
  }
}

function createDebugLogConfigObject(logdebug: TLogDebug | boolean): TResolvedLogDebug {
  if (logdebug === true) {
    // for backwards compability
    console.warn(
      "\n\n\n------------------------------------------------------------------------------------------------------------------\n" +
        "The logdebug parameter has changed format. Before, debug logging was enabled by specifying the boolean value 'true'.\n" +
        "Now you need to provide a string with all the logchannels for which you want to receive debug logging (see the\n" +
        'sri4node documentation for more details ). For now "general,trace,requests,server-timing" is set as sensible default, \n' +
        "but please specify the preferred channels for which logging is requested.\n" +
        "------------------------------------------------------------------------------------------------------------------\n\n\n",
    );
    return {
      channels: new Set(["general", "trace", "requests", "server-timing"]),
      json: false,
    };
  }
  if (logdebug === false) {
    return { channels: new Set(), json: false };
  }
  const tempLogDebug: TResolvedLogDebug = {
    channels: logdebug.channels === "all" ? "all" : new Set(logdebug.channels),
    json: logdebug.json ?? true, // by default, we log in json format (for easier parsing by cloudwatch or other log parsers)
  };
  if (logdebug.statuses) {
    tempLogDebug.statuses = new Set(logdebug.statuses);
  }
  return tempLogDebug;
}

function handleRequestDebugLog(status: number) {
  const reqId = getReqId();
  if (reqId === undefined) {
    // nothing is buffered outside of a request
    return;
  }
  if (
    global.sri4node_configuration.logdebug.statuses &&
    global.sri4node_configuration.logdebug.statuses.has(status)
  ) {
    // the buffer can be missing (for example when statuses got enabled during the request)
    logBuffer[reqId]?.forEach((e) => {
      if (global.sri4node_configuration.logdebug.json) {
        originalConsole.log(e);
      } else {
        console.log(e);
      }
    });
  }
  delete logBuffer[reqId];
}

function urlToTypeAndKey(urlToParse: string) {
  if (typeof urlToParse !== "string") {
    throw new Error(`urlToTypeAndKey requires a string argument instead of ${urlToParse}`);
  }
  const parsedUrl = url.parse(urlToParse);
  const pathName = parsedUrl.pathname?.replace(/\/$/, "");
  const parts = pathName?.split("/") ?? [];
  const type = parts.slice(0, -1).join("/");
  const key = parts[parts.length - 1];

  return { type, key };
}

// 2 functions below are COPIED FROM beveiliging_nodejs --> TODO: remove them there and use the version here

/**
 * Unfortunatly we seems to have generated invalid UUIDs in the past.
 * (we even have uuids with invalid version like /organisations/efeb7119-60e4-8bd7-e040-fd0a059a2c55)
 * Therefore we cannot use a strict uuid checker like the npm module 'uuid-validate' but do we have to be less strict.
 *
 * @param uuid
 * @returns true or false
 */
function isUuid(uuid: string): boolean {
  return uuid.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/) != null;
}

/**
 * @deprecated
 *
 * It is being used nowhere (maybe in some plugin?)
 *
 * Translates an href into an object containing base, id, query, comment
 * example: /things/<guid>?expand=subthings#somehash will become
 * { base: '/things', id: '<guid>', query: 'expand=subthing', comment: 'somehash' }
 * @param u: an href
 * @returns the parsed url
 */
function parseResource(u: string) {
  if (!u) {
    return null;
  }

  const [u1, comment] = u.includes("#") ? u.split("#/") : [u, null];

  if (u1.includes("?")) {
    const splittedUrl = u1.split("?");
    return {
      base: splittedUrl[0],
      id: null,
      query: splittedUrl[1],
      comment,
    };
  }
  const pp = path.parse(u1);
  if (isUuid(pp.name)) {
    return {
      base: pp.dir,
      id: pp.name,
      query: null,
      comment,
    };
  }
  return {
    base: `${pp.dir !== "/" ? pp.dir : ""}/${pp.name}`,
    id: null,
    query: null,
    comment,
  };
}

function errorAsCode(s: string) {
  // return any string as code for REST API error object.
  let ret = s;

  ret = ret.replace(/".*"/, "");

  ret = ret.toLowerCase().trim();
  ret = ret.replace(/[^a-z0-9 ]/gim, "");
  ret = ret.replace(/ /gim, ".");

  return ret;
}

/**
 * Converts the configuration object for sri4node into an array per resource type
 */
function typeToConfig(config: TResourceDefinition[]) {
  return config.reduce((acc, c) => {
    acc[c.type] = c;
    return acc;
  }, {});
}

/**
 * @param type the string used as 'type' in the sriConfig resources
 * @returns the resource definition record from the active sriConfig
 */
function typeToMapping(type: string): TResourceDefinition {
  return typeToConfig(global.sri4node_configuration.resources)[type];
}

function sqlColumnNames(mapping, summary = false) {
  const columnNames = summary
    ? Object.keys(mapping.map).filter(
        (c) =>
          !(
            mapping.map[c].excludeOn !== undefined &&
            mapping.map[c].excludeOn.toLowerCase() === "summary"
          ),
      )
    : Object.keys(mapping.map);

  return `${
    (columnNames.includes("key") ? "" : '"key",') + columnNames.map((c) => `"${c}"`).join(",")
  }, "$$meta.deleted", "$$meta.created", "$$meta.modified", "$$meta.version"`;
}

/**
 * @param row the database row
 * @param resourceMapping the applicable resource definition from the sriConfig object
 * @returns the json object as returned by the api
 */
function transformRowToObject(row: any, resourceMapping: TResourceDefinition) {
  const map = resourceMapping.map || {};
  const element: any = {};
  element.$$meta = {};
  Object.keys(map).forEach((key) => {
    if (map[key].references) {
      const referencedType = map[key].references;
      if (row[key] !== null) {
        element[key] = {
          href: `${referencedType}/${row[key]}`,
        };
      } else {
        element[key] = null;
      }
    } else if (key.startsWith("$$meta.")) {
      element.$$meta[key.split("$$meta.")[1]] = row[key];
    } else {
      element[key] = row[key];
    }

    map[key]?.columnToField?.forEach((f) => f(key, element));
  });

  Object.assign(
    element.$$meta,
    // keep only the properties with a truthy value (as before, so deleted: false is left out)
    Object.fromEntries(
      Object.entries({
        deleted: row["$$meta.deleted"],
        created: row["$$meta.created"],
        modified: row["$$meta.modified"],
      }).filter(([_key, value]) => value),
    ),
  );
  element.$$meta.permalink = `${resourceMapping.type}/${row.key}`;
  element.$$meta.version = row["$$meta.version"];

  return element;
}

/**
 * Function which verifies wether for all properties specified in the sri4node configuration
 * there exists a column in the database.
 * An improvement might be to also check if the types
 * @param sriConfig sri4node configuration object
 * @returns nothing, throw an error in case something is wrong
 */

function checkSriConfigWithDb(
  sriConfig: TResolvedSriConfig,
  informationSchema: TInformationSchema,
) {
  sriConfig.resources.forEach((resourceMapping) => {
    const map = resourceMapping.map || {};
    Object.keys(map).forEach((key) => {
      if (informationSchema[resourceMapping.type][key] === undefined) {
        const dbFields = Object.keys(informationSchema[resourceMapping.type]).sort();
        const caseInsensitiveIndex = dbFields
          .map((c) => c.toLowerCase())
          .indexOf(key.toLowerCase());
        if (caseInsensitiveIndex >= 0) {
          error(
            `[CONFIGURATION PROBLEM] No database column found for property '${key}' as specified in sriConfig of resource '${resourceMapping.type}'. It is probably a case mismatch because we did find a column named '${dbFields[caseInsensitiveIndex]}'instead.`,
          );
        } else {
          error(
            `[CONFIGURATION PROBLEM] No database column found for property '${key}' as specified in sriConfig of resource '${
              resourceMapping.type
            }'. All available column names are ${dbFields.join(", ")}`,
          );
        }
        throw new Error("mismatch.between.sri.config.and.database");
      }
    });
  });
}

/**
 * @param obj the api object
 * @param resourceMapping the applicable resource definition from the sriConfig object
 * @param isNewResource boolean indicating that the resource doesn't exist yet
 * @returns a row to be saved on the database
 */
function transformObjectToRow(
  obj: Record<string, any>,
  resourceMapping: TResourceDefinition,
  isNewResource: boolean,
) {
  const map = resourceMapping.map || {};
  const row = {};
  Object.keys(map).forEach((key) => {
    if (map[key].references && obj[key] !== undefined) {
      const permalink = obj[key].href;
      if (!permalink) {
        throw new SriError({
          status: 409,
          errors: [
            {
              code: "no.href.inside.reference",
              msg: `No href found inside reference ${key}`,
            },
          ],
        });
      }
      const expectedType = map[key].references;
      const { type: refType, key: refKey } = urlToTypeAndKey(permalink);
      if (refType === expectedType) {
        row[key] = refKey;
      } else {
        const msg = `Faulty reference detected [${permalink}], detected [${refType}] expected [${expectedType}].`;
        debug("error", msg);
        throw new SriError({
          status: 409,
          errors: [{ code: "faulty.reference", msg }],
        });
      }
    } else if (obj[key] !== undefined) {
      row[key] = obj[key];
    } else {
      // explicitly set missing properties to null (https://github.com/katholiek-onderwijs-vlaanderen/sri4node/issues/118)
      row[key] = null;
    }

    if (map[key].fieldToColumn) {
      map[key].fieldToColumn.forEach((f) => f(key, row, isNewResource));
    }

    const fieldTypeDb =
      global.sri4node_configuration.informationSchema[resourceMapping.type][key].type;
    if (fieldTypeDb === "jsonb") {
      if (row[key] !== null) {
        // do not stringify null, it ends up in the db as 'null'
        row[key] = JSON.stringify(row[key]);
      }
    }
  });

  return row;
}

/**
 * Here we initalize the instance of the pgPromise LIBRARY.
 *
 * For some reason, setting the default schema is done on the library level
 * instead of the connection level...
 *
 * @param pgpInitOptions
 * @param extraOptions
 */
async function pgInit(
  pgpInitOptions: IInitOptions = {},
  extraOptions: {
    schema?: pgPromise.ValidSchema | ((dc: any) => pgPromise.ValidSchema) | undefined;
    connectionInitSql?: string;
    monitor: boolean;
  },
) {
  const pgpInitOptionsUpdated: IInitOptions = {
    schema: extraOptions.schema,
    ...pgpInitOptions,
    connect:
      extraOptions.connectionInitSql === undefined
        ? pgpInitOptions.connect
        : ({ client, dc, useCount }) => {
            if (useCount === 0) {
              client.query(extraOptions.connectionInitSql);
            }
            if (pgpInitOptions.connect) {
              pgpInitOptions.connect({ client, dc, useCount });
            }
          },
  };

  pgp = pgPromise(pgpInitOptionsUpdated);

  // const pgMonitor = process.env.PGP_MONITOR === 'true' || (global.sri4node_configuration && global.sri4node_configuration.pgMonitor===true);
  if (extraOptions.monitor) {
    monitor.attach(pgpInitOptionsUpdated);
  }

  // The node pg library assumes by default that values of type 'timestamp without time zone' are in local time.
  //   (a deliberate choice, see https://github.com/brianc/node-postgres/issues/429)
  // In the case of sri4node storing in UTC makes more sense as input data arrives in UTC format. Therefore we
  // override the pg handler for type 'timestamp without time zone' with one that appends a 'Z' before conversion
  // to a JS Date object to indicate UTC.
  if (pgp) {
    pgp.pg.types.setTypeParser(1114, (s) => new Date(`${s}Z`));

    pgp.pg.types.setTypeParser(1184, (s) => {
      const match = s.match(/\.\d\d\d(\d{0,3})\+/);
      let microseconds = "";
      if (match !== null) {
        microseconds = match[1];
      }

      const isoWithoutMicroseconds = new Date(s).toISOString();
      const isoWithMicroseconds = `${
        isoWithoutMicroseconds.substring(0, isoWithoutMicroseconds.length - 1) + microseconds
      }Z`;
      return isoWithMicroseconds;
    });

    pgp.pg.types.setTypeParser(20, BigInt);
    pgp.pg.types.setTypeParser(1700, (val) => parseFloat(val));
    (BigInt.prototype as any).toJSON = function () {
      return this.toString();
    };
  } else {
    throw "pgPromise not initialized!";
  }
}

/**
 * The mechanism to know how to connect to the DB used to be messy,
 * with one config property called defaultdatabaseurl,
 * next to another mechanism that read the databaseurl from the environment variables
 * but the only way to pass a schema being through environment variables.
 *
 * We want a single mechanism to configure sri4node, and that is through a json-object.
 *
 * Also: sri4node only supported a connection string, whereas the underlying node-postgres
 * library also supports a connection object.
 *
 * So the new mechanism will simply pass the section about the database from the config-object
 * (maybe filling in a few defaults where properties are missing) to the pg library.
 * This way we not only support a connection string but also other ways of connecting to the database.
 *
 * What about schema? Shouldn't that simply be running 'set search_path=...'
 * on any new connection before handing it over to someone to use it?
 *
 * @param sriConfig sriConfig object
 * @returns {pgPromise.IDatabase} the database connection
 */
async function pgConnect(sri4nodeConfig: TSriConfig) {
  // FIRST INITIALIZE THE LIBRARY IF IT HASN'T BEEN INITIALIZED BEFORE
  if (!pgp) {
    const extraOptions = {
      schema: sri4nodeConfig.databaseConnectionParameters.schema,
      monitor: sri4nodeConfig.enablePgMonitor === true,
      connectionInitSql: sri4nodeConfig.databaseConnectionParameters.connectionInitSql,
    };
    pgInit(sri4nodeConfig.databaseLibraryInitOptions, extraOptions);
  }

  // this should ideally be be a simple clone of sri4nodeConfig.databaseConnectionParameters but
  // there is a bit of messing about going on afterwards to turn it into the actual connection object
  const cn: IExtendedDatabaseConnectionParameters = {
    // first some defaults, but override them with whatever is in the config
    max: 16,
    connectionTimeoutMillis: 2_000, // 2 seconds
    idleTimeoutMillis: 14_400_000, // 4 hours
    ...sri4nodeConfig.databaseConnectionParameters,
  };

  debug(
    "general",
    `Using database connection object : [${JSON.stringify(maskDatabaseConnectionParameters(cn))}]`,
  );

  return pgp(cn);
}

/**
 * Returns a copy of the database connection parameters that is safe to log:
 * the password (both the property and the one inside the connection string) is masked.
 *
 * @param cn the database connection parameters
 * @returns a copy of cn without the password
 */
function maskDatabaseConnectionParameters(
  cn: IExtendedDatabaseConnectionParameters,
): IExtendedDatabaseConnectionParameters {
  const masked = { ...cn };
  if (masked.password !== undefined) {
    masked.password = "***";
  }
  if (typeof masked.connectionString === "string") {
    masked.connectionString = maskConnectionString(masked.connectionString);
  }
  return masked;
}

/**
 * Parse the connection string as an url (like pg does) instead of using regexes, so things like
 * an '@' inside the password or an url-encoded 'password' parameter name are handled correctly.
 *
 * @param connectionString
 * @returns the connection string with the password (in the url and in the parameters) masked,
 *  or completely masked if it can not be parsed
 */
function maskConnectionString(connectionString: string): string {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return "***";
  }
  if (url.password !== "") {
    url.password = "***";
  }
  [...url.searchParams.keys()]
    .filter((key) => /password/i.test(key))
    .forEach((key) => url.searchParams.set(key, "***"));
  return url.toString();
}

/**
 * @type {{ name: string, text: string }} details
 * @returns a prepared statement that can be used with tx.any() or similar functions
 */
function createPreparedStatement(details: pgPromise.IPreparedStatement | undefined) {
  return new pgp.PreparedStatement(details);
}

// Q wrapper for executing SQL statement on a node-postgres client.
//
// Instead the db object is a node-postgres Query config object.
// See : https://github.com/brianc/node-postgres/wiki/Client#method-query-prepared.
//
// name : the name for caching as prepared statement, if desired.
// text : The SQL statement, use $1,$2, etc.. for adding parameters.
// values : An array of java values to be inserted in $1,$2, etc..
//
// It returns a Q promise to allow chaining, error handling, etc.. in Q-style.
async function pgExec(db: pgPromise.IDatabase<unknown, IClient>, query, sriRequest?: TSriRequest) {
  const { sql, values } = query.toParameterizedSql();

  debug("sql", () => pgp?.as.format(sql, values));

  const hrstart = process.hrtime();
  const result = await db.query(sql, values);
  const hrElapsed = process.hrtime(hrstart);
  if (sriRequest) {
    setServerTimingHdr(sriRequest, "db", hrtimeToMilliseconds(hrElapsed));
  }

  return result;
}

async function pgResult(
  db: pgPromise.IDatabase<unknown, IClient>,
  query,
  sriRequest?: TSriRequest,
) {
  const { sql, values } = query.toParameterizedSql();

  debug("sql", () => pgp?.as.format(sql, values));

  const hrstart = process.hrtime();
  const result = await db.result(sql, values);
  const hrElapsed = process.hrtime(hrstart);
  if (sriRequest) {
    setServerTimingHdr(sriRequest, "db", hrtimeToMilliseconds(hrElapsed));
  }

  return result;
}

async function startTransaction(
  db: pgPromise.IDatabase<unknown, IClient>,
  mode = new pgp.txMode.TransactionMode(),
) {
  debug("db", "++ Starting database transaction.");

  const eventEmitter = new EventEmitter();

  const txWrapper = async (emitter: EventEmitter) => {
    // This wrapper run async without being awaited. This has some consequences:
    //   * errors are not passed the usual way, but via the 'tDone' event
    //   * debug() does not log the correct reqId
    try {
      await db.tx({ mode }, async (tx) => {
        emitter.emit("txEvent", tx);
        const how = await pEvent(emitter, "terminate");
        if (how === "reject") {
          throw "txRejected";
        }
      });
      emitter.emit("txDone");
    } catch (err) {
      // 'txRejected' as err is expected behaviour in case rejectTx is called
      //
      // Other possible "expected" error is the error which occurs after a db
      // connection error (which already resulted in error for the current
      // request). In that case the transaction rollback also generates
      // an error, which we will ignore (unfortunatly pg-promise does nog use
      // an error code so we need to check on the error message).
      if (
        err === "txRejected" ||
        (err.message === "Client has encountered a connection error and is not queryable" &&
          err.query === "rollback")
      ) {
        emitter.emit("txDone");
      } else {
        emitter.emit("txDone", err);
      }
    }
  };

  try {
    const tx: pgPromise.ITask<any> = await new Promise((resolve, reject) => {
      let resolved = false;
      eventEmitter.on("txEvent", (tx) => {
        resolve(tx);
        resolved = true;
      });
      eventEmitter.on("txDone", (err) => {
        if (!resolved) {
          error({
            msg: "Database transaction ended with an error.",
            error: errorToLogObject(err),
          });
          reject(err);
        }
      });
      txWrapper(eventEmitter);
    });
    debug("db", "Got db tx object.");

    await tx.none("SET CONSTRAINTS ALL DEFERRED;");

    const terminateTx = (how) => async () => {
      if (how !== "reject") {
        await tx.none("SET CONSTRAINTS ALL IMMEDIATE;");
      }
      eventEmitter.emit("terminate", how);
      const res = await pEvent(eventEmitter, "txDone");
      if (res !== undefined) {
        throw res;
      }
    };

    return {
      tx,
      resolveTx: terminateTx("resolve"),
      rejectTx: terminateTx("reject"),
    };
  } catch (err) {
    error({
      msg: "Could not start database transaction.",
      error: errorToLogObject(err),
    });
    throw new SriError({
      status: 503,
      errors: [
        {
          code: "too.busy",
          msg: "The request could not be processed as the database is too busy right now. Try again later.",
        },
      ],
    });
  }
}

async function startTask(db: pgPromise.IDatabase<unknown, IClient>) {
  debug("db", "++ Starting database task.");

  let taskResolve: (() => void) | undefined;

  try {
    const taskPromise = new Promise<{ t: pgPromise.ITask<unknown>; endTask: () => Promise<void> }>(
      (resolve, reject) => {
        db.task(async (t) => {
          debug("db", "Got db t object.");

          const endTask = async () => {
            debug("db", "++ Terminating database task.");
            if (taskResolve) {
              taskResolve();
            }
          };

          resolve({ t, endTask });

          // Wait until endTask is called
          await new Promise<void>((resolveTask) => {
            taskResolve = resolveTask;
          });

          debug("db", "db task done.");
        }).catch(reject);
      },
    );

    return await taskPromise;
  } catch (err) {
    error({
      msg: "Could not start database task.",
      error: errorToLogObject(err),
    });
    throw new SriError({
      status: 503,
      errors: [
        {
          code: "too.busy",
          msg: "The request could not be processed as the database is too busy right now. Try again later.",
        },
      ],
    });
  }
}

async function installVersionIncTriggerOnTable(
  db: pgPromise.IDatabase<unknown, IClient>,
  tableName: string,
  schemaName?: string,
) {
  // 2023-09: at a certain point we added the schemaname to the triggername which causes problems when
  // copying a database to another schema (trigger gets created twice), so we'll use the
  const tgNameToBeDropped = `vsko_resource_version_trigger_${
    schemaName !== undefined ? schemaName : ""
  }_${tableName}`;
  const tgname = `vsko_resource_version_trigger_${tableName}`;

  // we should respect the search_path I guess instead of assuming 'public', but for now...
  const schemaNameOrPublic = schemaName !== undefined ? schemaName : "public";

  const plpgsql = `
    DO $___$
    BEGIN
      -- 1. add column '$$meta.version' if not yet present
      IF NOT EXISTS (
        SELECT column_name
        FROM information_schema.columns
        WHERE table_name = '${tableName}'
          AND column_name = '$$meta.version'
          AND table_schema = '${schemaNameOrPublic}'
          -- ${schemaName !== undefined ? `AND table_schema = '${schemaName}'` : ""}
      ) THEN
        ALTER TABLE "${schemaNameOrPublic}"."${tableName}" ADD "$$meta.version" integer DEFAULT 0;
      END IF;

      -- 2. create func vsko_resource_version_inc_function if not yet present
      IF NOT EXISTS (SELECT proname from pg_proc p INNER JOIN pg_namespace ns ON (p.pronamespace = ns.oid)
                      WHERE proname = 'vsko_resource_version_inc_function'
                        AND nspname = '${schemaNameOrPublic}'
                    ) THEN
        CREATE FUNCTION "${schemaNameOrPublic}".vsko_resource_version_inc_function() RETURNS TRIGGER AS '
        BEGIN
          NEW."$$meta.version" := OLD."$$meta.version" + 1;
          RETURN NEW;
        END' LANGUAGE 'plpgsql';
      END IF;

      -- 3. drop old triggers if they exist
      DROP TRIGGER IF EXISTS "${tgNameToBeDropped}" on "${schemaNameOrPublic}"."${tableName}";

      -- 4. create trigger 'vsko_resource_version_trigger_${tableName}' if not yet present
      IF NOT EXISTS (
          SELECT 1 FROM information_schema.triggers
          WHERE trigger_name = '${tgname}'
	          AND trigger_schema = '${schemaNameOrPublic}'
            AND event_object_table = '${tableName}'
          -- OBSOLETE (does not check for schema and tablenam): SELECT 1 FROM pg_trigger WHERE tgname = '${tgname}'
        ) THEN
          CREATE TRIGGER ${tgname} BEFORE UPDATE ON "${schemaNameOrPublic}"."${tableName}"
          FOR EACH ROW EXECUTE PROCEDURE "${schemaNameOrPublic}".vsko_resource_version_inc_function();
      END IF;
    END
    $___$
    LANGUAGE 'plpgsql';
  `;
  await db.query(plpgsql);
}

async function getCountResult(tx, countquery, sriRequest) {
  const [{ count }] = await pgExec(tx, countquery, sriRequest);
  return parseInt(count, 10);
}

/**
 * Given a single resource definition from sriConfig.resources
 * returns the corresponding database table.
 * @param mapping
 * @returns the correponding database table name
 */
function tableFromMapping(mapping: TResourceDefinition) {
  const typeParts = mapping.type.split("/");
  return mapping.table || typeParts[typeParts.length - 1];
}

function isEqualSriObject(obj1, obj2, mapping) {
  const relevantProperties = Object.keys(mapping.map);

  function customizer(val, key) {
    if (findPropertyInJsonSchema(mapping.schema, key)?.format === "date-time") {
      return new Date(val).getTime();
    }

    if (
      global.sri4node_configuration.informationSchema[mapping.type][key] &&
      global.sri4node_configuration.informationSchema[mapping.type][key].type === "bigint"
    ) {
      return BigInt(val);
    }
  }

  const relevantPart = (obj) =>
    Object.fromEntries(
      Object.entries(obj).filter(
        ([key, val]) => val !== null && val !== undefined && relevantProperties.includes(key),
      ),
    );
  const o1 = deepClone(relevantPart(obj1), customizer);
  const o2 = deepClone(relevantPart(obj2), customizer);

  return isDeepEqual(o1, o2);
}

function settleResultsToSriResults(results) {
  return results.map((res) => {
    if (res.isFulfilled) {
      return res.value;
    }
    const err = res.reason;
    if (err instanceof SriError || err?.__proto__?.constructor?.name === "SriError") {
      return err;
    }
    error({
      msg: "Unexpected error while settling results.",
      error: errorToLogObject(err),
    });
    return new SriError({
      status: 500,
      errors: [
        {
          code: "internal.server.error",
          msg: `Internal Server Error.`,
        },
      ],
    });
  });
}

function createReadableStream(objectMode = true) {
  const s = new Readable({ objectMode });
  s._read = function () {
    // Do nothing
  };
  return s;
}

function getParentSriRequestFromRequestMap(
  sriRequestMap: Map<string, TSriRequest>,
  recurse = false,
) {
  // do not copy the whole map into an array just to get the first element (expensive for big batches)
  const sriRequest = sriRequestMap.values().next().value as TSriRequest;
  return getParentSriRequest(sriRequest, recurse);
}

function getPgp() {
  return pgp;
}

/**
 * This function will generate a new SriRequest object, based on some parameters.
 * Since the SriRequest is some kind of 'abstraction' over the express request,
 * which was introduced in order to be able to reuse the same code for operations
 * that would run from inside a batch request for example, this method will be called
 * from multiple places: once when a regular api request gets initated, but in case of
 * a batch, also once per every 'inner request' inside that batch.
 * There is also the possibility for plugins for example to do something like a
 * 'regular API request' but from within an already running request (imagine one update
 * would also trigger an update on another resource) but withint the same transaction.
 *
 * All these different use-cases produce different SriRequest objects, and need different input,
 * but I wanted to bring everything together in 1 function to make it easier to have an overview +
 * to make it easier to manage the stuff that is the same regardless of the mechanism.
 *
 * @param {object} expressRequest: needed for creating a basic SriRequest object
 * @param {object} expressResponse: needed for creating a basic SriRequest object
 *                  (if streaming mode = true)
 * @param {object} config: needed for creating a basic SriRequest object, of the form
 *                 { isBatchRequest: boolean, readOnly: boolean,
 *                   mapping: <single element from sri4node config 'mappings' section>}
 * @param {object} batchHandlerAndParams: an object as returned by batch/matchHref of the form
 *                 { path, routeParams, queryParams,
 *                   handler: [path, verb, func, config, mapping, streaming, readOnly, isBatch] }
 * @param {TSriRequest} parentSriRequest: needed when inside a batch or when called as
 *                     sri4node_internal_interface
 * @param {BatchElement} batchElement: needed when creating a 'virtual' SriRequest that represents
 *                       1 request from inside a batch
 *
 * @returns {TSriRequest}
 */
function generateSriRequest(
  expressRequest: Express.Request | undefined = undefined,
  expressResponse: Express.Response | any | undefined = undefined,
  basicConfig:
    | {
        isBatchRequest: boolean;
        isStreamingRequest: boolean;
        readOnly: boolean;
        mapping?: TResourceDefinition;
        dbT: any;
      }
    | undefined = undefined,
  batchHandlerAndParams: any = undefined,
  parentSriRequest: TSriRequest | undefined = undefined,
  batchElement: any = undefined,
  internalSriRequest:
    Omit<TInternalSriRequest, "protocol" | "serverTiming"> | undefined = undefined,
): TSriRequest {
  const baseSriRequest: TSriRequest = {
    id: uuidv4(),
    logDebug: debug, // (ch, message) => debug(requestId, ch, message)
    logError: error,
    SriError,
    // context: {},
    parentSriRequest: parentSriRequest || internalSriRequest?.parentSriRequest,

    path: "",
    query: {},
    params: {},
    sriType: undefined,
    isBatchRequest: undefined,
    readOnly: undefined,

    originalUrl: undefined,
    httpMethod: undefined,
    headers: {},
    body: undefined,
    dbT: basicConfig?.dbT || internalSriRequest?.dbT || parentSriRequest?.dbT,
    inStream: new stream.Readable(),
    outStream: new stream.Writable(),
    setHeader: undefined,
    setStatus: undefined,
    streamStarted: undefined,

    protocol: undefined,
    isBatchPart: undefined,

    /**
     * serverTiming is an object used to accumulate timing data which is passed to the client in the response
     * as Server-Timing header (see https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Server-Timing).
     */
    serverTiming: {},
    /**
     * userData is an object which can be used by applications using sri4node to store information associated with
     * a request. It is initialized as an empty object.
     */
    userData: {},
  };

  if (internalSriRequest && !batchElement) {
    // internal interface
    // const batchHandlerAndParams = batch.matchHref(parentSriRequest.href, parentSriRequest.verb);

    return {
      ...baseSriRequest,

      // parentSriRequest: parentSriRequest,

      originalUrl: internalSriRequest.href,

      path: batchHandlerAndParams.path,
      query: batchHandlerAndParams.queryParams,
      params: batchHandlerAndParams.routeParams,

      sriType: batchHandlerAndParams.handler.mapping.type,
      isBatchRequest: batchHandlerAndParams.handler.isBatch,
      readOnly: batchHandlerAndParams.handler.readOnly,

      httpMethod: internalSriRequest.verb,
      headers: internalSriRequest.headers ? internalSriRequest.headers : {},
      body: internalSriRequest.body,
      dbT: internalSriRequest.dbT,
      inStream: internalSriRequest.inStream,
      outStream: internalSriRequest.outStream,
      setHeader: internalSriRequest.setHeader,
      setStatus: internalSriRequest.setStatus,
      streamStarted: internalSriRequest.streamStarted,

      protocol: "_internal_",
      isBatchPart: false,

      parentSriRequest: internalSriRequest.parentSriRequest,
    };
  }
  if (parentSriRequest && batchElement) {
    // batch item
    // const batchHandlerAndParams = batchElement.match;

    return {
      ...parentSriRequest,
      ...baseSriRequest,

      dbT: parentSriRequest.dbT,

      originalUrl: batchElement.href,

      path: batchHandlerAndParams.path,
      query: batchHandlerAndParams.queryParams,
      params: batchHandlerAndParams.routeParams,
      httpMethod: batchElement.verb,

      body:
        batchElement.body == null
          ? null
          : typeof batchElement.body === "object"
            ? batchElement.body
            : JSON.parse(batchElement.body),
      sriType: batchHandlerAndParams.handler.mapping.type,
      isBatchPart: true,
    };
  }
  if (expressRequest) {
    // a 'normal' request
    const generatedSriRequest: TSriRequest = {
      ...baseSriRequest,

      path: expressRequest.path,
      originalUrl: expressRequest.originalUrl,
      query: expressRequest.query as Record<string, string>,
      params: expressRequest.params,
      httpMethod: expressRequest.method as THttpMethod,

      headers: expressRequest.headers,
      protocol: expressRequest.protocol,
      body: expressRequest.body,
      isBatchPart: false,
      isBatchRequest: basicConfig?.isBatchRequest,
      readOnly: basicConfig?.readOnly,

      // the batch code will set sriType for batch elements
      sriType: !basicConfig?.isBatchRequest ? basicConfig?.mapping?.type : undefined,
    };

    // adding sriRequest.dbT should still be done in code after this function
    // because for the normal case it is asynchronous, and I wanted to keep
    // this function synchronous as long as possible
    // ======================================================================

    if (basicConfig?.isStreamingRequest) {
      if (!expressResponse) {
        throw Error(
          "[generateSriRequest] basicConfig.isStreamingRequest is true, but expressResponse argument is missing",
        );
      }
      // use passthrough streams to avoid passing req and resp in sriRequest
      const inStream = new stream.PassThrough({
        allowHalfOpen: false,
        emitClose: true,
      });
      const outStream = new stream.PassThrough({
        allowHalfOpen: false,
        emitClose: true,
      });
      generatedSriRequest.inStream = expressRequest.pipe(inStream);
      // An abort can happen before the streaming handler has attached its listeners
      // (for example while transformRequest or beforeStreamingHandler is awaited).
      // Without a listener the 'error' event would crash the process. The error itself
      // is not lost: it stays available via inStream.errored / inStream.destroyed, and
      // stream.finished() / stream.pipeline() report it to late consumers.
      inStream.on("error", (err) => {
        debug("requests", `streaming request input failed: ${err.message}`);
      });
      // pipe() does not propagate a client abort: destroy inStream explicitly so
      // consumers get an 'error' instead of waiting forever for 'end'
      expressRequest.on("close", () => {
        if (!expressRequest.complete && !inStream.destroyed) {
          // mark the request as cancelled before failing inStream
          generatedSriRequest.reqCancelled = true;
          // the marked error lets sri4node tell THIS failure apart from unrelated errors
          inStream.destroy(createClientAbortError());
        }
      });
      generatedSriRequest.outStream = outStream.pipe(expressResponse);
      generatedSriRequest.setHeader = (k, v) => expressResponse.set(k, v);
      generatedSriRequest.setStatus = (s) => expressResponse.status(s);
      generatedSriRequest.streamStarted = () => expressResponse.headersSent;
    }
    return generatedSriRequest;
  }

  if (parentSriRequest && !batchElement) {
    // internal interface
    // const batchHandlerAndParams = batch.matchHref(parentSriRequest.href, parentSriRequest.verb);

    return {
      ...baseSriRequest,

      originalUrl: parentSriRequest.href,

      path: batchHandlerAndParams.path,
      query: batchHandlerAndParams.queryParams,
      params: batchHandlerAndParams.routeParams,

      sriType: batchHandlerAndParams.handler.mapping.type,
      isBatchRequest: batchHandlerAndParams.handler.isBatch,
      readOnly: batchHandlerAndParams.handler.readOnly,

      httpMethod: parentSriRequest.verb,
      headers: parentSriRequest.headers ? parentSriRequest.headers : {},
      body: parentSriRequest.body,
      dbT: parentSriRequest.dbT,
      inStream: parentSriRequest.inStream,
      outStream: parentSriRequest.outStream,
      setHeader: parentSriRequest.setHeader,
      setStatus: parentSriRequest.setStatus,
      streamStarted: parentSriRequest.streamStarted,

      protocol: "_internal_",
      isBatchPart: false,

      parentSriRequest: parentSriRequest.parentSriRequest, // ??? || parentSriRequest,
    };
  }
  if (parentSriRequest && batchElement) {
    // batch item
    // const batchHandlerAndParams = batchElement.match;

    return {
      ...parentSriRequest,
      ...baseSriRequest,

      originalUrl: batchElement.href,

      path: batchHandlerAndParams.path,
      query: batchHandlerAndParams.queryParams,
      params: batchHandlerAndParams.routeParams,
      httpMethod: batchElement.verb,

      body:
        batchElement.body == null
          ? null
          : typeof batchElement.body === "object"
            ? batchElement.body
            : JSON.parse(batchElement.body),
      sriType: batchHandlerAndParams.handler.mapping.type,
      isBatchPart: true,
    };
  }

  throw Error(
    "[generateSriRequest] Unable to generate an SriRequest based on the given combination of parameters",
  );
}

/**
 * This is a recursive function that can find a property definition in a json schema definition.
 * This will also work when you have oneOf or anyOf sections in your schema definition.
 *
 * @param schema
 * @param propertyName
 * @returns the part of the json schema where the requested property is defined or null
 *  if the property is not found
 */
function findPropertyInJsonSchema(schema: JSONSchema4, propertyName: string) {
  if (schema?.properties?.[propertyName]) {
    return schema.properties[propertyName];
  }

  const subSchemas = schema.anyOf || schema.allOf || schema.oneOf;
  if (subSchemas) {
    for (const subSchema of subSchemas) {
      const found = findPropertyInJsonSchema(subSchema, propertyName);
      if (found) {
        return found;
      }
    }
  }

  return null;
}

export {
  hrtimeToMilliseconds,
  isLogChannelEnabled,
  debugAnyChannelAllowed,
  debug,
  error,
  errorToLogObject,
  // sortUrlQueryParamParseTree,
  // hrefToParsedObjectFactory,
  getParentSriRequest,
  installEMT,
  setServerTimingHdr,
  emtReportToServerTiming,
  createDebugLogConfigObject,
  handleRequestDebugLog,
  urlToTypeAndKey,
  isUuid,
  parseResource,
  errorAsCode,
  typeToConfig,
  typeToMapping,
  sqlColumnNames,
  transformObjectToRow,
  transformRowToObject,
  pgInit,
  pgConnect,
  maskDatabaseConnectionParameters,
  pgExec,
  pgResult,
  createPreparedStatement,
  startTransaction,
  startTask,
  installVersionIncTriggerOnTable,
  getCountResult,
  tableFromMapping,
  isEqualSriObject,
  settleResultsToSriResults,
  createReadableStream,
  getParentSriRequestFromRequestMap,
  getPgp,
  generateSriRequest,
  checkSriConfigWithDb,
  findPropertyInJsonSchema,
  clientAbortedSriError,
  normalizeClientAbortError,
  isClientAbortError,
  createClientAbortError,
};
