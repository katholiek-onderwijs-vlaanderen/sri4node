/**
 * State shared between test resources (test/context/*.ts) and the test sri config
 * (test/context.ts), so tests can inspect what happened server-side.
 */

import { EventEmitter } from "events";

// errors seen by the errorHandler hook, per testId
export const errorsSeenByHook = new Map<string, { status?: number; code?: string }>();

// emits the testId when a file part of an upload reached the busboy 'file' handler
export const uploadFileArrived = new EventEmitter();
uploadFileArrived.setMaxListeners(0);

/**
 * Resolves when the upload with this testId reached busboy, rejects after `ms`.
 * Must be called BEFORE sending the request, so the signal cannot be missed.
 */
export function waitForUploadFile(testId: string, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onArrived = (id: string) => {
      if (id === testId) {
        clearTimeout(timer);
        uploadFileArrived.off("arrived", onArrived);
        resolve();
      }
    };
    const timer = setTimeout(() => {
      uploadFileArrived.off("arrived", onArrived);
      reject(new Error(`upload ${testId} did not reach busboy within ${ms}ms (pool exhausted?)`));
    }, ms);
    uploadFileArrived.on("arrived", onArrived);
  });
}

// emits the testId when a streaming handler has finished (its output may still be draining)
export const streamingHandlerFinished = new EventEmitter();
streamingHandlerFinished.setMaxListeners(0);

/** Must be called BEFORE sending the request, so the signal cannot be missed. */
export function waitForHandlerFinished(testId: string, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onFinished = (id: string) => {
      if (id === testId) {
        clearTimeout(timer);
        streamingHandlerFinished.off("finished", onFinished);
        resolve();
      }
    };
    const timer = setTimeout(() => {
      streamingHandlerFinished.off("finished", onFinished);
      reject(new Error(`streaming handler ${testId} did not finish within ${ms}ms`));
    }, ms);
    streamingHandlerFinished.on("finished", onFinished);
  });
}

/**
 * A custom parser for the array type of the enum operationenum, registered in a startUp hook
 * (test/context.ts), to check that sri4node does not replace a parser the application set itself.
 * It parses like text[], so the results stay the same for the other tests.
 */
export const customEnumArrayParser = (value: string): string[] =>
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require("pg").types.getTypeParser(1009 as number, "text")(value);
