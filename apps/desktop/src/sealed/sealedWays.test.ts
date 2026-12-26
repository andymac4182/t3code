// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- a machine made of Node's own TLS and HTTP/2.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { afterEach, expect, it } from "@effect/vitest";

import { MachineLists } from "./machineLists.ts";
import { addressesOf, readKeptAddresses } from "./sealedAddresses.ts";
import { generateAppKey } from "./sealedConnection.ts";
import { openSealedGateway } from "./sealedGateway.ts";
import { MACHINE, OTHER_MACHINE, type TestKey } from "./testKeys.ts";
import { openBestWay, openDirectWay } from "./sealedWays.ts";

const ends: Array<() => void> = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
});

/** Lets every app in, and answers each request with its path. */
async function machine(key: TestKey, says: { direct?: string[] } = {}) {
  const server = NodeHttp.createServer();
  const requests: string[] = [];
  const headers: NodeHttp.IncomingHttpHeaders[] = [];
  let hellos = 0;
  const webSockets = new NodeWS.WebSocketServer({ server, perMessageDeflate: false });
  webSockets.on("connection", (webSocket, request) => {
    headers.push(request.headers);
    const carrier = NodeWS.createWebSocketStream(webSocket);
    carrier.on("error", () => undefined);
    const tls = new NodeTls.TLSSocket(carrier, {
      isServer: true,
      key: key.key,
      cert: key.certificate,
      ALPNProtocols: ["agentuplink-sealed/0"],
      ecdhCurve: "X25519MLKEM768",
    });
    tls.on("error", () => undefined);
    tls.once("data", (hello: Buffer) => {
      hellos++;
      const answer = Buffer.from(JSON.stringify({ answer: "welcome", ...says }));
      const length = Buffer.alloc(2);
      length.writeUInt16BE(answer.length);
      tls.write(Buffer.concat([length, answer]));
      const inside = new NodeStream.Duplex({
        read: () => undefined,
        write: (chunk, _encoding, done) => void tls.write(chunk, done),
        final: (done) => void tls.end(done),
        destroy: (error, done) => {
          tls.destroy();
          done(error);
        },
      });
      inside.on("error", () => undefined);
      inside.push(hello.subarray(2 + hello.readUInt16BE(0)));
      tls.on("data", (chunk: Buffer) => inside.push(chunk));
      tls.once("close", () => inside.destroy());
      const session = NodeHttp2.performServerHandshake(inside);
      session.on("error", () => undefined);
      session.on("stream", (stream, asked) => {
        requests.push(asked[":path"] ?? "");
        stream.on("error", () => undefined);
        stream.respond({ ":status": 200 });
        stream.end(`answered ${asked[":path"]}`);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = `127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  const end = () => {
    for (const webSocket of webSockets.clients) webSocket.terminate();
    server.close();
    server.closeAllConnections();
  };
  ends.push(end);
  return { address, requests, headers, hellos: () => hellos, end };
}

const options = (key: TestKey, invite?: string) => ({
  machine: { hostname: "", key: key.digest },
  appKey: generateAppKey(),
  ...(invite === undefined ? {} : { invite: { secret: invite, name: "Test" } }),
});

it("opens the machine's own address, and tells nothing to another machine that has it here", async () => {
  const [home, stranger, gone] = await Promise.all([
    machine(MACHINE),
    machine(OTHER_MACHINE),
    machine(MACHINE),
  ]);
  gone.end();
  const secret = NodeCrypto.randomBytes(32).toString("base64url");
  const asked = options(MACHINE, secret);
  const way = await openDirectWay(asked, [gone.address, stranger.address, home.address]);
  expect(way.direct).toBe(true);
  await way.connection.welcomed;
  way.connection.http.destroy();
  expect([home.hellos(), stranger.hellos()]).toEqual([1, 0]);
  const seen = JSON.stringify(stranger.headers);
  expect(seen).toContain("x-sealed-hello");
  for (const own of [secret, MACHINE.digest]) expect(seen).not.toContain(own);

  await expect(openDirectWay(asked, [stranger.address])).rejects.toMatchObject({
    failure: "unreachable",
  });
  await expect(openDirectWay(asked, [])).rejects.toMatchObject({ failure: "unreachable" });
});

it("serves the app's windows with no server between, and learns where the machine is next", async () => {
  const next = await machine(MACHINE);
  const first = await machine(MACHINE, { direct: [next.address] });
  const lists = new MachineLists("/dev/null/none", readKeptAddresses);
  const addresses = addressesOf(lists, "home", [first.address]);
  const gateway = await openSealedGateway({ ...options(MACHINE), addresses });
  ends.push(gateway.close);
  const ask = async (path: string) =>
    (await fetch(`http://127.0.0.1:${gateway.port}${path}`)).text();
  await gateway.open();
  expect(await ask("/one")).toBe("answered /one");
  expect(addresses.get()).toEqual([next.address]);

  first.end();
  let answer: string | undefined;
  while (answer !== "answered /two") answer = await ask("/two");
  expect(first.requests).toEqual(["/one"]);
  expect(next.requests).toEqual(["/two"]);
});

it("goes the machine's own way after the server's where that comes first, and not without it", async () => {
  const home = await machine(MACHINE);
  // Nobody listens at port 1, as when the server cannot be reached.
  const options = {
    machine: { hostname: "127.0.0.1:1", key: MACHINE.digest },
    appKey: generateAppKey(),
  };
  const way = await openBestWay(options, [home.address], () => undefined, true);
  ends.push(() => way.connection.http.destroy());
  expect(way.direct).toBe(true);
  await expect(openBestWay(options, [], () => undefined, true)).rejects.toMatchObject({
    failure: "unreachable",
  });
});
