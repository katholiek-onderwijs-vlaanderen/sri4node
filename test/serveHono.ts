import type { Server } from "http";
import type { AddressInfo } from "net";
import { serve as serveWithNode } from "@hono/node-server";

declare const Bun: any;

type TTestServer = {
  /** the port the server listens on (useful when it was started on port 0) */
  port: number;
  /** stops the server and closes all its connections */
  close(): Promise<void>;
};

/**
 * Serves a Hono app (anything with a fetch function) on the given port (0: a free port):
 * with Bun.serve on Bun and with @hono/node-server on Node.js.
 */
async function serveHono(
  app: { fetch: (request: Request, ...rest: any[]) => Response | Promise<Response> },
  port: number,
): Promise<TTestServer> {
  if (typeof Bun !== "undefined") {
    // idleTimeout 0: no timeout, the streaming tests have long gaps
    const bunServer = Bun.serve({ port, fetch: app.fetch, idleTimeout: 0 });
    return {
      port: bunServer.port,
      close: () => bunServer.stop(true),
    };
  }
  const server = await new Promise<Server>((resolve) => {
    const s = serveWithNode({ fetch: app.fetch, port }, () => resolve(s as Server));
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections(); // also close idle keep-alive sockets
      }),
  };
}

export { serveHono };
export type { TTestServer };
