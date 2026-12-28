// oxlint-disable effecttsgo/node-builtin-import -- isolated Node loopback peers, with the network and timers controlled by node:test.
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
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { generateAppKey } from "./sealedConnection.ts";
import { openSealedGateway } from "./sealedGateway.ts";
import * as SealedMachines from "./SealedMachines.ts";
import { openBestWay } from "./sealedWays.ts";
import { MACHINE } from "./testKeys.ts";

const FLAG = "T3CODE_SEALED_DIRECT_ON_REQUEST";
const A = "127.0.0.10";
const B = "127.0.0.11";
const C = "127.0.0.12";
const invite = { name: "test", secret: "s".repeat(43) };

function setup(t: NodeTest.TestContext, flag?: string) {
  const before = process.env[FLAG];
  if (flag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = flag;
  const network = { addresses: [A], unavailable: false };
  const builtin = NodeModule.createRequire(import.meta.url);
  const interfaces = t.mock.method(builtin("node:os") as typeof NodeOS, "networkInterfaces", () => {
    if (network.unavailable) throw new Error("interfaces unavailable");
    return {
      test: network.addresses.map((address) => ({
        address,
        internal: false,
        netmask: "255.0.0.0",
      })),
      local: [{ address: "127.0.0.1", internal: true }],
    };
  });
  NodeModule.syncBuiltinESMExports();
  // Trust only the fixture for the outer loopback WebSocket. The inner TLS still checks the pin.
  const request = NodeHttps.request;
  const outer = t.mock.method(
    builtin("node:https") as typeof NodeHttps,
    "request",
    (options: NodeHttps.RequestOptions) => {
      NodeAssert.equal(options.host, "127.0.0.1");
      return request({ ...options, ca: MACHINE.certificate, servername: "machine.invalid" });
    },
  );
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  t.after(() => {
    interfaces.mock.restore();
    outer.mock.restore();
    NodeModule.syncBuiltinESMExports();
    if (before === undefined) delete process.env[FLAG];
    else process.env[FLAG] = before;
  });
  return network;
}

/** One peer, with independent control of upgrade, welcome and HTTP/2 admission. */
async function peer(t: NodeTest.TestContext, route: "relay" | "direct") {
  const server =
    route === "relay"
      ? NodeHttps.createServer({ key: MACHINE.key, cert: MACHINE.certificate })
      : NodeHttp.createServer();
  const sockets = new NodeWS.WebSocketServer({ noServer: true, perMessageDeflate: false });
  const upgrades = NodeEvents.EventEmitter.on(server, "upgrade");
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
  t.after(async () => {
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
        ALPNProtocols: ["agentuplink-sealed/0"],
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
          resolve(JSON.parse(packet.subarray(2, end).toString()));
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
      const admit = (settings: NodeHttp2.Settings = { enableConnectProtocol: true }) => {
        const session = NodeHttp2.performServerHandshake(inside, { settings });
        session.on("error", () => undefined);
        session.on("stream", (stream, headers) => {
          stream.on("error", () => undefined);
          stream.respond({ ":status": 200 });
          if (headers[":protocol"] === "websocket") {
            stream.write(Buffer.concat([Buffer.of(0x81, route.length), Buffer.from(route)]));
          } else stream.end(route + headers[":path"]);
        });
        return session;
      };
      return { hello, welcome, admit, closed };
    };
    return { accept, closed, drop: () => socket.destroy() };
  };
  return { address, attempts: () => attempts, next, connect: async () => (await next()).accept() };
}

async function client(
  t: NodeTest.TestContext,
  hostname: string,
  pairing = true,
  fixed: string[] = [],
) {
  const closed: Promise<void>[] = [];
  const { connect } = NodeHttp2;
  const sessions = t.mock.method(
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
  const addresses = {
    get: () => fixed,
    put: (at: readonly string[]) => {
      if (fixed.join() === at.join()) return false;
      fixed = [...at];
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
  t.after(async () => {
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
  return { ...gateway, tickets, addresses, ask: () => read(gateway.port), closed, pair };
}

function read(port: number) {
  return new Promise<string>((resolve, reject) => {
    NodeHttp.get({ host: "127.0.0.1", port, path: "/read", agent: false }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (part) => (body += part));
      response.on("end", () => resolve(body));
    }).on("error", reject);
  });
}

function desktop(home: string) {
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

for (const pairing of [false, true]) {
  for (const opted of [false, true]) {
    NodeTest.test(
      `${pairing ? "pairing" : "saved app"} with opt-in ${opted ? "set" : "unset"}`,
      async (t) => {
        const network = setup(t, opted ? "1" : undefined);
        const relay = await peer(t, "relay");
        using state = NodeFS.mkdtempDisposableSync(
          NodePath.join(NodeOS.tmpdir(), "sealed-routes-"),
        );
        await using runtime = desktop(state.path);
        const app = await runtime.runPromise(SealedMachines.SealedMachines);
        const machine = { hostname: relay.address, key: MACHINE.digest };
        const opening = runtime.runPromise(
          app.open({
            machine,
            ...(pairing ? { inviteSecret: invite.secret } : { appKey: generateAppKey() }),
          }),
        );
        const closed = [];
        for (let i = 0; i < (pairing ? 1 : 2); i++) {
          const lane = await relay.connect();
          closed.push(lane.closed);
          NodeAssert.equal("invite" in lane.hello, pairing);
          if (pairing) NodeAssert.equal(lane.hello.name, "test");
          NodeAssert.equal("here" in lane.hello, opted);
          if (opted) NodeAssert.deepEqual(lane.hello.here, [A]);
          lane.welcome({ tickets: ["a".repeat(22)] });
          await NodeEvents.EventEmitter.once(lane.admit(), "localSettings");
        }
        const result = await opening;
        NodeAssert.equal(result.type, "open");
        network.addresses = [B];
        t.mock.timers.tick(2_000);
        if (opted) {
          const discovery = await relay.connect();
          NodeAssert.deepEqual(discovery.hello.here, [B]);
          NodeAssert.equal("invite" in discovery.hello, false);
          discovery.welcome();
          await discovery.closed;
        }
        NodeAssert.equal(await read(Number(new URL(result.httpBaseUrl).port)), "relay/read");
        NodeAssert.equal(relay.attempts(), (pairing ? 1 : 2) + Number(opted));
        await runtime.runPromise(app.close(machine));
        await Promise.all(closed);
      },
    );
  }
}

NodeTest.test(
  "an unsolicited temporary offer never becomes a saved or dialled route",
  async (t) => {
    const network = setup(t, "0");
    const relay = await peer(t, "relay");
    const direct = await peer(t, "direct");
    const app = await client(t, relay.address);
    const opening = app.open();
    const lane = await relay.connect();
    NodeAssert.equal("here" in lane.hello, false);
    lane.welcome({ direct: [direct.address], passing: true });
    lane.admit();
    await opening;
    network.addresses = [B];
    t.mock.timers.tick(2_000);
    NodeAssert.equal(await app.ask(), "relay/read");
    NodeAssert.equal(relay.attempts(), 1);
    NodeAssert.equal(direct.attempts(), 0);
    NodeAssert.deepEqual(app.addresses.get(), []);
  },
);

for (const legacy of [true, false]) {
  NodeTest.test(
    `a fixed direct-only link survives ${legacy ? "an old welcome" : "an empty address list"}`,
    async (t) => {
      setup(t, legacy ? "1" : undefined);
      const direct = await peer(t, "direct");
      const app = await client(t, "", true, [direct.address]);
      const opening = app.open();
      const lane = await direct.connect();
      NodeAssert.equal("here" in lane.hello, false);
      lane.welcome(legacy ? {} : { direct: [] });
      lane.admit();
      await opening;
      NodeAssert.equal(await app.ask(), "direct/read");
      NodeAssert.deepEqual(app.addresses.get(), [direct.address]);
    },
  );
}

NodeTest.test(
  "a relay offer belongs to the network at hello, not at the start of TLS",
  async (t) => {
    const network = setup(t, "1");
    const relay = await peer(t, "relay");
    const direct = await peer(t, "direct");
    const app = await client(t, relay.address);
    const opening = app.open();
    const pending = await relay.next();
    network.addresses = [B];
    const lane = await pending.accept();
    NodeAssert.deepEqual(lane.hello.here, [B]);
    lane.welcome({ direct: [direct.address], passing: true });
    lane.admit();
    await opening;
    const better = await direct.connect();
    NodeAssert.equal("here" in better.hello, false);
    NodeAssert.equal("invite" in better.hello, false);
    better.welcome();
    NodeAssert.equal(await app.ask(), "relay/read");
    better.admit();
    await lane.closed;
    NodeAssert.equal(await app.ask(), "direct/read");
    NodeAssert.deepEqual(app.addresses.get(), []);
  },
);

NodeTest.test(
  "returning to the starting network before a delayed welcome cannot reassign its offer",
  async (t) => {
    const network = setup(t, "1");
    const relay = await peer(t, "relay");
    const direct = await peer(t, "direct");
    const app = await client(t, relay.address);
    const opening = app.open();
    const pending = await relay.next();
    network.addresses = [B];
    const lane = await pending.accept();
    NodeAssert.deepEqual(lane.hello.here, [B]);
    network.addresses = [A];
    lane.welcome({ direct: [direct.address], passing: true, tickets: ["b".repeat(22)] });
    lane.admit();
    await opening;
    NodeAssert.equal(await app.ask(), "relay/read");
    NodeAssert.deepEqual(app.tickets, []);
    NodeAssert.equal(direct.attempts(), 0);
  },
);

for (const refusal of ["no admission", "zero capacity"]) {
  NodeTest.test(`a welcome followed by ${refusal} leaves the healthy relay in place`, async (t) => {
    setup(t, "1");
    const relay = await peer(t, "relay");
    const direct = await peer(t, "direct");
    const app = await client(t, relay.address);
    await app.pair(relay, { direct: [direct.address], passing: true });
    const full = await direct.connect();
    full.welcome();
    if (refusal === "zero capacity") full.admit({ maxConcurrentStreams: 0 });
    else {
      NodeAssert.equal(await app.ask(), "relay/read");
      t.mock.timers.tick(4_000);
    }
    await full.closed;
    NodeAssert.equal(await app.ask(), "relay/read");
    NodeAssert.equal(relay.attempts(), 1);
    NodeAssert.equal(direct.attempts(), 1);
  });
}

NodeTest.test("delayed relay failure resolves direct addresses on the new network", async (t) => {
  const network = setup(t, "1");
  const relay = await peer(t, "relay");
  const stale = await peer(t, "direct");
  const fixed = await peer(t, "direct");
  const opening = openBestWay(
    { machine: { hostname: relay.address, key: MACHINE.digest }, appKey: generateAppKey() },
    () => (network.addresses.includes(A) ? [stale.address, fixed.address] : [fixed.address]),
    () => NodeAssert.fail("unexpected second route"),
    true,
  );
  const pending = await relay.next();
  network.addresses = [B];
  pending.drop();
  const fallback = await fixed.connect();
  fallback.welcome();
  fallback.admit();
  const way = await opening;
  way.connection.http.destroy();
  await fallback.closed;
  NodeAssert.equal(way.direct, true);
  NodeAssert.equal(stale.attempts(), 0);
});

NodeTest.test(
  "closing during discovery cancels the connection and prevents late writes",
  async (t) => {
    const network = setup(t, "1");
    const relay = await peer(t, "relay");
    const direct = await peer(t, "direct");
    const app = await client(t, relay.address);
    const lane = await app.pair(relay);
    network.addresses = [B];
    t.mock.timers.tick(2_000);
    const pending = await relay.connect();
    app.close();
    app.close();
    pending.welcome({ tickets: ["b".repeat(22)], direct: [direct.address] });
    await Promise.all([lane.closed, pending.closed]);
    await NodeAssert.rejects(app.open(), { failure: "unreachable" });
    network.addresses = [C];
    t.mock.timers.tick(60_000);
    NodeAssert.deepEqual(app.tickets, []);
    NodeAssert.deepEqual(app.addresses.get(), []);
    NodeAssert.equal(direct.attempts(), 0);
    NodeAssert.equal(relay.attempts(), 2);
  },
);

NodeTest.test(
  "network changes cancel discovery and obsolete welcomes cannot replace newer state",
  async (t) => {
    const network = setup(t, "1");
    const relay = await peer(t, "relay");
    const stale = await peer(t, "direct");
    const app = await client(t, relay.address, false);
    const opening = app.open();
    const first = await relay.connect();
    const second = await relay.connect();
    network.addresses = [B];
    t.mock.timers.tick(2_000);
    const superseded = await relay.connect();
    NodeAssert.deepEqual(superseded.hello.here, [B]);
    network.addresses = [A];
    t.mock.timers.tick(2_000);
    const current = await relay.connect();
    await superseded.closed;
    NodeAssert.deepEqual(current.hello.here, [A]);
    current.welcome({ tickets: ["c".repeat(22)] });
    await current.closed;
    for (const lane of [second, first]) {
      lane.welcome({ direct: [stale.address], tickets: ["a".repeat(22)] });
      await NodeEvents.EventEmitter.once(lane.admit(), "localSettings");
    }
    await opening;
    NodeAssert.equal(await app.ask(), "relay/read");
    NodeAssert.deepEqual(app.tickets, ["c".repeat(22)]);
    NodeAssert.deepEqual(app.addresses.get(), []);
    NodeAssert.equal(stale.attempts(), 0);
  },
);

NodeTest.test("close stops a relay before TLS and prevents a new open", async (t) => {
  setup(t, "1");
  const relay = await peer(t, "relay");
  const app = await client(t, relay.address);
  const opening = app.open();
  const pending = await relay.next();
  app.close();
  await NodeAssert.rejects(opening, { failure: "unreachable" });
  await pending.closed;
  await NodeAssert.rejects(app.open(), { failure: "unreachable" });
  NodeAssert.equal(relay.attempts(), 1);
});

NodeTest.test(
  "close stops a direct connection awaiting admission and cancels the relay head start",
  async (t) => {
    setup(t);
    const direct = await peer(t, "direct");
    const relay = await peer(t, "relay");
    const app = await client(t, relay.address, true, [direct.address]);
    const opening = app.open();
    const pending = await direct.connect();
    pending.welcome();
    app.close();
    await NodeAssert.rejects(opening, { failure: "unreachable" });
    await pending.closed;
    t.mock.timers.tick(60_000);
    NodeAssert.equal(relay.attempts(), 0);
  },
);

NodeTest.test(
  "a network change stops a pending promotion without disturbing the relay",
  async (t) => {
    const network = setup(t, "1");
    const relay = await peer(t, "relay");
    const direct = await peer(t, "direct");
    const app = await client(t, relay.address);
    await app.pair(relay, { direct: [direct.address], passing: true });
    const candidate = await direct.connect();
    candidate.welcome();
    network.addresses = [B];
    t.mock.timers.tick(2_000);
    await candidate.closed;
    const discovery = await relay.connect();
    discovery.welcome();
    await discovery.closed;
    NodeAssert.equal(await app.ask(), "relay/read");
    NodeAssert.equal(relay.attempts(), 2);
    NodeAssert.equal(direct.attempts(), 1);
  },
);

for (const change of ["expiry", "network change"]) {
  NodeTest.test(
    `a delayed relay failure cannot dial a temporary address after ${change}`,
    async (t) => {
      const network = setup(t, "1");
      const relay = await peer(t, "relay");
      const direct = await peer(t, "direct");
      const app = await client(t, relay.address);
      const lane = await app.pair(relay, { direct: [direct.address], passing: true });
      const better = await direct.connect();
      better.welcome();
      better.admit();
      await lane.closed;
      NodeAssert.equal(await app.ask(), "direct/read");

      // A missed ping selects the relay first. Advance the watcher without yielding a pong.
      for (let i = 0; i < 13; i++) t.mock.timers.tick(2_000);
      await better.closed;
      await app.closed[1];
      const fallback = app.open();
      const requests = await relay.next();
      const sockets = await relay.next();
      if (change === "expiry") t.mock.timers.tick(4_000);
      else network.addresses = [B];
      requests.drop();
      sockets.drop();
      await NodeAssert.rejects(fallback, { failure: "unreachable" });
      NodeAssert.equal(direct.attempts(), 1);
    },
  );
}

NodeTest.test("a direct-only pairing still reports a refused invitation", async (t) => {
  setup(t);
  const direct = await peer(t, "direct");
  const app = await client(t, "", true, [direct.address]);
  const opening = app.open();
  const lane = await direct.connect();
  lane.welcome({ answer: "refused", why: "invite_invalid" });
  await NodeAssert.rejects(opening, { failure: "link-invalid" });
});

NodeTest.test("a temporary direct welcome cannot replace the configured addresses", async (t) => {
  setup(t, "1");
  const relay = await peer(t, "relay");
  const fixed = await peer(t, "direct");
  const temp = await peer(t, "direct");
  const app = await client(t, relay.address, true, [fixed.address]);
  const opening = app.open();
  (await fixed.next()).drop();
  const lane = await relay.connect();
  lane.welcome({ passing: true, direct: [temp.address] });
  lane.admit();
  await opening;
  const better = await temp.connect();
  better.welcome({ direct: [temp.address] });
  better.admit();
  await lane.closed;
  NodeAssert.equal(await app.ask(), "direct/read");
  NodeAssert.deepEqual(app.addresses.get(), [fixed.address]);
});

NodeTest.test(
  "an HTTP-only direct peer cannot displace a relay that carries WebSockets",
  async (t) => {
    setup(t, "1");
    const relay = await peer(t, "relay");
    const direct = await peer(t, "direct");
    const app = await client(t, relay.address, false);
    const opening = app.open();
    const lanes = [await relay.connect(), await relay.connect()];
    for (const lane of lanes) {
      lane.welcome({ direct: [direct.address], passing: true });
      lane.admit();
    }
    await opening;
    const candidates = [await direct.connect(), await direct.connect()];
    for (const candidate of candidates) {
      candidate.welcome();
      candidate.admit({ enableConnectProtocol: false });
    }
    await Promise.race(lanes.map((lane) => lane.closed));
    await Promise.race(candidates.map((candidate) => candidate.closed));
    NodeAssert.equal(await app.ask(), "direct/read");
    const socket = new NodeWS.WebSocket(`ws://127.0.0.1:${app.port}/socket`, {
      perMessageDeflate: false,
    });
    try {
      const [message] = await NodeEvents.EventEmitter.once(socket, "message");
      NodeAssert.equal(String(message), "relay");
    } finally {
      socket.terminate();
    }
    NodeAssert.equal(relay.attempts(), 2);
  },
);

NodeTest.test("closing invalidates a pending open of an existing session", async (t) => {
  setup(t);
  const relay = await peer(t, "relay");
  const app = await client(t, relay.address);
  const lane = await app.pair(relay);
  const reopened = app.open();
  app.close();
  await NodeAssert.rejects(reopened, { failure: "unreachable" });
  await lane.closed;
});

NodeTest.test(
  "a network change during a direct handshake stops it before hello even between polls",
  async (t) => {
    const network = setup(t, "1");
    const relay = await peer(t, "relay");
    const direct = await peer(t, "direct");
    const app = await client(t, relay.address);
    await app.pair(relay, { direct: [direct.address], passing: true });
    const pending = await direct.next();
    network.addresses = [B];
    await NodeAssert.rejects(pending.accept(), /closed before hello/);
    NodeAssert.equal(await app.ask(), "relay/read");
    NodeAssert.equal(relay.attempts(), 1);
  },
);

NodeTest.test("only the newest reply may update routes on the same network", async (t) => {
  setup(t, "1");
  const relay = await peer(t, "relay");
  const stale = await peer(t, "direct");
  const app = await client(t, relay.address, false);
  const opening = app.open();
  const first = await relay.connect();
  const second = await relay.connect();
  second.welcome({ tickets: ["b".repeat(22)] });
  await NodeEvents.EventEmitter.once(second.admit(), "localSettings");
  first.welcome({ direct: [stale.address], tickets: ["a".repeat(22)] });
  await NodeEvents.EventEmitter.once(first.admit(), "localSettings");
  await opening;
  NodeAssert.deepEqual(app.tickets, ["b".repeat(22)]);
  NodeAssert.deepEqual(app.addresses.get(), []);
  NodeAssert.equal(stale.attempts(), 0);
});

NodeTest.test("moving during discovery TLS still asks on the new network", async (t) => {
  const network = setup(t, "1");
  const relay = await peer(t, "relay");
  const app = await client(t, relay.address);
  await app.pair(relay);
  network.addresses = [B];
  t.mock.timers.tick(2_000);
  const pending = await relay.next();
  network.addresses = [C];
  await NodeAssert.rejects(pending.accept(), /closed before hello/);
  t.mock.timers.tick(2_000);
  const discovery = await relay.connect();
  NodeAssert.deepEqual(discovery.hello.here, [C]);
  app.close();
  await discovery.closed;
});

NodeTest.test("a move during pairing waits for the invite before rediscovery", async (t) => {
  const network = setup(t, "1");
  const relay = await peer(t, "relay");
  const stale = await peer(t, "direct");
  const app = await client(t, relay.address);
  const opening = app.open();
  const lane = await relay.connect();
  network.addresses = [B];
  t.mock.timers.tick(2_000);
  lane.welcome({ passing: true, direct: [stale.address] });
  lane.admit();
  await opening;
  const current = await relay.connect();
  NodeAssert.deepEqual(current.hello.here, [B]);
  NodeAssert.equal("invite" in current.hello, false);
  current.welcome();
  await current.closed;
  NodeAssert.equal(stale.attempts(), 0);
  NodeAssert.equal(await app.ask(), "relay/read");
});

NodeTest.test("the hello limit does not hide changes elsewhere on the network", async (t) => {
  const network = setup(t, "1");
  const relay = await peer(t, "relay");
  const app = await client(t, relay.address);
  const here = Array.from({ length: 32 }, (_, i) => `127.0.0.${100 + i}`);
  network.addresses = [...here, ...here, "127.0.0.132"];
  const lane = await app.pair(relay);
  NodeAssert.deepEqual(lane.hello.here, here);
  network.addresses = [...here, ...here, "127.0.0.133"];
  t.mock.timers.tick(2_000);
  const current = await relay.connect();
  NodeAssert.deepEqual(current.hello.here, here);
  current.welcome();
  await current.closed;
});

NodeTest.test("the relay remains usable when the OS cannot list interfaces", async (t) => {
  const network = setup(t, "1");
  const relay = await peer(t, "relay");
  const app = await client(t, relay.address);
  network.unavailable = true;
  const lane = await app.pair(relay);
  NodeAssert.equal("here" in lane.hello, false);
  t.mock.timers.tick(2_000);
  NodeAssert.equal(await app.ask(), "relay/read");
  NodeAssert.equal(relay.attempts(), 1);
  network.unavailable = false;
  t.mock.timers.tick(2_000);
  const current = await relay.connect();
  NodeAssert.deepEqual(current.hello.here, [A]);
  current.welcome();
  await current.closed;
});
