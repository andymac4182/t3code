import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";

import { expect, it } from "@effect/vitest";

import { openHttp } from "./sealedConnection.ts";
import { whenAnswered } from "./sealedGateway.ts";

it("tells nothing of an answer that comes as its connection is lost", async () => {
  const server = NodeHttp2.createServer();
  server.on("stream", (stream) => {
    stream.on("error", () => undefined);
    stream.respond({ ":status": 200 });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const socket = NodeNet.connect((server.address() as NodeNet.AddressInfo).port, "127.0.0.1");
  const http = openHttp(socket, socket);

  const stream = http.request({ ":method": "POST", ":path": "/" });
  const told: string[] = [];
  let late = false;
  // Abort the unfinished upload as Node dispatches real response headers. The other response
  // listeners then run after the loss, regardless of how SETTINGS and HEADERS were packetized.
  stream.prependOnceListener("response", () => http.destroy());
  stream.once("response", () => (late = told.includes("lost")));
  whenAnswered(
    stream,
    () => told.push("answered"),
    () => told.push("lost"),
    () => false,
  );
  // The rest of the upload is still to come.
  stream.write("a part");
  await new Promise((resolve) => stream.once("close", resolve));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  expect({ late, told }).toEqual({ late: true, told: ["lost"] });
});
