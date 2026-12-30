// oxlint-disable effecttsgo/node-builtin-import -- isolated Node loopback peers with controlled interfaces and TLS.
import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeHttps from "node:https";
import * as NodeModule from "node:module";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeTest from "node:test";
import * as NodeTls from "node:tls";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { onTestFinished, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeTestSealedIdentity } from "@t3tools/shared/testing/sealedIdentity";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { generateAppKey } from "./sealedConnection.ts";
import { openSealedGateway } from "./sealedGateway.ts";
import * as SealedMachines from "./SealedMachines.ts";
import { assertClientCertificateMatchesHello, MACHINE } from "./testKeys.ts";

// The relay terminates the outer WebSocket. Only the machine holds the inner TLS key.
const RELAY = await makeTestSealedIdentity("host", "relay.invalid");

const FLAG = "T3CODE_SEALED_DIRECT_ON_REQUEST";
export const A = "127.0.0.10";
export const B = "127.0.0.11";
export const C = "127.0.0.12";
export const invite = { name: "test", secret: "s".repeat(43) };

export function setup(flag?: string) {
  vi.stubEnv(FLAG, flag ?? "0");
  const network = { addresses: [A], unavailable: false, relayDials: 0, relaySetupMs: 0 };
  const builtin = NodeModule.createRequire(import.meta.url);
  const interfaces = NodeTest.mock.method(
    builtin("node:os") as typeof NodeOS,
    "networkInterfaces",
    () => {
      if (network.unavailable) throw new Error("interfaces unavailable");
      return {
        test: network.addresses.map((address) => ({
          address,
          internal: false,
          netmask: "255.0.0.0",
        })),
        local: [{ address: "127.0.0.1", internal: true }],
      };
    },
  );
  NodeModule.syncBuiltinESMExports();
  // Trust only the fixture for the outer loopback WebSocket. The inner TLS still checks the pin.
  const request = NodeHttps.request;
  const outer = NodeTest.mock.method(
    builtin("node:https") as typeof NodeHttps,
    "request",
    (options: NodeHttps.RequestOptions) => {
      NodeAssert.equal(options.host, "127.0.0.1");
      network.relayDials++;
      if (network.relaySetupMs) vi.advanceTimersByTime(network.relaySetupMs);
      return request({ ...options, ca: RELAY.certificate, servername: "relay.invalid" });
    },
  );
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  onTestFinished(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    interfaces.mock.restore();
    outer.mock.restore();
    NodeModule.syncBuiltinESMExports();
  });
  return network;
}

/** One peer, with independent control of upgrade, welcome and HTTP/2 admission. */
export async function peer(route: "relay" | "direct") {
  const server =
    route === "relay"
      ? NodeHttps.createServer({ key: RELAY.key, cert: RELAY.certificate })
      : NodeHttp.createServer();
  const sockets = new NodeWS.WebSocketServer({ noServer: true, perMessageDeflate: false });
  const upgrades = NodeEvents.EventEmitter.on(server, "upgrade");
  const submitted: string[] = [];
  let attempts = 0;
  const pending = new Set<NodeStream.Duplex>();
  server.on("upgrade", (_request, socket) => {
    attempts++;
    pending.add(socket);
    socket.once("close", () => pending.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  const address = `127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  onTestFinished(async () => {
    for (const socket of sockets.clients) socket.terminate();
    for (const socket of pending) socket.destroy();
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const next = async () => {
    const [request, socket, head] = (await upgrades.next()).value as [
      NodeHttp.IncomingMessage,
      NodeNet.Socket,
      Buffer,
    ];
    socket.on("error", () => undefined);
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    const accept = async () => {
      const webSocket = await new Promise<NodeWS.WebSocket>((resolve) =>
        sockets.handleUpgrade(request, socket, head, resolve),
      );
      const carrier = NodeWS.createWebSocketStream(webSocket);
      carrier.on("error", () => undefined);
      const tls = new NodeTls.TLSSocket(carrier, {
        isServer: true,
        key: MACHINE.key,
        cert: MACHINE.certificate,
        requestCert: true,
        rejectUnauthorized: false,
        ALPNProtocols: ["agentuplink-sealed-mtls/0"],
        ecdhCurve: "X25519MLKEM768",
      });
      tls.on("error", () => undefined);
      const inside = new NodeStream.Duplex({
        read: () => undefined,
        write: (chunk, _encoding, done) => void tls.write(chunk, done),
        destroy: (error, done) => {
          tls.destroy();
          done(error);
        },
      });
      inside.on("error", () => undefined);
      const hello = await new Promise<Record<string, unknown>>((resolve, reject) => {
        let packet: Buffer | undefined = Buffer.alloc(0);
        tls.on("data", (chunk: Buffer) => {
          if (!packet) return inside.push(chunk);
          packet = Buffer.concat([packet, chunk]);
          if (packet.length < 2) return;
          const end = 2 + packet.readUInt16BE(0);
          if (packet.length < end) return;
          const said = JSON.parse(packet.subarray(2, end).toString()) as Record<string, unknown>;
          assertClientCertificateMatchesHello(tls, said);
          resolve(said);
          inside.push(packet.subarray(end));
          packet = undefined;
        });
        tls.once("close", () => inside.destroy());
        webSocket.once("close", () => reject(new Error("closed before hello")));
      });
      const welcome = (fields: object = {}) => {
        const body = Buffer.from(JSON.stringify({ answer: "welcome", ...fields }));
        const length = Buffer.alloc(2);
        length.writeUInt16BE(body.length);
        tls.write(Buffer.concat([length, body]));
      };
      const admit = (
        settings: NodeHttp2.Settings = { enableConnectProtocol: true },
        handle?: (stream: NodeHttp2.ServerHttp2Stream) => void,
      ) => {
        const session = NodeHttp2.performServerHandshake(inside, { settings });
        session.on("error", () => undefined);
        session.on("stream", (stream, headers) => {
          stream.on("error", () => undefined);
          submitted.push(`${headers[":method"]} ${headers[":path"]}`);
          if (handle) return handle(stream);
          stream.respond({ ":status": 200 });
          if (headers[":protocol"] === "websocket") {
            stream.write(Buffer.concat([Buffer.of(0x81, route.length), Buffer.from(route)]));
          } else stream.end(route + headers[":path"]);
        });
        return session;
      };
      return { hello, welcome, admit, closed, drop: () => webSocket.terminate() };
    };
    return { accept, closed, drop: () => socket.destroy() };
  };
  return {
    address,
    submitted,
    attempts: () => attempts,
    next,
    connect: async () => (await next()).accept(),
  };
}

/** Observe when a local caller has joined a dial before advancing the fixture clock. */
export function captureGatewayListener() {
  const local = NodeTest.mock.method(
    NodeModule.createRequire(import.meta.url)("node:http") as typeof NodeHttp,
    "createServer",
  );
  NodeModule.syncBuiltinESMExports();
  let active = true;
  const restore = () => {
    if (!active) return;
    active = false;
    local.mock.restore();
    NodeModule.syncBuiltinESMExports();
  };
  onTestFinished(restore);
  return () => {
    const listener = local.mock.calls[0]?.result;
    restore();
    NodeAssert.ok(listener);
    return listener;
  };
}

export async function client(hostname: string, pairing = true, fixed: string[] = []) {
  const closed: Promise<void>[] = [];
  const { connect } = NodeHttp2;
  const captured = captureGatewayListener();
  const sessions = NodeTest.mock.method(
    NodeModule.createRequire(import.meta.url)("node:http2") as typeof NodeHttp2,
    "connect",
    (origin: string, options: NodeHttp2.ClientSessionOptions) => {
      const session = connect(origin, options);
      closed.push(new Promise<void>((resolve) => session.once("close", () => resolve())));
      return session;
    },
  );
  NodeModule.syncBuiltinESMExports();
  const tickets: string[] = [];
  const updated = Promise.withResolvers<void>();
  const addresses = {
    get: () => fixed,
    put: (at: readonly string[]) => {
      if (fixed.join() === at.join()) return false;
      fixed = [...at];
      updated.resolve();
      return true;
    },
  };
  const gateway = await openSealedGateway({
    machine: { hostname, key: MACHINE.digest },
    appKey: generateAppKey(),
    addresses,
    tickets: { take: () => tickets.pop(), put: (next) => tickets.push(...next) },
    ...(pairing ? { invite } : {}),
  });
  const listener = captured();
  onTestFinished(async () => {
    gateway.close();
    await Promise.all(closed);
    sessions.mock.restore();
    NodeModule.syncBuiltinESMExports();
  });
  const pair = async (relay: Awaited<ReturnType<typeof peer>>, fields: object = {}) => {
    const opening = gateway.open();
    const lane = await relay.connect();
    lane.welcome(fields);
    lane.admit();
    await opening;
    return lane;
  };
  return {
    ...gateway,
    tickets,
    addresses,
    updated: updated.promise,
    ask: () => read(gateway.port),
    closeFirstSession: () => {
      const first = sessions.mock.calls[0]?.result;
      NodeAssert.ok(first);
      first.close();
    },
    closed,
    pair,
    listener,
  };
}

export function read(port: number) {
  return new Promise<string>((resolve, reject) => {
    NodeHttp.get({ host: "127.0.0.1", port, path: "/read", agent: false }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (part) => (body += part));
      response.on("end", () => resolve(body));
    }).on("error", reject);
  });
}

export function upgrade(port: number, path = "/socket") {
  const socket = new NodeWS.WebSocket(`ws://127.0.0.1:${port}${path}`, {
    perMessageDeflate: false,
  });
  onTestFinished(() => socket.terminate());
  const message = NodeEvents.EventEmitter.once(socket, "message").then(
    ([data]) => String(data),
    () => "lost",
  );
  return { message, cancel: () => socket.terminate() };
}

export function localRequest(port: number, method: string, path: string, body?: Buffer) {
  const request = NodeHttp.request({ host: "127.0.0.1", port, method, path, agent: false });
  const status = new Promise<number | undefined>((resolve) => {
    request.once("error", () => resolve(undefined));
    request.once("response", (response) => {
      response.resume();
      resolve(response.statusCode);
    });
  });
  request.end(body);
  onTestFinished(() => {
    request.destroy();
  });
  return { status, cancel: () => request.destroy() };
}

export function desktop() {
  const state = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "sealed-routes-"));
  onTestFinished(() => state.remove());
  const home = state.path;
  const environment = DesktopEnvironment.layer({
    dirname: home,
    homeDirectory: home,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: home,
    isPackaged: true,
    resourcesPath: home,
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(DesktopConfig.layerTest({ T3CODE_HOME: home })),
    Layer.provide(NodeServices.layer),
  );
  return ManagedRuntime.make(
    SealedMachines.layer.pipe(
      Layer.provide(environment),
      Layer.provide(Layer.succeed(HostProcess.Hostname, "test")),
    ),
  );
}
