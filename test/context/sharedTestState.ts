/**
 * State shared between test resources (test/context/*.ts) and the test sri config
 * (test/context.ts), so tests can inspect what happened server-side.
 */

// errors seen by the errorHandler hook, per testId
export const errorsSeenByHook = new Map<string, { status?: number; code?: string }>();
