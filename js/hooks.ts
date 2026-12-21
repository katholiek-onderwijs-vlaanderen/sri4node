import { pMap } from "./promiseUtils";
import {
  errorAsCode,
  debug,
  setServerTimingHdr,
  error,
  errorToLogObject,
  normalizeClientAbortError,
} from "./common";
import { SriError, TSriRequest } from "./typeDefinitions";

async function applyHooks(
  type: string,
  functions: Array<(...any) => any> | undefined,
  // Array<(httpRequest:TSriHttpRequest, sriReq:TSriRequest, dbT:unknown) => void>
  // | (sriRequest:TSriRequest) => void,
  // applyFun: (fun:(dbT:any, sriReq:TSriRequest, result:any) => any) => any,
  applyFun: (fun: (...any) => any) => any,
  sriRequest?: TSriRequest,
) {
  if (functions && functions.length > 0) {
    try {
      debug("hooks", `applyHooks-${type}: going to apply ${functions.length} functions`);
      await pMap(
        functions,
        async (fun: any) => {
          const hrstart = process.hrtime();
          const funName =
            fun.name !== ""
              ? fun.name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
              : "anonymous-fun";
          const stHookName = `${type.replace(/ - /g, "-").replace(/ /g, "-")}-${funName}`;
          try {
            await applyFun(fun);
            const hrend = process.hrtime(hrstart);
            const duration = hrend[0] * 1000 + hrend[1] / 1000000;
            debug("hooks", `applyHooks-${type}: all functions resolved (took ${duration}ms).`);
            if (sriRequest) {
              setServerTimingHdr(sriRequest, stHookName, duration);
            }
          } catch (err) {
            const hrend = process.hrtime(hrstart);
            const duration = hrend[0] * 1000 + hrend[1] / 1000000;
            debug("hooks", `applyHooks-${type}: function ${fun.name} failed (took ${duration}ms).`);
            if (sriRequest) {
              setServerTimingHdr(sriRequest, stHookName, duration);
            }
            throw err;
          }
        },
        { concurrency: 1 },
      );
    } catch (errIn) {
      // a client abort while a hook consumed inStream arrives as a plain Error:
      // turn it into a 499 before it is logged / converted to a 500
      const err = normalizeClientAbortError(errIn, sriRequest);
      if (err instanceof SriError || err?.__proto__?.constructor?.name === "SriError") {
        throw err;
      } else {
        error({
          msg: `Unexpected error in ${type} hook.`,
          error: errorToLogObject(err),
        });
        throw new SriError({
          status: 500,
          errors: [{ code: errorAsCode(`${type} failed`), msg: "Internal Server Error." }],
        });
      }
    }
  } else {
    debug("hooks", `applyHooks-${type}: no ${type} functions registered.`);
  }
}

export { applyHooks };
