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
import {
  assertClientCertificateMatchesHello,
  MACHINE,
  OTHER_MACHINE,
  type TestKey,
} from "./testKeys.ts";
import { openBestWay, openDirectWay } from "./sealedWays.ts";

const ends: Array<() => void> = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
});

/** Answers each request with its path unless the test holds the first one. */
async function machine(
  key: TestKey,
  {
    direct,
    refusedInvite,
    holdFirst,
  }: {
    direct?: string[];
    refusedInvite?: string;
    holdFirst?: (
      stream: NodeHttp2.ServerHttp2Stream,
      headers: NodeHttp2.IncomingHttpHeaders,
    ) => void;
  } = {},
) {
  const server = NodeHttp.createServer();
  const requests: string[] = [];
  const invites: string[] = [];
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
      requestCert: true,
      rejectUnauthorized: false,
      ALPNProtocols: ["agentuplink-sealed-mtls/0"],
      ecdhCurve: "X25519MLKEM768",
    });
    tls.on("error", () => undefined);
    tls.once("data", (hello: Buffer) => {
      hellos++;
      const said = JSON.parse(hello.subarray(2, 2 + hello.readUInt16BE(0)).toString()) as Record<
        string,
        unknown
      >;
      assertClientCertificateMatchesHello(tls, said);
      const { invite } = said;
      if (typeof invite === "string") invites.push(invite);
      const refused = refusedInvite !== undefined && invite === refusedInvite;
      const answer = Buffer.from(
        JSON.stringify(refused ? { why: "invite_invalid" } : { answer: "welcome", direct }),
      );
      const length = Buffer.alloc(2);
      length.writeUInt16BE(answer.length);
      tls.write(Buffer.concat([length, answer]));
      if (refused) return;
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
      const session = NodeHttp2.performServerHandshake(inside, {
        settings: { enableConnectProtocol: true },
      });
      session.on("error", () => undefined);
      session.on("stream", (stream, asked) => {
        requests.push(asked[":path"] ?? "");
        stream.on("error", () => undefined);
        if (holdFirst && requests.length === 1) return holdFirst(stream, asked);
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
  return { address, requests, headers, invites, hellos: () => hellos, end };
}

const options = (key: TestKey, invite?: string) => ({
  machine: { hostname: "", key: key.digest },
  appKey: generateAppKey(),
  ...(invite === undefined ? {} : { invite: { secret: invite, name: "Test" } }),
});

async function directGateway() {
  const submitted = Promise.withResolvers<{
    stream: NodeHttp2.ServerHttp2Stream;
    headers: NodeHttp2.IncomingHttpHeaders;
  }>();
  const home = await machine(MACHINE, {
    holdFirst: (stream, headers) => submitted.resolve({ stream, headers }),
  });
  const gateway = await openSealedGateway({
    ...options(MACHINE, "a".repeat(43)),
    addresses: { get: () => [home.address], put: () => false },
  });
  ends.push(gateway.close);
  await gateway.open();
  return { home, address: `127.0.0.1:${gateway.port}`, submitted: submitted.promise };
}

it.each([
  ["POST", "loss"],
  ["DELETE", "loss"],
  ["POST", "cancellation"],
  ["DELETE", "cancellation"],
  ["GET", "cancellation"],
  ["HEAD", "cancellation"],
] as const)("submits a direct-only %s once on stream %s", async (method, ending) => {
  const { home, address, submitted } = await directGateway();
  const before = home.hellos();
  const controller = new AbortController();
  const result = fetch(`http://${address}/operation`, {
    method,
    signal: controller.signal,
    ...(method === "POST" ? { body: "one operation" } : {}),
  });
  const { stream, headers } = await submitted;
  let body = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    body += chunk;
  });
  await new Promise<void>((resolve) => stream.once("end", resolve));
  expect(headers[":authority"]).toBe(address);
  expect(headers[":method"]).toBe(method);
  expect(body).toBe(method === "POST" ? "one operation" : "");
  if (ending === "cancellation") {
    const closed = new Promise<void>((resolve) => stream.once("close", resolve));
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    await closed;
    expect(stream.rstCode).toBe(NodeHttp2.constants.NGHTTP2_CANCEL);
  } else {
    stream.close(NodeHttp2.constants.NGHTTP2_CANCEL);
    const response = await result;
    await response.text();
    expect(response.status).toBe(502);
  }
  expect(await (await fetch(`http://${address}/after`)).text()).toBe("answered /after");
  expect(home.requests).toEqual(["/operation", "/after"]);
  expect(home.hellos()).toBe(before);
});

it.each(["loss", "client reset"])("submits a direct-only CONNECT once on %s", async (ending) => {
  const { home, address, submitted } = await directGateway();
  const socket = new NodeWS.WebSocket(`ws://${address}/socket`);
  ends.push(() => socket.terminate());
  const upgraded = new Promise<NodeHttp.IncomingMessage>((resolve) =>
    socket.once("upgrade", resolve),
  );
  const disconnected = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const opened = new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const { stream, headers } = await submitted;
  expect(headers[":authority"]).toBe(address);
  expect(headers[":method"]).toBe("CONNECT");
  expect(headers[":protocol"]).toBe("websocket");
  stream.respond({ ":status": 200 });
  await opened;
  const closed = new Promise<void>((resolve) => stream.once("close", resolve));
  if (ending === "loss") stream.close(NodeHttp2.constants.NGHTTP2_CANCEL);
  else (await upgraded).socket.resetAndDestroy();
  await Promise.all([closed, disconnected]);
  expect(stream.rstCode).toBe(NodeHttp2.constants.NGHTTP2_CANCEL);
  expect(await (await fetch(`http://${address}/after`)).text()).toBe("answered /after");
  expect(home.requests).toEqual(["/socket", "/after"]);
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
  expect(first.hellos()).toBeGreaterThan(0);
  expect([...first.requests, ...next.requests]).toEqual(["/one"]);

  first.end();
  await expect.poll(() => ask("/two")).toBe("answered /two");
  expect(first.requests).not.toContain("/two");
  expect(next.requests.at(-1)).toBe("/two");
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

it("abandons an unfinished upload when the machine disconnects and allows a new request", async () => {
  const started = Promise.withResolvers<NodeHttp2.ServerHttp2Stream>();
  const home = await machine(MACHINE, {
    holdFirst(stream) {
      stream.once("data", () => {
        stream.pause();
        started.resolve(stream);
      });
    },
  });
  const saved = options(MACHINE);
  const open = async () => {
    const { connection } = await openDirectWay(saved, [home.address]);
    ends.push(() => connection.http.destroy());
    return connection.http;
  };
  const session = await open();
  const upload = session.request({ ":method": "POST", ":path": "/partial" });
  upload.on("error", () => undefined);
  const closed = new Promise<void>((resolve) => upload.once("close", resolve));
  const disconnected = new Promise<void>((resolve) => session.once("close", resolve));
  upload.write("first");
  const receiving = await started.promise;
  // Send more than the receive window while the machine closes its end.
  receiving.session?.destroy();
  upload.end(Buffer.alloc(512 * 1024));
  await Promise.all([closed, disconnected]);
  expect(upload.writableFinished).toBe(false);

  const next = (await open()).request({ ":path": "/after" });
  const chunks: Buffer[] = [];
  for await (const chunk of next) chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks).toString()).toBe("answered /after");
  expect(home.requests).toEqual(["/partial", "/after"]);
});
