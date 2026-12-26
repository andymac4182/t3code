// oxlint-disable effecttsgo/node-builtin-import -- a loopback HTTP/2 server in the place of the machine.
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import { expect, it } from "@effect/vitest";

import { openHttp } from "./sealedConnection.ts";
import { whenAnswered } from "./sealedGateway.ts";

it("tells nothing of an answer that comes as its connection is lost", async () => {
  const server = NodeHttp2.createServer();
  let answers = false;
  server.on("stream", (stream) => {
    stream.on("error", () => undefined);
    answers = true;
    stream.respond({ ":status": 200 });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const socket = NodeNet.connect((server.address() as NodeNet.AddressInfo).port, "127.0.0.1");
  const wire = new NodeStream.Duplex({
    read: () => undefined,
    write: (chunk, _encoding, done) => void socket.write(chunk, done),
  });
  const http = openHttp(wire, socket);
  socket.on("data", (chunk) => {
    wire.push(chunk);
    if (answers) http.destroy();
  });

  const stream = http.request({ ":method": "POST", ":path": "/" });
  const told: string[] = [];
  let late = false;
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
  server.close();
  expect({ late, told }).toEqual({ late: true, told: ["lost"] });
});
