import { TLogDebug, TSriServerInstance } from "../js/typeDefinitions";

import devNull from "dev-null";
import { Console } from "console";
import sleep from "await-sleep";

import * as context from "./context";

import httpClientMod from "./httpClient";
import { Server } from "http";

// option 1: use the typescript files to test against
import * as sri4nodeTS from "../index"; // index is needed, otherwise it will use what is indicated in package.json/main !!!
// option 2: use the CommonJS Module compiled bundle to test against
import * as sri4nodeCJS from "../dist/sri4node.cjs.js";
// option 3: use the EcmaScript Module compiled bundle to test against
// import * as sri4nodeESM from '../dist/sri4node.esm.mjs';

const dummyLogger = new Console({
  stdout: devNull(),
  stderr: devNull(),
  ignoreErrors: true,
  colorMode: false,
});

const port = 5000;
const logdebug: TLogDebug = { channels: [], json: false };
// const logdebug : TLogDebug = { channels: 'all' };
// const logdebug:{ channels: TDebugChannel[] } = { channels: ['phaseSyncer', 'hooks'] };

const base = `http://localhost:${port}`;
const httpClient = httpClientMod.httpClientFactory(base);

/**
 * after --pick on the command line, list the names of test files you want to run
 *
 * makes it easier to filter out specific tests instead of running all of them all the time
 *
 * @param testFileName
 * @param args
 */
function runTestIfNeeded(testFileName: string, args?: any[]) {
  const underscoresIndex = process.argv.indexOf("--pick");
  const testsToRun = underscoresIndex >= 0 ? process.argv.slice(underscoresIndex + 1) : [];
  if (underscoresIndex < 0 || testsToRun.includes(testFileName)) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const imported = require(testFileName);
    // handle both module.exports = fn AND export default fn
    const t = typeof imported === "function" ? imported : imported.default;
    if (typeof t === "function") {
      // file exports a function - call it with args
      if (args !== undefined) {
        t(...args);
      } else {
        t();
      }
    }
    // else: file defines describe() blocks inline - they already ran on require()
  } else {
    describe(`tests ${testFileName}`, () => {
      it(`⛔ will not run because not found in ${testsToRun.join()}`, () => {
        // Do nothing
      });
    });
  }
}

/**
 * This is needed in case sri4node is loaded asynchronously!
 */
const sri4nodeHolder: { sri4node: typeof sri4nodeTS } = {
  sri4node: sri4nodeCJS, // the default, but can be replaced in the before() method!
};

/**
 * In the before() function, we will decide which sri4node to use
 * based on the process.env.SRI4NODE_TEST_MODULE_TYPE environment variable
 *
 * This way we can run the tests on all bundled versions of the library
 * in order to make sure the bundling went well for all versions!
 */
before(async () => {
  // process.env.SRI4NODE_TEST_MODULE_TYPE = 'ESM';

  const sri4nodeModuleMap = {
    TS: sri4nodeTS,
    CJS: sri4nodeCJS,
    // ESM: sri4nodeESM,
    ESM: await import("../dist/sri4node.esm.mjs"),
  };

  const moduleType = process.env.SRI4NODE_TEST_MODULE_TYPE || "CJS";
  sri4nodeHolder.sri4node = sri4nodeModuleMap[moduleType];
  console.log(`>>>>>>>> sri4node '${moduleType}' module has been loaded successfully <<<<<<<<`);
});

describe("Sri4node PURE UNIT TESTS", () => {
  runTestIfNeeded("./common/test_maskDatabaseConnectionParameters.ts");
  runTestIfNeeded("./common/test_overloadProtection.ts");
  runTestIfNeeded("./common/test_requestContext.ts");
  runTestIfNeeded("./common/test_phaseSyncedSettle.ts");
  runTestIfNeeded("./common/test_promiseUtils.ts");
  runTestIfNeeded("./common/test_objectUtils.ts");
  runTestIfNeeded("./common/test_routeMatcher.ts");
  runTestIfNeeded("./common/test_logging.ts");
  runTestIfNeeded("./common/test_httpAdapter.ts");
  runTestIfNeeded("./common/test_streaming_abort.ts");
  runTestIfNeeded("./common/test_normalizeClientAbortError.ts");
});

describe("Sri4node VALIDATION AT STARTUP TESTS", function () {
  runTestIfNeeded("./testValidationAtStartup.ts", [sri4nodeHolder, port, logdebug, dummyLogger]);
});

describe("Sri4node SERVER TESTS", function () {
  this.timeout(0);
  interface ITestContext {
    server: context.TTestServer | null;
    sriServerInstance: TSriServerInstance | null;
  }
  const testContext: ITestContext = {
    server: null,
    sriServerInstance: null,
  };

  before(async () => {
    try {
      const { server, sriServerInstance } = await context.serve(
        sri4nodeHolder.sri4node,
        port,
        logdebug,
        dummyLogger,
        [
          "./context/persons",
          "./context/messages",
          "./context/communities",
          "./context/transactions",
          "./context/table",
          "./context/jsonb",
          "./context/alldatatypes",
          "./context/products",
          "./context/packages",
          "./context/relations",
          "./context/personrelations",
          "./context/cities",
          "./context/selfreferential",
          "./context/countries",
          "./context/countries_with_prefix",
          "./context/onlycustom",
          "./context/customStreaming",
          "./context/foos",
          "./context/bars",
          "./context/complexSchema",
        ],
      );
      testContext.server = server;
      testContext.sriServerInstance = sriServerInstance;
    } catch (err) {
      console.log(err);
    }
  });

  after(async () => {
    // uncomment this keep server running for manual inspection
    // await new Promise(function(resolve, reject){});

    console.log("Stopping the server.");
    if (testContext.server) {
      const server = testContext.server;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections(); // Node >= 18.2: also close idle keep-alive sockets
      });
    }
    await Promise.race([
      testContext.sriServerInstance?.close(),
      sleep(5000).then(() => {
        console.warn("WARNING: server close timed out (leaked db connection?)");
      }),
    ]);
    console.log("Done.");
  });

  runTestIfNeeded("./testSri4nodeConfigure.ts", [testContext, httpClient]);

  runTestIfNeeded("./testOrderBy.ts", [httpClient]);
  runTestIfNeeded("./testHooks.ts", [httpClient, dummyLogger]);
  runTestIfNeeded("./testCTE.ts", [httpClient]);
  runTestIfNeeded("./testListResource.ts", [httpClient]);
  runTestIfNeeded("./testPublicResources.ts", [httpClient]);
  runTestIfNeeded("./testRegularResource.ts", [httpClient]);
  runTestIfNeeded("./testBuiltinRoutes.ts", [httpClient]);
  runTestIfNeeded("./testPutAndPatch.ts", [httpClient]);
  runTestIfNeeded("./testDelete.ts", [httpClient]);
  runTestIfNeeded("./testJSONB.ts", [httpClient]);
  runTestIfNeeded("./testQueryUtils.ts", [httpClient]);
  runTestIfNeeded("./testModified.ts", [httpClient]);
  runTestIfNeeded("./testResourceType.ts", [httpClient]);
  runTestIfNeeded("./testExpand.ts", [httpClient]);
  runTestIfNeeded("./testErrorHandling.ts", [httpClient, testContext]);
  runTestIfNeeded("./testIsPartOf.ts", [httpClient]);
  runTestIfNeeded("./testBatch.ts", [httpClient]);
  runTestIfNeeded("./testInternalRequest.ts", [httpClient]);

  runTestIfNeeded("./defaultFilter/testDefaultFilterCombination.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterContains.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterEnum.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterExact.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterGreater.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterGreaterOrEqual.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterIn.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterJson.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterInvalidParameter.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterLess.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterLessOrEqual.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterOverlaps.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterQ.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterRegEx.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testDefaultFilterJson.ts", [httpClient]);
  runTestIfNeeded("./defaultFilter/testEscapedStringLiteral.ts", [testContext]);

  runTestIfNeeded("./relationsFilter/testRelationsFilterFromTypes.ts", [httpClient]);
  runTestIfNeeded("./relationsFilter/testRelationsFilterToTypes.ts", [httpClient]);
  runTestIfNeeded("./relationsFilter/testRelationsFilterNoType.ts", [httpClient]);

  runTestIfNeeded("./testReqId.ts", [httpClient]);
  runTestIfNeeded("./testServerTiming.ts", [httpClient]);
  runTestIfNeeded("./testLogging.ts", [httpClient]);
  runTestIfNeeded("./testSriType.ts", [httpClient]);

  runTestIfNeeded("./testInformationSchema.ts", [testContext]);
  runTestIfNeeded("./testCustomRoutes.ts", [httpClient]);

  runTestIfNeeded("./testDbError.ts", [httpClient, testContext]);
});

/**
 * because of storing stuff on global, we currently cannot instantiate multiple
 * server instances at the same time, so we need to run these tests in a separate phase.
 *
 * Because the tests about plugins create another sri4node server instance (containing no resources)
 * global.sri4node_configuration would be overwritten, so global.sri4node_configuration.resources
 * would suddenly be empty, which would cause all the next tests to fail.
 */
describe("Sri4node SERVER TESTS - phase 2", function () {
  runTestIfNeeded("./testPlugins.ts", [httpClient, dummyLogger]);
});

export {};
