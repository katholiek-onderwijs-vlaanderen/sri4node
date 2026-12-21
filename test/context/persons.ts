import { pMap, pEvent } from "../../js/promiseUtils";
import sleep from "await-sleep";
import fs from "fs";
import * as streamEqual from "stream-equal";
import { randomBytes } from "crypto";

import { TSriRequest } from "../../sri4node";

import { SriError, TResourceDefinition } from "../../js/typeDefinitions";
import * as Sri4Node from "../../index";
import { errorsSeenByHook, uploadFileArrived, streamingHandlerFinished } from "./sharedTestState";

export default function (sri4node: typeof Sri4Node) {
  const isHrefAPermalink = function (href) {
    return href.match(
      /^\/[a-z/]*\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/,
    );
  };

  const $m = sri4node.mapUtils;
  const $s = sri4node.schemaUtils;
  const $q = sri4node.queryUtils;
  const $u = sri4node.utils;

  const checkMe = async function (_tx, sriRequest, _elements) {
    if (sriRequest.userObject === undefined) {
      throw new sriRequest.SriError({ status: 401, errors: [{ code: "unauthorized" }] });
    }
  };

  const failOnBadUser = async function (_tx, sriRequest, _elements) {
    if (sriRequest.userObject.email === "daniella@email.be") {
      throw new Error("BAD User");
    }
  };

  const forbidUser = async function (_tx, sriRequest, _elements) {
    if (sriRequest.userObject.email === "ingrid@email.be") {
      throw new sriRequest.SriError({ status: 403, errors: [{ code: "forbidden" }] });
    }
  };

  const checkElements = async function (_tx, _sriRequest, elements) {
    if (!Array.isArray(elements)) {
      throw new Error("`elements` is not an array");
    }

    const element = elements[0];
    if (
      !("permalink" in element && "incoming" in element && "stored" in element) ||
      !isHrefAPermalink(element.permalink)
    ) {
      throw new Error("`elements` object in the array has wrong format");
    }
  };

  const restrictReadPersons = async function (tx, sriRequest, elements) {
    // A secure function must take into account that a GET operation
    // can be either a GET for a regular resource, or a GET for a
    // list resource.
    await pMap(
      elements,
      async (e: any) => {
        const url = e.permalink;
        if (url === "/persons") {
          // Should allways restrict to /me community.
          if (sriRequest.query.communities) {
            if (sriRequest.query.communities === sriRequest.userObject.community.href) {
              sri4node.debug("mocha", "** restrictReadPersons resolves.");
            } else {
              sri4node.debug(
                "mocha",
                "** restrictReadPersons rejecting - can only request persons from your own community.",
              );
              throw new sriRequest.SriError({ status: 403, errors: [{ code: "forbidden" }] });
            }
          } else {
            sri4node.debug(
              "mocha",
              "** restrictReadPersons rejecting - must specify ?communities=... for GET on list resources",
            );
            throw new sriRequest.SriError({ status: 403, errors: [{ code: "forbidden" }] });
          }
        } else {
          const key = url.split("/")[2];
          const myCommunityKey = sriRequest.userObject.community.href.split("/")[2];
          sri4node.debug("mocha", `community key = ${myCommunityKey}`);

          const query = sri4node.utils.prepareSQL("check-person-is-in-my-community");
          query
            .sql("select count(*) from persons where key = ")
            .param(key)
            .sql(" and community = ")
            .param(myCommunityKey);
          const [row] = await sri4node.utils.executeSQL(tx, query);
          if (parseInt(row.count, 10) === 1) {
            sri4node.debug("mocha", "** restrictReadPersons resolves.");
          } else {
            sri4node.debug("mocha", `row.count = ${row.count}`);
            sri4node.debug(
              "mocha",
              `** security method restrictedReadPersons denies access. ${key} ${myCommunityKey}`,
            );
            throw new sriRequest.SriError({ status: 403, errors: [{ code: "forbidden" }] });
          }
        } /* end handling regular resource request */
      },
      { concurrency: 1 },
    );
  };

  function disallowOnePerson(forbiddenKey) {
    return async function (_tx, sriRequest, _elements) {
      const { key } = sriRequest.params;
      if (key === forbiddenKey) {
        sri4node.debug(
          "mocha",
          `security method disallowedOnePerson for ${forbiddenKey} denies access`,
        );
        throw new sriRequest.SriError({ status: 403, errors: [{ code: "forbidden" }] });
      }
    };
  }

  function returnSriTypeForOnePerson() {
    return async function (_tx, sriRequest, _elements) {
      if (sriRequest.userObject.email === "sam@email.be") {
        sri4node.debug("mocha", "security method returnSriTypeForOnePerson returns sriType.");
        throw new sriRequest.SriError({
          status: 200,
          errors: [{ foo: "bar", sriType: sriRequest.sriType, type: "TEST" }],
        });
      }
    };
  }

  async function simpleOutput(tx, sriRequest, _customMapping) {
    const query = sri4node.utils.prepareSQL("get-simple-person");
    query.sql("select firstname, lastname from persons where key = ").param(sriRequest.params.key);
    const rows = await sri4node.utils.executeSQL(tx, query);
    if (rows.length === 0) {
      throw "NOT FOUND"; // not an SriError to test getting error 500 in such a case
    } else if (rows.length === 1) {
      return { status: 200, body: { firstname: rows[0].firstname, lastname: rows[0].lastname } };
    } else {
      throw new sriRequest.SriError({ status: 409, errors: [{ code: "key.not.unique" }] });
    }
  }

  // outcome of the db work done by the handler AFTER busboy failed, per testId
  const lateDbWorkResults = new Map<string, string>();

  const r: TResourceDefinition = {
    type: "/persons",
    metaType: "SRI4NODE_PERSON",
    map: {
      firstname: {},
      lastname: {},
      street: {},
      streetnumber: {},
      streetbus: {
        columnToField: [$m.removeifnull],
      },
      zipcode: {},
      city: {},
      phone: {
        columnToField: [$m.removeifnull],
      },
      email: {
        columnToField: [$m.removeifnull],
      },
      balance: {
        fieldToColumn: [
          (key, row, isNewResource) => {
            if (isNewResource) {
              $m.value(0)(key, row);
            } else {
              $m.remove(key, row);
            }
          },
        ],
      },
      mail4elas: {},
      community: {
        references: "/communities",
      },
      picture: {
        columnToField: [$m.base64enc],
      },
    },
    customRoutes: [
      {
        routePostfix: "/:key/sritype",
        httpMethods: ["GET"],
        handler: simpleOutput,
        beforeHandler: returnSriTypeForOnePerson(),
      },
      {
        routePostfix: "/:key/simple",
        httpMethods: ["GET"],
        openApi: {
          summary: "A simple text about one person",
          responseBody: { type: "string" },
        },
        handler: simpleOutput,
        beforeHandler: disallowOnePerson("da6dcc12-c46f-4626-a965-1a00536131b2"), // Ingrid Ohno
      },
      {
        routePostfix: "/:key/simple_slow",
        httpMethods: ["GET", "POST"],
        handler: async (tx, sriRequest, customMapping) => {
          await sleep(3000);
          return simpleOutput(tx, sriRequest, customMapping);
        },
        beforeHandler: disallowOnePerson("da6dcc12-c46f-4626-a965-1a00536131b2"), // Ingrid Ohno
      },
      {
        like: "/:key",
        routePostfix: "/simpleLike",
        httpMethods: ["GET"],
        alterMapping: (mapping) => {
          ((mapping.transformResponse = [
            async function (tx, sriRequest, result) {
              // just a very basic query to test if we can speak with the database
              const qResult = await tx.query("SELECT 1 AS foo;");
              if (qResult[0].foo !== 1) {
                throw new sriRequest.SriError({
                  status: 500,
                  errors: [{ code: "unexpected.query.result.in.transform.response" }],
                });
              }

              const simple = {
                firstname: result.body.firstname,
                lastname: result.body.lastname,
              };
              result.body = simple;
            },
          ]),
            (mapping.afterRead = [checkMe]));
        },
      },
      {
        like: "/:key",
        routePostfix: "/simpleLike2",
        httpMethods: ["GET"],
        transformResponse: async function (_tx, _sriRequest, result) {
          const simple = {
            firstname: result.body.firstname,
            lastname: result.body.lastname,
          };
          result.body = simple;
        },
      },
      // a custom 'like' route to check if 'query' overwrite is working
      {
        like: "",
        routePostfix: "/likeWithCommunitiesError",
        httpMethods: ["GET"],
        alterMapping: (mapping) => mapping,
        query: {
          communities: () => {
            throw new sri4node.SriError({
              status: 404,
              errors: [{ code: "invalid.query.parameter" }],
            });
          },
        },
      },
      {
        routePostfix: "/downStreamJSON",
        httpMethods: ["GET"],
        streamingHandler: async (_tx, _sriRequest, stream) => {
          // add an initial sleep so we can test if the headers are being sent immediately,
          // even if no data has been sent yet
          await sleep(600);

          stream.push({ firstname: "Rita", lastname: "James" });
          await sleep(2000);
          stream.push({ firstname: "Regina", lastname: "Sullivan" });
        },
      },
      {
        routePostfix: "/downStreamBinary",
        httpMethods: ["GET"],
        binaryStream: true,
        beforeStreamingHandler: async (_tx, _sriRequest, _customMapping) => ({
          status: 200,
          headers: [
            ["Content-Disposition", "inline; filename=test.jpg"],
            ["content-Type", "image/jpeg"],
          ],
        }),
        streamingHandler: async (_tx, _sriRequest, stream) => {
          const fstream = fs.createReadStream("test/files/test.jpg");
          fstream.pipe(stream);

          // wait until fstream is done
          await pEvent(fstream, "end");
        },
      },
      {
        routePostfix: "/:key/upStream",
        httpMethods: ["POST"],
        busBoy: true,
        readOnly: false,
        // beforeStreamingHandler: async (_tx, _sriRequest, _customMapping) => {
        // // set header + http return code
        // },
        streamingHandler: async (tx, sriRequest: TSriRequest, stream) => {
          if (sriRequest.userData) {
            sriRequest.userData.attachmentsRcvd = []; // TODO: set attachmentsRcvd type as { string, Promise }[]
          } else {
            sriRequest.userData = { attachmentsRcvd: [] }; // TODO: set attachmentsRcvd type as { string, Promise }[]
          }
          if (sriRequest.busBoy !== undefined) {
            sriRequest.busBoy.on("file", async (fieldname, file, info) => {
              // busboy destroys the file stream with the abort error on an interrupted upload;
              // without a listener that 'error' event would crash the process. The failure itself
              // is reported via equalPromise and the busboy 'close'/'error' handling below.
              file.on("error", () => {});
              const { filename, encoding, mimeType } = info;
              // busboy events are triggered by the incoming data on the socket, outside the request
              // (used in testLogging to check that the request id is still known here)
              sri4node.debug("mocha", `upStream received file ${filename}`);
              sri4node.debug(
                "mocha",
                `File [${fieldname}]: filename: ${filename}, encoding: ${encoding}, mimetype: ${mimeType}`,
              );
              if (filename === "test.jpg") {
                if (mimeType !== "image/jpeg") {
                  throw `Unexpected mimetype! got ${mimeType}`;
                }
                const fileRead = fs.createReadStream("test/files/test.jpg");
                const equalPromise = streamEqual.default(file, fileRead);
                // an aborted upload rejects this promise while the handler already failed
                // on busboy 'close': mark it handled to avoid an unhandled rejection
                equalPromise.catch(() => {});
                sriRequest.userData.attachmentsRcvd.push({ filename, equalPromise });
              } else if (filename === "test.pdf") {
                if (mimeType !== "application/pdf") {
                  throw `Unexpected mimetype! got ${mimeType}`;
                }
                const fileRead = fs.createReadStream("test/files/test.pdf");
                const equalPromise = streamEqual.default(file, fileRead);
                equalPromise.catch(() => {});
                sriRequest.userData.attachmentsRcvd.push({ filename, equalPromise });
              } else {
                throw `Unexpected file received: ${filename}`;
              }
            });
            // wait until busboy is done (pEvent rejects on 'error' by default)
            await pEvent(sriRequest.busBoy, "close");
            // an aborted upload can close busboy without a complete body: fail explicitly,
            // so sri4node rolls back the transaction
            const busBoyError = (sriRequest.busBoy as { errored?: Error | null }).errored;
            if (busBoyError) {
              throw busBoyError;
            }
          }

          if (sriRequest.userData.attachmentsRcvd.length !== 2) {
            throw `Unexpected number attachments posted ${sriRequest.userData.attachmentsRcvd.length}`;
          }
          if (
            sriRequest.userData.attachmentsRcvd[0].filename !== "test.jpg" ||
            sriRequest.userData.attachmentsRcvd[1].filename !== "test.pdf"
          ) {
            throw "Attachment test.jpg or test.pdf is missing";
          }
          await pMap<{ filename: string; equalPromise: any }, void>(
            sriRequest.userData.attachmentsRcvd,
            async ({ filename, equalPromise }) => {
              const equal = await equalPromise;
              if (equal !== true) {
                throw `Posted ${filename} does not match file on disk!`;
              }
            },
            { concurrency: 1 },
          );

          // store jpg attachment as person picture
          const data = fs.readFileSync("test/files/test.jpg");
          await tx.none("UPDATE persons SET picture=$1 WHERE key=$2", [
            data,
            sriRequest.params.key,
          ]);

          stream.push("OK");
        },
      },
      {
        routePostfix: "/bad_request",
        httpMethods: ["POST"],
        streamingHandler: async (_tx, sriRequest: TSriRequest, _stream) => {
          throw new sriRequest.SriError({
            status: 400,
            errors: [{ code: "customroute.bad.request", msg: "Just an error for testing." }],
          });
        },
      },
      {
        routePostfix: "/test_before_streaming_handler",
        httpMethods: ["POST"],
        readOnly: false,
        beforeStreamingHandler: async (_tx, _sriRequest, _customMapping, _internalUtils) => {
          return {
            status: 204,
            headers: [["MyTestHeader", "MyTestValue"]],
          };
        },
        streamingHandler: async (_tx, _sriRequest, _stream) => {
          // do nothing
        },
      },
      {
        routePostfix: "/consume_body_in_before_streaming_handler",
        httpMethods: ["POST"],
        readOnly: true,
        beforeStreamingHandler: async (_tx, sriRequest, _customMapping) => {
          // consume the whole body: afterwards inStream is ended and auto-destroyed,
          // which must NOT be treated as a client abort (499)
          const chunks: Buffer[] = [];
          for await (const chunk of sriRequest.inStream) {
            chunks.push(Buffer.from(chunk));
          }
          sriRequest.userData.consumedBody = Buffer.concat(chunks).toString();
          return { status: 200, headers: [] };
        },
        streamingHandler: async (_tx, sriRequest: TSriRequest, stream) => {
          stream.push({
            inStreamDestroyed: sriRequest.inStream.destroyed,
            consumedBody: sriRequest.userData.consumedBody,
          });
          stream.push(null);
        },
      },
      {
        routePostfix: "/:key/upStreamSlowHandler",
        httpMethods: ["POST"],
        readOnly: false,
        busBoy: true,
        streamingHandler: async (tx, sriRequest: TSriRequest, _stream) => {
          const testId = String(sriRequest.query?.testId ?? "unknown");
          sriRequest.busBoy?.on("file", (_fieldname, file) => {
            file.on("error", () => {}); // aborted upload destroys the file stream
            file.resume();
          });
          try {
            await pEvent(sriRequest.busBoy!, "close");
          } catch (err) {
            // keep using the transaction for a while after busboy failed: sri4node must
            // not roll back / release it before this handler has settled
            await sleep(300);
            try {
              await tx.one("SELECT 1 AS x");
              lateDbWorkResults.set(testId, "ok");
            } catch (dbErr) {
              lateDbWorkResults.set(testId, `failed: ${(dbErr as Error).message}`);
            }
            throw err;
          }
        },
      },
      {
        routePostfix: "/late_db_work_result/:testId",
        httpMethods: ["GET"],
        readOnly: true,
        handler: async (_tx, sriRequest: TSriRequest) => ({
          status: 200,
          body: { result: lateDbWorkResults.get(sriRequest.params.testId) ?? null },
        }),
      },
      {
        routePostfix: "/:key/upStreamRejectFile",
        httpMethods: ["POST"],
        readOnly: true,
        busBoy: true,
        binaryStream: true, // headers not sent yet, so the real error status reaches the client
        streamingHandler: async (_tx, sriRequest: TSriRequest, _stream) => {
          sriRequest.busBoy?.on("file", (_fieldname, file) => {
            file.on("error", () => {});
            file.resume();
            // application error while the input has NOT ended yet: pipeline() will also
            // destroy inStream with this error, which must not be mistaken for a client abort
            sriRequest.busBoy?.destroy(
              new SriError({
                status: 413,
                errors: [{ code: "file.rejected", msg: "file rejected for testing" }],
              }) as unknown as Error,
            );
          });
          await pEvent(sriRequest.busBoy!, "close");
          if (sriRequest.busBoy?.errored) {
            throw sriRequest.busBoy.errored;
          }
        },
      },
      {
        routePostfix: "/:key/upStreamHandlerThrows",
        httpMethods: ["POST"],
        readOnly: false,
        busBoy: true,
        binaryStream: true, // headers not sent yet, so the real status reaches the client
        streamingHandler: async (_tx, sriRequest: TSriRequest, _stream) => {
          sriRequest.busBoy?.on("file", (_fieldname, file) => {
            file.on("error", () => {});
            file.resume();
          });
          // wait until the first file arrives, then fail WITHOUT touching busboy
          await pEvent(sriRequest.busBoy!, "file");
          throw new SriError({
            status: 422,
            errors: [{ code: "handler.failed", msg: "handler failed for testing" }],
          });
        },
      },
      {
        routePostfix: "/consume_body_aborted",
        httpMethods: ["POST"],
        readOnly: true,
        beforeStreamingHandler: async (_tx, sriRequest: TSriRequest, _customMapping) => {
          // consumes the body: a client abort surfaces here first, as a plain Error
          for await (const _chunk of sriRequest.inStream) {
            // discard
          }
          return { status: 200, headers: [] };
        },
        streamingHandler: async (_tx, _sriRequest: TSriRequest, stream) => {
          stream.push(null);
        },
      },
      {
        routePostfix: "/consume_body_aborted_transform",
        httpMethods: ["POST"],
        readOnly: true,
        // the body is consumed in transformRequest (see test/context.ts)
        streamingHandler: async (_tx, _sriRequest: TSriRequest, stream) => {
          stream.push(null);
        },
      },
      {
        routePostfix: "/:key/upStreamHandlerResolvesEarly",
        httpMethods: ["POST"],
        readOnly: false,
        busBoy: true,
        streamingHandler: async (_tx, sriRequest: TSriRequest, stream) => {
          sriRequest.busBoy?.on("file", (_fieldname, file) => {
            file.on("error", () => {}); // file stream is destroyed when the parser is cancelled
            file.resume();
          });
          // done as soon as the first file starts: do NOT wait for the rest of the upload
          await pEvent(sriRequest.busBoy!, "file");
          stream.push({ result: "accepted" });
        },
      },
      {
        routePostfix: "/:key/upStreamThrowsAfterDisconnect",
        httpMethods: ["POST"],
        readOnly: false,
        busBoy: true,
        streamingHandler: async (_tx, sriRequest: TSriRequest, _stream) => {
          sriRequest.busBoy?.on("file", (_fieldname, file) => {
            file.on("error", () => {});
            file.resume();
          });
          // the client disconnects mid-upload, so this rejects
          await pEvent(sriRequest.busBoy!, "close").catch(() => {});
          // a specific application error that must survive the disconnect
          throw new SriError({
            status: 422,
            errors: [{ code: "handler.failed.after.disconnect", msg: "for testing" }],
          });
        },
      },
      {
        routePostfix: "/error_seen_by_hook/:testId",
        httpMethods: ["GET"],
        readOnly: true,
        handler: async (_tx, sriRequest: TSriRequest) => ({
          status: 200,
          body: { error: errorsSeenByHook.get(sriRequest.params.testId) ?? null },
        }),
      },
      {
        routePostfix: "/:key/upStreamSignalled",
        httpMethods: ["POST"],
        readOnly: false,
        busBoy: true,
        streamingHandler: async (_tx, sriRequest: TSriRequest, stream) => {
          const testId = sriRequest.query.testId;
          sriRequest.busBoy?.on("file", (_fieldname, file) => {
            file.on("error", () => {}); // destroyed on client abort
            file.resume();
            uploadFileArrived.emit("arrived", testId);
          });
          // keep the transaction in use until the upload ends or is aborted
          await pEvent(sriRequest.busBoy!, "close").catch(() => {});
          stream.push("OK");
        },
      },
      {
        routePostfix: "/:key/upStreamDbErrorAfterDisconnect",
        httpMethods: ["POST"],
        readOnly: false,
        busBoy: true,
        streamingHandler: async (tx, sriRequest: TSriRequest, _stream) => {
          sriRequest.busBoy?.on("file", (_fieldname, file) => {
            file.on("error", () => {});
            file.resume();
          });
          await pEvent(sriRequest.busBoy!, "close").catch(() => {});
          // unrelated failure after the client disconnected: must NOT become a 499
          await tx.none("SELECT * FROM table_that_does_not_exist");
        },
      },
      {
        routePostfix: "/:key/upStreamBinaryEndsResponseEarly",
        httpMethods: ["POST"],
        readOnly: false,
        busBoy: true,
        binaryStream: true,
        beforeStreamingHandler: async (_tx, _sriRequest, _customMapping) => ({
          status: 200,
          headers: [["Content-Type", "text/plain"]],
        }),
        streamingHandler: async (_tx, sriRequest: TSriRequest, stream) => {
          sriRequest.busBoy?.on("file", (_fieldname, file) => {
            file.on("error", () => {}); // destroyed when the parser is cancelled
            file.resume();
          });
          // done as soon as the first file starts: do NOT wait for the rest of the upload
          await pEvent(sriRequest.busBoy!, "file");
          // end the response ourselves and wait until it is fully written,
          // so 'finish' has fired BEFORE sri4node cancels the parser
          stream.end("OK");
          await pEvent(stream, "finish");
        },
      },
      {
        routePostfix: "/:key/upStreamParserErrorsItself",
        httpMethods: ["POST"],
        readOnly: false,
        busBoy: true,
        binaryStream: true,
        streamingHandler: async (_tx, sriRequest: TSriRequest, _stream) => {
          const bb = sriRequest.busBoy!;
          bb.on("file", (_fieldname, file) => {
            file.on("error", () => {});
            file.resume();
          });
          await pEvent(bb, "file");
          const err = new SriError({
            status: 413,
            errors: [{ code: "upload.rejected", msg: "for testing" }],
          });
          // the parser is already destroyed BEFORE the handler rejects
          bb.destroy(err);
          throw err;
        },
      },
      {
        routePostfix: "/downStreamLargeWrite",
        httpMethods: ["POST"],
        readOnly: false, // write transaction: must be rolled back on a disconnect
        streamingHandler: async (_tx, sriRequest: TSriRequest, stream) => {
          // far more than the socket buffers can hold: the response is still draining
          // after the handler returned, as long as the client does not read
          const chunk = randomBytes(32 * 1024).toString("hex"); // ~64KB, not compressible
          for (let i = 0; i < 300; i++) {
            stream.push({ i, data: chunk }); // ~19MB in total
          }
          streamingHandlerFinished.emit("finished", sriRequest.query.testId);
        },
      },
    ],
    schema: {
      $schema: "http://json-schema.org/schema#",
      title: "An object representing a person taking part in the LETS system.",
      type: "object",
      properties: {
        key: $s.guid(""),
        firstname: $s.string("First name of the person."),
        lastname: $s.string("Last name of the person."),
        street: $s.string("Streetname of the address of residence."),
        streetnumber: $s.string("Street number of the address of residence."),
        streetbus: $s.string("Postal box of the address of residence."),
        zipcode: $s.belgianzipcode("4 digit postal code of the city for the address of residence."),
        city: $s.string("City for the address of residence."),
        phone: $s.phone(
          "The telephone number for this person. Can be a fixed or mobile phone number.",
        ),
        email: $s.email(
          "The email address the person can be reached on. " +
            "It should be unique to this person. " +
            "The email should not be shared with others.",
        ),
        mail4elas: {
          type: "string",
          description: "Describes if, and how often this person wants messages to be emailed.",
          enum: ["never", "daily", "weekly", "instant"],
        },
        balance: $s.numeric("Balance of the person."),
        community: $s.permalink("/communities", "Permalink to community."),
        picture: $s.string("Picture (base64 encoded)"),
      },
      required: ["firstname", "lastname", "street", "streetnumber", "zipcode", "city", "mail4elas"],
    },
    query: {
      communities: $q.filterReferencedType("/communities", "community"),
      defaultFilter: $q.defaultFilter,
    },
    afterRead: [
      $u.addReferencingResources("/transactions", "fromperson", "$$transactions", []),
      $u.addReferencingResources(
        "/transactions",
        "fromperson",
        "$$transactionsBackwardsCompatibleT",
        [],
      ),
      $u.addReferencingResources(
        "/transactions",
        "fromperson",
        "$$transactionsBackwardsCompatibleF",
        [],
      ),
      $u.addReferencingResources("/transactions", "fromperson", "$$transactionsExcludeOnSummary", [
        "summary",
      ]),
      $u.addReferencingResources("/transactions", "fromperson", "$$transactionsExcludeOnFull", [
        "full",
      ]),
      $u.addReferencingResources(
        "/transactions",
        "fromperson",
        "$$transactionsExcludeOnFullAndSummary",
        ["full", "summary"],
      ),
      $u.addReferencingResources("/transactions", "fromperson", "$$transactionsEmptyExclude", []),
      checkMe,
      failOnBadUser,
      forbidUser,

      restrictReadPersons,
      disallowOnePerson("da6dcc12-c46f-4626-a965-1a00536131b2"), // Ingrid Ohno
      returnSriTypeForOnePerson(),
    ],
    afterUpdate: [checkMe, checkElements, failOnBadUser, forbidUser],
    afterInsert: [checkMe, checkElements, failOnBadUser, forbidUser],
    afterDelete: [checkMe, checkElements, failOnBadUser, forbidUser],
  };
  return r;
}
