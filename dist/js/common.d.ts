import Express, { Application, Request, Response } from "express";
import pgPromise, { IInitOptions } from "pg-promise";
import stream from "stream";
import { TResourceDefinition, TSriConfig, TSriRequest, IExtendedDatabaseConnectionParameters, TDebugChannel, TInternalSriRequest, TDebugLogFunction, TErrorLogFunction, SriError, TLogDebug, TInformationSchema, TResolvedLogDebug, TResolvedSriConfig } from "./typeDefinitions";
import * as emt from "./express-middleware-timer";
import { JSONSchema4 } from "json-schema";
import { IClient } from "pg-promise/typescript/pg-subset";
/** The error inStream is destroyed with when the client really aborted the request. */
declare function createClientAbortError(): Error;
/**
 * True if err is the marked client-abort error, or wraps it via `cause`
 * (a hook may rethrow with `new Error("...", { cause })`).
 */
declare function isClientAbortError(err: unknown): boolean;
/**
 * A client abort is not a server error: 499 (nginx convention 'client closed request').
 */
declare function clientAbortedSriError(): SriError;
/**
 * Converts ONLY the failure caused by the client abort itself into an SriError 499.
 * Every other error (database, application, parser, any SriError) is returned unchanged,
 * even when the client has disconnected, so its diagnostics reach the logs and errorHandler.
 *
 * sriRequest is kept in the signature for compatibility with existing callers.
 */
declare function normalizeClientAbortError(err: any, _sriRequest?: TSriRequest): any;
/**
 * Base class for every error that is being thrown throughout the lifetime of an sri request
 */
/**
 * process.hrtime() method can be used to measure execution time, but returns an array
 *
 * @param {Array<Integer>} hrtime tuple [seconds, nanoseconds]
 * @returns the input translated to milliseconds
 */
declare function hrtimeToMilliseconds([seconds, nanoseconds]: [number, number]): number;
declare const isLogChannelEnabled: (channel: TDebugChannel | "all") => boolean;
declare function errorToLogObject(err: unknown, seen?: WeakSet<object>): unknown;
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
declare const debugAnyChannelAllowed: TDebugLogFunction;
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
declare const debug: TDebugLogFunction;
declare const error: TErrorLogFunction;
/**
 * @param sriRequest
 * @param recurse if set, return top sriRequest
 * @returns the parent sri request if it exists (otherwise the same request is returned!)
 */
declare function getParentSriRequest(sriRequest: TSriRequest, recurse?: boolean): any;
declare function installEMT(app: Application): typeof emt;
declare function setServerTimingHdr(sriRequest: TSriRequest, property: any, value: any): void;
declare function emtReportToServerTiming(req: Request, res: Response, sriRequest: TSriRequest): void;
declare function createDebugLogConfigObject(logdebug: TLogDebug | boolean): TResolvedLogDebug;
declare function handleRequestDebugLog(status: number): void;
declare function urlToTypeAndKey(urlToParse: string): {
    type: any;
    key: any;
};
/**
 * Unfortunatly we seems to have generated invalid UUIDs in the past.
 * (we even have uuids with invalid version like /organisations/efeb7119-60e4-8bd7-e040-fd0a059a2c55)
 * Therefore we cannot use a strict uuid checker like the npm module 'uuid-validate' but do we have to be less strict.
 *
 * @param uuid
 * @returns true or false
 */
declare function isUuid(uuid: string): boolean;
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
declare function parseResource(u: string): {
    base: string;
    id: null;
    query: string;
    comment: string | null;
} | {
    base: string;
    id: string;
    query: null;
    comment: string | null;
} | {
    base: string;
    id: null;
    query: null;
    comment: string | null;
} | null;
declare function errorAsCode(s: string): string;
/**
 * Converts the configuration object for sri4node into an array per resource type
 */
declare function typeToConfig(config: TResourceDefinition[]): {};
/**
 * @param type the string used as 'type' in the sriConfig resources
 * @returns the resource definition record from the active sriConfig
 */
declare function typeToMapping(type: string): TResourceDefinition;
declare function sqlColumnNames(mapping: any, summary?: boolean): string;
/**
 * @param row the database row
 * @param resourceMapping the applicable resource definition from the sriConfig object
 * @returns the json object as returned by the api
 */
declare function transformRowToObject(row: any, resourceMapping: TResourceDefinition): any;
/**
 * Function which verifies wether for all properties specified in the sri4node configuration
 * there exists a column in the database.
 * An improvement might be to also check if the types
 * @param sriConfig sri4node configuration object
 * @returns nothing, throw an error in case something is wrong
 */
declare function checkSriConfigWithDb(sriConfig: TResolvedSriConfig, informationSchema: TInformationSchema): void;
/**
 * @param obj the api object
 * @param resourceMapping the applicable resource definition from the sriConfig object
 * @param isNewResource boolean indicating that the resource doesn't exist yet
 * @returns a row to be saved on the database
 */
declare function transformObjectToRow(obj: Record<string, any>, resourceMapping: TResourceDefinition, isNewResource: boolean): {};
/**
 * Here we initalize the instance of the pgPromise LIBRARY.
 *
 * For some reason, setting the default schema is done on the library level
 * instead of the connection level...
 *
 * @param pgpInitOptions
 * @param extraOptions
 */
declare function pgInit(pgpInitOptions: IInitOptions | undefined, extraOptions: {
    schema?: pgPromise.ValidSchema | ((dc: any) => pgPromise.ValidSchema) | undefined;
    connectionInitSql?: string;
    monitor: boolean;
}): Promise<void>;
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
declare function pgConnect(sri4nodeConfig: TSriConfig): Promise<pgPromise.IDatabase<{}, IClient>>;
/**
 * Returns a copy of the database connection parameters that is safe to log:
 * the password (both the property and the one inside the connection string) is masked.
 *
 * @param cn the database connection parameters
 * @returns a copy of cn without the password
 */
declare function maskDatabaseConnectionParameters(cn: IExtendedDatabaseConnectionParameters): IExtendedDatabaseConnectionParameters;
/**
 * @type {{ name: string, text: string }} details
 * @returns a prepared statement that can be used with tx.any() or similar functions
 */
declare function createPreparedStatement(details: pgPromise.IPreparedStatement | undefined): pgPromise.PreparedStatement;
declare function pgExec(db: pgPromise.IDatabase<unknown, IClient>, query: any, sriRequest?: TSriRequest): Promise<any>;
declare function pgResult(db: pgPromise.IDatabase<unknown, IClient>, query: any, sriRequest?: TSriRequest): Promise<pgPromise.IResultExt<unknown>>;
declare function startTransaction(db: pgPromise.IDatabase<unknown, IClient>, mode?: {
    begin(cap?: boolean): string;
}): Promise<{
    tx: pgPromise.ITask<any>;
    resolveTx: () => Promise<void>;
    rejectTx: () => Promise<void>;
}>;
declare function startTask(db: pgPromise.IDatabase<unknown, IClient>): Promise<{
    t: pgPromise.ITask<unknown>;
    endTask: () => Promise<void>;
}>;
declare function installVersionIncTriggerOnTable(db: pgPromise.IDatabase<unknown, IClient>, tableName: string, schemaName?: string): Promise<void>;
declare function getCountResult(tx: any, countquery: any, sriRequest: any): Promise<number>;
/**
 * Given a single resource definition from sriConfig.resources
 * returns the corresponding database table.
 * @param mapping
 * @returns the correponding database table name
 */
declare function tableFromMapping(mapping: TResourceDefinition): any;
declare function isEqualSriObject(obj1: any, obj2: any, mapping: any): any;
declare function settleResultsToSriResults(results: any): any;
declare function createReadableStream(objectMode?: boolean): stream.Readable;
declare function getParentSriRequestFromRequestMap(sriRequestMap: Map<string, TSriRequest>, recurse?: boolean): any;
declare function getPgp(): pgPromise.IMain<{}, IClient>;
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
declare function generateSriRequest(expressRequest?: Express.Request | undefined, expressResponse?: Express.Response | any | undefined, basicConfig?: {
    isBatchRequest: boolean;
    isStreamingRequest: boolean;
    readOnly: boolean;
    mapping?: TResourceDefinition;
    dbT: any;
} | undefined, batchHandlerAndParams?: any, parentSriRequest?: TSriRequest | undefined, batchElement?: any, internalSriRequest?: Omit<TInternalSriRequest, "protocol" | "serverTiming"> | undefined): TSriRequest;
/**
 * This is a recursive function that can find a property definition in a json schema definition.
 * This will also work when you have oneOf or anyOf sections in your schema definition.
 *
 * @param schema
 * @param propertyName
 * @returns the part of the json schema where the requested property is defined or null
 *  if the property is not found
 */
declare function findPropertyInJsonSchema(schema: JSONSchema4, propertyName: string): any;
export { hrtimeToMilliseconds, isLogChannelEnabled, debugAnyChannelAllowed, debug, error, errorToLogObject, getParentSriRequest, installEMT, setServerTimingHdr, emtReportToServerTiming, createDebugLogConfigObject, handleRequestDebugLog, urlToTypeAndKey, isUuid, parseResource, errorAsCode, typeToConfig, typeToMapping, sqlColumnNames, transformObjectToRow, transformRowToObject, pgInit, pgConnect, maskDatabaseConnectionParameters, pgExec, pgResult, createPreparedStatement, startTransaction, startTask, installVersionIncTriggerOnTable, getCountResult, tableFromMapping, isEqualSriObject, settleResultsToSriResults, createReadableStream, getParentSriRequestFromRequestMap, getPgp, generateSriRequest, checkSriConfigWithDb, findPropertyInJsonSchema, clientAbortedSriError, normalizeClientAbortError, isClientAbortError, createClientAbortError, };
