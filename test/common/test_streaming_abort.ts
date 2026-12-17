import { assert } from "chai";
import express from "express";
import http from "http";
import { AddressInfo } from "net";
import { generateSriRequest } from "../../js/common";
import { expressHttpRequest, expressHttpResponse } from "../../js/httpAdapter";
import { TSriRequest } from "../../js/typeDefinitions";

const streamingConfig = {
  isBatchRequest: false,
  isStreamingRequest: true,
  readOnly: false,
  dbT: undefined,
};

async function startServer(onRequest: (sriRequest: TSriRequest) => void) {
  const app = express();
  app.post("/stream", (req, res) => {
    onRequest(
      generateSriRequest(
        expressHttpRequest(req, res),
        expressHttpResponse(req, res),
        streamingConfig,
      ),
    );
  });
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { port, close };
}

function openChunkedRequest(port: number) {
  const req = http.request({
    port,
    method: "POST",
    path: "/stream",
    headers: { "transfer-encoding": "chunked" },
  });
  req.on("error", () => {}); // abort is expected in some tests
  return req;
}

describe("streaming request abort propagation", () => {
  it("destroys inStream with an error when the client aborts mid-body", async () => {
    let gotRequest!: () => void;
    const requestArrived = new Promise<void>((r) => (gotRequest = r));
    let onInStreamError!: (e: Error) => void;
    const errored = new Promise<Error>((r) => (onInStreamError = r));

    const { port, close } = await startServer((sriRequest) => {
      sriRequest.inStream.on("error", onInStreamError);
      sriRequest.inStream.resume();
      gotRequest();
    });
    try {
      const clientReq = openChunkedRequest(port);
      clientReq.write("partial body");
      await requestArrived;
      clientReq.destroy();

      const err = await errored;
      assert.match(err.message, /client aborted the request/);
    } finally {
      close();
    }
  });

  it("does not destroy inStream when the body was received completely", async () => {
    let done!: (r: { ended: boolean; errored: boolean }) => void;
    const result = new Promise<{ ended: boolean; errored: boolean }>((r) => (done = r));

    const { port, close } = await startServer((sriRequest) => {
      let errored = false;
      sriRequest.inStream.on("error", () => (errored = true));
      sriRequest.inStream.on("end", () => {
        sriRequest.outStream.end("ok");
        // give a possible 'close' handler the chance to (wrongly) destroy the stream
        setImmediate(() => done({ ended: true, errored }));
      });
      sriRequest.inStream.resume();
    });
    try {
      const clientReq = openChunkedRequest(port);
      clientReq.end("full body");
      const { ended, errored } = await result;
      assert.isTrue(ended);
      assert.isFalse(errored);
    } finally {
      close();
    }
  });
});
