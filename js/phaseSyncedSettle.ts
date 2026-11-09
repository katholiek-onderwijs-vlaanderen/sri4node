import pSettle from "p-settle";
import pEvent from "p-event";
import pMap from "p-map";
import queue from "emitter-queue";
import Emitter from "events";
import {
  SriError,
  TSriRequestHandlerForPhaseSyncer,
  TSriRequest,
  TResourceDefinition,
  TSriInternalUtils,
} from "./typeDefinitions";
import { debug, error, errorToLogObject, getParentSriRequestFromRequestMap } from "./common";
import { IDatabase } from "pg-promise";
import { IClient } from "pg-promise/typescript/pg-subset";
import { applyHooks } from "./hooks";

import { randomUUID as uuidv4 } from "crypto";

const debug_log = (id, msg) => {
  debug("phaseSyncer", `PS -${id}- ${msg}`);
};

/**
 * "Phase syncing" is a way to control synchronization between multiple requests handlers (multiple items
 * of batch request). Jobs (sri request handlers) are divided into 'phases' (steps, subtasks) and jobs are
 * only allowed to go the next phase when all other handlers have also finished their current phase.
 *
 * This mechanism is used for handling parallel batch requests to be able to implements things like:
 *  - run all before before-* hooks before database changes
 *  - run all after-* hooks after all database changes
 *  - gathering data from all requests before handling this data in one sql command
 *  ...
 */
class PhaseSyncer {
  /**
   * unique identifier of each PhaseSyncer instance
   */
  id: string;

  /**
   * indicates the number of the phase this PhaseSyncer instance is executing
   */
  phaseCntr: number;

  /**
   * channel for communication from the PhaseSyncer instance towards the controlling process
   */
  ctrlEmitter: any;

  /**
   * channel for communication from the controlling process towards the PhaseSyncer instance
   */
  jobEmitter: queue;

  /**
   * promise of the jobWrapperFun which runs the sri request handler
   */
  jobPromise: Promise<any>;

  /**
   * SriRequest associated with the PhaseSyncer instance
   */
  #sriRequest: TSriRequest;

  constructor(
    fun: TSriRequestHandlerForPhaseSyncer,
    args: readonly [IDatabase<unknown>, TSriRequest, TResourceDefinition | null, TSriInternalUtils],
    ctrlEmitter: Emitter,
  ) {
    this.ctrlEmitter = ctrlEmitter;
    this.id = uuidv4();
    this.phaseCntr = 0;
    this.jobEmitter = queue(new Emitter());
    this.#sriRequest = args[1];

    /**
     * A wrapper around the sri request handler dealing with sending synchronisation events.
     * @returns result of the sri request handler
     */
    const jobWrapperFun = async () => {
      try {
        const res = await fun(this, ...args);
        this.ctrlEmitter.queue("jobDone", this.id);
        this.sriRequest.ended = true;
        return res;
      } catch (err) {
        this.ctrlEmitter.queue("jobFailed", this.id);
        this.sriRequest.ended = true;
        throw err;
      }
    };
    this.jobPromise = jobWrapperFun();
    debug_log(this.id, "PhaseSyncer constructed.");
  }

  /**
   * This function needs to be called by the sri request handler at the end of each phase
   * (i.e. at each synchronisation point).
   */
  async phase() {
    debug_log(this.id, `STEP ${this.phaseCntr}`);
    if (this.phaseCntr > 0) {
      this.ctrlEmitter.queue("stepDone", this.id, this.phaseCntr);
    }
    this.phaseCntr += 1;

    const result: any = await pEvent(this.jobEmitter, ["sriError", "ready"]);
    if (result instanceof SriError || result?.__proto__?.constructor?.name === "SriError") {
      throw result;
    }
  }

  get sriRequest() {
    return this.#sriRequest;
  }
}

const splitListAt = (list, index) => [list.slice(0, index), list.slice(index)];

/**
 * This function will create a new bunch of PhaseSyncer instances:
 * one for each job from the jobList (i.e. one for each item of a parallel batch[part]).
 *
 * It will then control the effective synchronisation between the PhaseSyncer instances (by keeping
 * track of state and passing events based on state).
 *
 * @param jobList
 * @param {Object} parameters - object containing optional parameters
 * @param {string} parameters.concurrency - the number of jobs which is allowed to run concurrent
 * @param {string} parameters.beforePhaseHooks - hooks which will be called before starting each new phase
 * @returns
 */
async function phaseSyncedSettle(
  jobList: Array<
    readonly [
      TSriRequestHandlerForPhaseSyncer,
      readonly [
        IDatabase<unknown, IClient>,
        TSriRequest,
        TResourceDefinition | null,
        TSriInternalUtils,
      ],
    ]
  >,
  { concurrency, beforePhaseHooks }: { concurrency?: number; beforePhaseHooks?: any[] } = {},
) {
  /**
   * channel used to communicate between the controller process (this function) and the PhaseSyncer instances.
   */
  const ctrlEmitter = queue(new Emitter());

  /**
   * With jobMap, PhaseSyncer instances can be retrieved by their PhaseSyncer IDs.
   */
  const jobMap: Map<string, PhaseSyncer> = new Map(
    jobList
      .map(([fun, args]) => new PhaseSyncer(fun, args, ctrlEmitter))
      .map((phaseSyncer: PhaseSyncer) => [phaseSyncer.id, phaseSyncer]),
  );

  /**
   * The Set pendingJobs keep track of which jobs are still in progress (jobs which are terminated by
   *  error or which are finished are removed from this set).
   */
  const pendingJobs = new Set(jobMap.keys());

  /**
   * With sriRequestMap, sriRequest objects can be retrieved by the ID of the PhaseSyncer instance
   * associated with the sriRequest.
   */
  const sriRequestMap = new Map(
    [...jobMap.entries()].map(([id, phaseSyncer]: [string, PhaseSyncer]) => [
      id,
      phaseSyncer.sriRequest,
    ]),
  );

  /**
   * With sriRequestIDToPhaseSyncerMap, PhaseSyncer instances can be retrieved by the ID of the sriRequest
   * associated with the PhaseSyncer instance.
   */
  const sriRequestIDToPhaseSyncerMap = new Map(
    [...jobMap.entries()].map(([_id, phaseSyncer]: [string, PhaseSyncer]) => [
      phaseSyncer.sriRequest.id,
      phaseSyncer,
    ]),
  );

  /**
   * queuedJobs keeps tracks of ID's of jobs waiting to be started their phase. This is nescessary in case
   * a batch contains more jobs then the 'concurrency' allows to be running at the same time.
   * When a job finishes its phase, one from the queue will be started.
   */
  let queuedJobs: Set<string>;

  /**
   * The same jobs as in queuedJobs, in the order in which they need to be started, and the position
   * of the next one to start. Taking the first element of the queuedJobs Set and deleting it again
   * gets slower with every deleted element (the Set iterator has to skip all the deleted entries),
   * which made big batches quadratic.
   */
  let queuedJobsOrder: string[];
  let queuedJobsOrderIdx: number;

  /**
   * The set phasePendingJobs keeps track of the jobs which did not yet complete the current phase. When a
   * job finishes his phase, it is removed from the set. When a new phase is started, phasePendingJobs is
   * set to the content of pendingJobs.
   */
  let phasePendingJobs: Set<string>;

  /**
   * In case of batches which consist not only of read items, it makes no sense to continue after failure of
   * an item  (as the transaction will be rolled back). In such case, the other items of the batch will be
   * when an error has encoutered. The boolean failureHasBeenBroadcasted is used to indicate wether the
   * notification is already happened or not.
   */
  let failureHasBeenBroadcasted = false;

  try {
    /**
     * This function will start a new phase, this means notifying all jobs they can start exectuting their
     * phase in case there are less jobs then concurrency allows. In case there are more jobs then allowed
     * to run concurrently, only notify as many as are allowed to run concurrently and put the remainder in
     * the jobQueue.
     */
    const startNewPhase = async () => {
      const pendingJobList = [...pendingJobs.values()];
      // eslint-disable-next-line prefer-const
      let [jobsToWake, jobsToQueue] = splitListAt(pendingJobList, concurrency || 1);

      queuedJobs = new Set(jobsToQueue);
      queuedJobsOrder = jobsToQueue;
      queuedJobsOrderIdx = 0;
      phasePendingJobs = new Set(pendingJobs);

      if (jobsToWake.length > 0) {
        // Only handle beforePhaseHooks when there are jobs to wake - otherwise the phaseSyncer
        // will be terminated
        const hooks = beforePhaseHooks || [];
        // index of the first hook that did not complete yet
        let hookIdx = 0;
        // The errors of the jobs that failed in a hook of this phase are only sent when all hooks are
        // done: a failed job reports its failure immediately, which can start a queued job (that
        // would then run before the remaining hooks, like the one fetching the keys, are done).
        const failedJobErrors: Array<[PhaseSyncer, SriError]> = [];
        const sendFailedJobErrors = () =>
          failedJobErrors.forEach(([job, err]) => job.jobEmitter.queue("sriError", err));
        while (hookIdx < hooks.length) {
          try {
            await applyHooks(
              "ps",
              hooks.slice(hookIdx),
              async (f) => {
                await f(sriRequestMap, jobMap, pendingJobs);
                hookIdx += 1;
              },
              getParentSriRequestFromRequestMap(sriRequestMap),
            );
          } catch (err) {
            // None of the jobs of this phase has been woken up yet, so every job that does not get
            // the error has to be woken up below, otherwise it would wait forever (and keep its
            // database connection).
            const failedJob = err.sriRequestID
              ? sriRequestIDToPhaseSyncerMap.get(err.sriRequestID)
              : undefined;
            if (failedJob === undefined || !pendingJobs.has(failedJob.id)) {
              // the error can not be linked to a single job -> the whole phase fails
              // (each job gets its own copy, as the batch sets the href and verb on the error)
              sendFailedJobErrors();
              pendingJobs.forEach((id) =>
                jobMap
                  .get(id)
                  ?.jobEmitter.queue(
                    "sriError",
                    Object.assign(Object.create(Object.getPrototypeOf(err)), err),
                  ),
              );
              return;
            }
            if (getParentSriRequestFromRequestMap(sriRequestMap).readOnly !== true) {
              // the other jobs will be cancelled when the failed job reports its failure
              failedJob.jobEmitter.queue("sriError", err);
              return;
            }
            // In a read-only batch the other jobs just continue, but the hooks that did not
            // complete yet (like the one fetching the keys requested by the GETs) still have to run
            // for them. The failed job is no longer pending, so the hooks will skip it.
            failedJobErrors.push([failedJob, err]);
            pendingJobs.delete(failedJob.id);
            jobsToWake = jobsToWake.filter((id) => id !== failedJob.id);
            queuedJobs.delete(failedJob.id);
          }
        }
        sendFailedJobErrors();
      }

      jobsToWake.forEach((id) => {
        const job = jobMap.get(id);
        if (job) {
          job.jobEmitter.queue("ready");
        } else {
          error("PhaseSyncer: job not found in jobMap");
          throw new Error("PhaseSyncer: job not found in jobMap");
        }
      });
    };

    /**
     * @returns true when less jobs are executing their current phase than the concurrency allows
     */
    const hasFreeSlot = () => phasePendingJobs.size - queuedJobs.size < (concurrency || 1);

    /**
     * This function will notify next job in queue it can start with execution of his current phase
     * and remove the job from the queue.
     */
    const startQueuedJob = () => {
      if (!hasFreeSlot()) {
        error(
          "ERROR: PhaseSyncer: unexpected startQueuedJob() call while max number of concurrent jobs is still running ! -> NOT starting queued job",
        );
      } else {
        if (queuedJobs.size > 0) {
          // skip the jobs that have been removed from queuedJobs in the meantime
          while (!queuedJobs.has(queuedJobsOrder[queuedJobsOrderIdx])) {
            queuedJobsOrderIdx += 1;
          }
          const id: string = queuedJobsOrder[queuedJobsOrderIdx];
          queuedJobsOrderIdx += 1;
          const job = jobMap.get(id);
          if (job) {
            job.jobEmitter.queue("ready");
          } else {
            error("PhaseSyncer: job not found in jobMap");
            throw new Error("PhaseSyncer: job not found in jobMap");
          }
          queuedJobs.delete(id);
        }
      }
    };

    /**
     * A wrapper for around the functions handling events, as they all needs the same error handling.
     * @param fun function to wrap with error handling
     */
    const errorHandlingWrapper = (fun) => async (id: string, args) => {
      try {
        await fun(id, args);
      } catch (err) {
        if (err instanceof SriError || err?.__proto__?.constructor?.name === "SriError") {
          // If the SriError is generated in a beforePhaseHook (which is ran at 'global' level for all batch)
          // we receive the id of the phaseSyncer who executed 'phase()' first, this is random and probably
          // not the one which corresponds to the error.
          // In such cases an id of the relevant (sub)sriRequest of the batch can be passed with the error, so
          // we can retrieve the phaseSyncer of the relevant (sub)sriRequest.
          if (err.sriRequestID && sriRequestIDToPhaseSyncerMap.get(err.sriRequestID)) {
            sriRequestIDToPhaseSyncerMap.get(err.sriRequestID)?.jobEmitter.queue("sriError", err);
            return;
          }
          if (jobMap.get(id)) {
            jobMap.get(id)?.jobEmitter.queue("sriError", err);
            return;
          }
        }
        error({
          msg: "Unhandled error in phase syncer errorHandlingWrapper.",
          id,
          error: errorToLogObject(err),
        });
      }
    };

    ctrlEmitter.on(
      "stepDone",
      errorHandlingWrapper(async (id: string, stepnr) => {
        debug_log(id, `*step ${stepnr}* done.`);
        phasePendingJobs.delete(id);

        if (getParentSriRequestFromRequestMap(sriRequestMap).reqCancelled) {
          throw new SriError({
            status: 0,
            errors: [{ code: "cancelled", msg: "Request cancelled by client." }],
          });
        }

        if (phasePendingJobs.size === 0) {
          debug_log(id, " Starting new phase.");
          await startNewPhase();
        } else {
          debug_log(id, " Starting queued job.");
          startQueuedJob();
        }
      }),
    );

    ctrlEmitter.on(
      "jobDone",
      errorHandlingWrapper(async (id: string) => {
        debug_log(id, "*JOB* done.");

        pendingJobs.delete(id);
        queuedJobs.delete(id);
        phasePendingJobs.delete(id);

        if (phasePendingJobs.size === 0) {
          await startNewPhase();
        } else {
          startQueuedJob();
        }
      }),
    );

    ctrlEmitter.on(
      "jobFailed",
      errorHandlingWrapper(async (id: string) => {
        debug_log(id, "*JOB* failed.");

        pendingJobs.delete(id);
        queuedJobs.delete(id);
        phasePendingJobs.delete(id);

        // in a read-only batch the other jobs just continue
        if (
          getParentSriRequestFromRequestMap(sriRequestMap).readOnly !== true &&
          !failureHasBeenBroadcasted
        ) {
          const parent = getParentSriRequestFromRequestMap(sriRequestMap);
          failureHasBeenBroadcasted = true;
          // failure of one job in batch leads to failure of the complete batch
          //  --> notify the other jobs of the failure (only if they are not part
          //      of a failed multi* operation)
          // use Sets, looking up every job in the arrays is quadratic for big batches
          const failedMultiIDs = new Set([
            ...(parent.multiInsertFailed ? parent.putRowsToInsertIDs || [] : []),
            ...(parent.multiUpdateFailed ? parent.putRowsToUpdateIDs || [] : []),
            ...(parent.multiDeleteFailed ? parent.rowsToDeleteIDs || [] : []),
          ]);
          await pMap(pendingJobs, async (id) => {
            const job = jobMap.get(id);

            if (job === undefined) {
              throw new Error("[jobFailed] Job is undefined, which is unexpected...");
            } else if (job.sriRequest === undefined || !failedMultiIDs.has(job.sriRequest.id)) {
              job?.jobEmitter.queue(
                "sriError",
                new SriError({
                  status: 202,
                  errors: [
                    {
                      code: "cancelled",
                      msg: "Request cancelled due to failure in accompanying request in batch.",
                    },
                  ],
                }),
              );
            }
          });
        }
        if (phasePendingJobs.size === 0) {
          await startNewPhase();
        } else if (hasFreeSlot()) {
          // (a job that failed in a beforePhase hook while it was queued did not take a slot)
          startQueuedJob();
        }
      }),
    );

    await startNewPhase();
    return pSettle([...jobMap.values()].map((phaseSyncer) => phaseSyncer.jobPromise));
  } catch (err) {
    let sriError;
    if (err instanceof SriError || err?.__proto__?.constructor?.name === "SriError") {
      sriError = err;
    } else {
      sriError = new SriError({
        status: 500,
        errors: [{ code: "phase.synced.settle.failed", msg: "Error in phase syncer." }],
      });
    }
    error({
      msg: "Error in phase syncer.",
      error: errorToLogObject(err),
    });
    pendingJobs.forEach((id) => {
      jobMap.get(id)?.jobEmitter.queue(
        "sriError",
        new SriError({
          status: 202,
          errors: [
            {
              code: "cancelled",
              msg: "Request cancelled due to failure in accompanying request in batch.",
            },
          ],
        }),
      );
    });
    await pSettle([...jobMap.values()].map((phaseSyncer) => phaseSyncer.jobPromise));
    return [...jobMap.values()].map((_phaseSyncer) => ({ isFulfilled: false, reason: sriError }));
  }
}

export { phaseSyncedSettle };

export type { PhaseSyncer };
