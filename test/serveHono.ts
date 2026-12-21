declare const Bun: any;

type TTestServer = {
  /** the port the server listens on (useful when it was started on port 0) */
  port: number;
  /** stops the server and closes all its connections */
  close(): Promise<void>;
};

/**
 * Serves a Hono app (anything with a fetch function) with Bun.serve on the given port
 * (0: a free port).
 */
async function serveHono(
  app: { fetch: (request: Request, ...rest: any[]) => Response | Promise<Response> },
  port: number,
): Promise<TTestServer> {
  // idleTimeout 0: no timeout, the streaming tests have long gaps
  const bunServer = Bun.serve({ port, fetch: app.fetch, idleTimeout: 0 });
  return {
    port: bunServer.port,
    close: () => bunServer.stop(true),
  };
}

export { serveHono };
export type { TTestServer };
