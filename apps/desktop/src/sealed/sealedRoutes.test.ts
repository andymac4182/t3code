import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeHttp2 from "node:http2";

import { it, vi } from "@effect/vitest";

import { generateAppKey, OPEN_TIMEOUT_MS } from "./sealedConnection.ts";
import * as SealedMachines from "./SealedMachines.ts";
import { DIRECT_TIMEOUT_MS, openBestWay } from "./sealedWays.ts";
import { MACHINE } from "./testKeys.ts";
import {
  A,
  B,
  C,
  client,
  desktop,
  invite,
  peer,
  read,
  setup,
  localRequest,
  upgrade,
} from "./test-sealedRoutes.ts";

it.each([
  { pairing: false, opted: false },
  { pairing: false, opted: true },
  { pairing: true, opted: false },
  { pairing: true, opted: true },
])(
  "opens a desktop session with pairing=$pairing and discovery=$opted",
  async ({ pairing, opted }) => {
    const network = setup(opted ? "1" : "0");
    const relay = await peer("relay");
    await using runtime = desktop();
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
      NodeAssert.equal("zstd" in lane.hello, false);
      if (pairing) NodeAssert.equal(lane.hello.name, "test");
      NodeAssert.equal("here" in lane.hello, opted);
      if (opted) NodeAssert.deepEqual(lane.hello.here, [A]);
      lane.welcome({ tickets: ["a".repeat(22)], zstd: true });
      await NodeEvents.EventEmitter.once(lane.admit(), "localSettings");
    }
    const result = await opening;
    NodeAssert.equal(result.type, "open");
    network.addresses = [B];
    vi.advanceTimersByTime(2_000);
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

it("asks for a direct route unless the desktop is told not to", async () => {
  setup();
  vi.unstubAllEnvs();
  const relay = await peer("relay");
  const app = await client(relay.address);
  const opening = app.open();
  const lane = await relay.connect();
  NodeAssert.equal("here" in lane.hello, true);
  lane.welcome();
  lane.admit();
  await opening;
});

it("an unsolicited temporary offer never becomes a saved or dialled route", async () => {
  const network = setup("0");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address);
  const opening = app.open();
  const lane = await relay.connect();
  NodeAssert.equal("here" in lane.hello, false);
  lane.welcome({ direct: [direct.address], passing: true });
  lane.admit();
  await opening;
  network.addresses = [B];
  vi.advanceTimersByTime(2_000);
  NodeAssert.equal(await app.ask(), "relay/read");
  NodeAssert.equal(relay.attempts(), 1);
  NodeAssert.equal(direct.attempts(), 0);
  NodeAssert.deepEqual(app.addresses.get(), []);
});

it.each([
  { legacy: true, answer: "an old welcome" },
  { legacy: false, answer: "an empty address list" },
])("a fixed direct-only link survives $answer", async ({ legacy }) => {
  setup(legacy ? "1" : "0");
  const direct = await peer("direct");
  const app = await client("", true, [direct.address]);
  const opening = app.open();
  const lane = await direct.connect();
  NodeAssert.equal("here" in lane.hello, false);
  lane.welcome(legacy ? {} : { direct: [] });
  lane.admit();
  await opening;
  NodeAssert.equal(await app.ask(), "direct/read");
  NodeAssert.deepEqual(app.addresses.get(), [direct.address]);
});

it("a relay offer belongs to the network at hello, not at the start of TLS", async () => {
  const network = setup("1");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address);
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
});

it("returning to the starting network before a delayed welcome cannot reassign its offer", async () => {
  const network = setup("1");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address);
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
});

it.each(["no admission", "zero capacity"])(
  "a welcome followed by %s leaves the healthy relay in place",
  async (refusal) => {
    setup("1");
    const relay = await peer("relay");
    const direct = await peer("direct");
    const app = await client(relay.address);
    const original = await app.pair(relay, { direct: [direct.address], passing: true });
    let relayClosed = false;
    void original.closed.then(() => {
      relayClosed = true;
    });
    const full = await direct.connect();
    full.welcome();
    if (refusal === "zero capacity") full.admit({ maxConcurrentStreams: 0 });
    else {
      // Advance the temporary offer's lease while letting the healthy relay answer its pings.
      for (let i = 0; i < 6; i++) {
        vi.advanceTimersByTime(5_000);
        NodeAssert.equal(await app.ask(), "relay/read");
      }
    }
    await full.closed;
    NodeAssert.equal(await app.ask(), "relay/read");
    NodeAssert.equal(relayClosed, false);
    NodeAssert.equal(direct.attempts(), 1);
  },
);

it.each([
  { lost: "relay", change: "close" },
  { lost: "direct", change: "close" },
  { lost: "relay", change: "retry" },
  { lost: "direct", change: "retry" },
  { lost: "relay", change: "promotion" },
])(
  "moves new upgrades off $lost on $change while an earlier socket drains",
  async ({ lost, change }) => {
    setup("0");
    const relay = await peer("relay");
    const direct = await peer("direct");
    const initial = lost === "relay" ? relay : direct;
    const other = lost === "relay" ? direct : relay;
    const route = lost === "relay" ? "direct" : "relay";
    const app = await client(relay.address, true, [direct.address]);
    const connect = async (target: typeof relay) => {
      if (target === relay) (await direct.next()).drop();
      const lane = await target.connect();
      lane.welcome();
      return lane;
    };
    const opening = app.open();
    const http = await connect(initial);
    http.admit();
    await opening;
    NodeAssert.equal(await app.ask(), lost + "/read");

    // A route probe starts after 5–6 seconds. Open the socket halfway through
    // so the direct route returns before its first heartbeat.
    if (change === "promotion") vi.advanceTimersByTime(3_000);
    // The connector can lose one carrier several seconds before the other.
    const inFlight = upgrade(app.port, "/in-flight");
    const old = await connect(initial);
    const first = Promise.withResolvers<NodeHttp2.ServerHttp2Stream>();
    old.admit(undefined, (stream) => {
      stream.respond({ ":status": 200 });
      first.resolve(stream);
      if (stream.id !== 1) stream.write(Buffer.from([0x81, 0x03, 0x6f, 0x6c, 0x64]));
    });
    const pending = await first.promise;
    if (change === "promotion") {
      vi.advanceTimersByTime(3_000);
      (await connect(other)).admit();
      await http.closed;
      NodeAssert.equal(await app.ask(), route + "/read");
    } else {
      if (change === "retry") {
        // The HTTP retry can see a closing HTTP/2 session before its close event.
        app.listener.prependOnceListener("request", app.closeFirstSession);
      } else {
        http.drop();
        await app.closed[0];
      }
      const read = app.ask();
      (await connect(other)).admit();
      NodeAssert.equal(await read, route + "/read");
    }

    const fresh = upgrade(app.port, "/new");
    const winner = await Promise.race([fresh.message, connect(other)]);
    NodeAssert.ok(typeof winner !== "string", "sent a fresh upgrade to the failed route");
    winner.admit();
    NodeAssert.equal(await fresh.message, route);
    pending.write(Buffer.from([0x81, 0x02, 0x6f, 0x6b]));
    NodeAssert.equal(await inFlight.message, "ok");
    inFlight.cancel();
    await old.closed;
    NodeAssert.deepEqual(initial.submitted, ["GET /read", "CONNECT /in-flight"]);
    NodeAssert.deepEqual(other.submitted, ["GET /read", "CONNECT /new"]);
  },
);

it("keeps an upload on the relay when the socket fails over first and sends new reads direct", async () => {
  setup("0");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address, true, [direct.address]);
  const opening = app.open();
  (await direct.next()).drop();
  const http = await relay.connect();
  const uploaded = Promise.withResolvers<NodeHttp2.ServerHttp2Stream>();
  const body = Buffer.alloc(256 * 1024, 0x2a);
  const received: Buffer[] = [];
  http.welcome();
  http.admit(undefined, (stream) => {
    if (stream.id !== 1) {
      stream.end("stale");
      return;
    }
    stream.on("data", (chunk: Buffer) => received.push(chunk));
    stream.once("end", () => uploaded.resolve(stream));
  });
  await opening;
  const write = localRequest(app.port, "POST", "/upload", body);
  const pending = await uploaded.promise;
  const before = upgrade(app.port);
  (await direct.next()).drop();
  const socket = await relay.connect();
  socket.welcome();
  socket.admit();
  NodeAssert.equal(await before.message, "relay");
  socket.drop();
  await app.closed[1];

  const after = upgrade(app.port);
  const replacement = await direct.connect();
  replacement.welcome();
  replacement.admit();
  NodeAssert.equal(await after.message, "direct");
  const read = app.ask();
  const next = await Promise.race([read, direct.connect()]);
  NodeAssert.ok(typeof next !== "string", "sent a fresh read to the failed route");
  next.welcome();
  next.admit();
  NodeAssert.equal(await read, "direct/read");

  NodeAssert.deepEqual(Buffer.concat(received), body);
  pending.respond({ ":status": 204 });
  pending.end();
  NodeAssert.equal(await write.status, 204);
  await http.closed;
  NodeAssert.deepEqual(relay.submitted, ["POST /upload", "CONNECT /socket"]);
  NodeAssert.deepEqual(direct.submitted, ["CONNECT /socket", "GET /read"]);
});

it("returns to fixed direct access on the same network while the relay still works", async () => {
  setup("0");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address, true, [direct.address]);
  const opening = app.open();
  (await direct.next()).drop();
  const relayed = await relay.connect();
  relayed.welcome();
  relayed.admit();
  await opening;
  NodeAssert.equal(await app.ask(), "relay/read");

  vi.advanceTimersByTime(6_000);
  const recovered = await direct.connect();
  recovered.welcome();
  NodeAssert.equal(await app.ask(), "relay/read");
  recovered.admit();
  await relayed.closed;
  NodeAssert.equal(await app.ask(), "direct/read");
  NodeAssert.equal(direct.attempts(), 2);
  NodeAssert.equal(relay.attempts(), 1);
});

it("keeps new sockets on the working relay if only direct HTTP recovers", async () => {
  setup("0");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address, true, [direct.address]);
  const opening = app.open();
  (await direct.next()).drop();
  const http = await relay.connect();
  http.welcome();
  http.admit();
  await opening;

  vi.advanceTimersByTime(3_000);
  const current = upgrade(app.port);
  (await direct.next()).drop();
  const sockets = await relay.connect();
  sockets.welcome();
  sockets.admit();
  NodeAssert.equal(await current.message, "relay");

  vi.advanceTimersByTime(3_000);
  const recovered = await direct.connect();
  recovered.welcome();
  recovered.admit({ enableConnectProtocol: false });
  await http.closed;
  NodeAssert.equal(await app.ask(), "direct/read");

  const next = upgrade(app.port, "/new");
  NodeAssert.equal(await Promise.race([next.message, direct.next().then(() => "redial")]), "relay");
  NodeAssert.deepEqual(relay.submitted, ["CONNECT /socket", "CONNECT /new"]);
});

it("retries a temporary direct offer on the same network before its lease expires", async () => {
  setup("1");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address);
  const relayed = await app.pair(relay, { direct: [direct.address], passing: true });
  const first = await direct.next();
  first.drop();
  await first.closed;
  NodeAssert.equal(await app.ask(), "relay/read");

  vi.advanceTimersByTime(6_000);
  const recovered = await direct.connect();
  recovered.welcome();
  recovered.admit();
  await relayed.closed;
  NodeAssert.equal(await app.ask(), "direct/read");
  NodeAssert.deepEqual(app.addresses.get(), []);
});

it.each(["delayed", "lost"])(
  "submits an upload once when its heartbeat is %s",
  async (heartbeat) => {
    setup("0");
    const relay = await peer("relay");
    const app = await client(relay.address);
    const opening = app.open();
    const lane = await relay.connect();
    const received = Promise.withResolvers<NodeHttp2.ServerHttp2Stream>();
    const body = Buffer.alloc(640 * 1024, 42);
    let bytes = 0;
    lane.welcome();
    lane.admit(undefined, (stream) => {
      stream.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
      });
      stream.once("end", () => received.resolve(stream));
    });
    await opening;

    const write = localRequest(app.port, "POST", "/attachment", body);
    const stream = await received.promise;
    // No round trip can finish while the clock advances. The heartbeat shares the
    // ordered connection with the upload and its reply can be delayed behind it.
    vi.advanceTimersByTime(8_000);
    if (heartbeat === "delayed") {
      stream.respond({ ":status": 204 });
      stream.end();
      NodeAssert.equal(await write.status, 204);
    } else {
      vi.advanceTimersByTime(12_000);
      await lane.closed;
      NodeAssert.equal(await write.status, 502);
    }
    NodeAssert.equal(bytes, body.length);
    NodeAssert.deepEqual(relay.submitted, ["POST /attachment"]);
  },
);

it.each(["closed", "open"])(
  "detects a stall after an upload whose response stays %s without repeating a write",
  async (response) => {
    setup("0");
    const direct = await peer("direct");
    const relay = await peer("relay");
    const app = await client(relay.address, true, [direct.address]);
    const opening = app.open();
    const lane = await direct.connect();
    const submitted = Promise.withResolvers<void>();
    lane.welcome();
    lane.admit(undefined, (stream) => {
      if (direct.submitted.length === 1) {
        stream.once("end", () => {
          stream.respond({ ":status": 200 });
          if (response === "closed") stream.end();
        });
        stream.resume();
        return;
      }
      if (direct.submitted.at(-1) === "GET /ready") {
        stream.respond({ ":status": 204 });
        stream.end();
        return;
      }
      submitted.resolve();
    });
    await opening;

    // Progress from the previous stream must not extend this request's heartbeat.
    const upload = localRequest(app.port, "POST", "/upload", Buffer.alloc(128 * 1024, 42));
    NodeAssert.equal(await upload.status, 200);
    // If the streams overlap, the second response proves the earlier bytes reached the host.
    if (response === "open") {
      NodeAssert.equal(await localRequest(app.port, "GET", "/ready").status, 204);
    }
    const write = localRequest(app.port, "POST", "/once");
    await submitted.promise;
    vi.advanceTimersByTime(8_000);
    await lane.closed;
    NodeAssert.equal(await write.status, 502);

    const next = app.ask();
    for (let lane = 0; lane < 2; lane++) {
      const backup = await relay.connect();
      backup.welcome();
      backup.admit();
    }
    NodeAssert.equal(await next, "relay/read");
    NodeAssert.deepEqual(
      direct.submitted.filter((path) => path.startsWith("POST ")),
      ["POST /upload", "POST /once"],
    );
    NodeAssert.deepEqual(relay.submitted, ["GET /read"]);
  },
);

it("delayed relay failure resolves direct addresses on the new network", async () => {
  const network = setup("1");
  const relay = await peer("relay");
  const stale = await peer("direct");
  const fixed = await peer("direct");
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

it("closing during discovery cancels the connection and prevents late writes", async () => {
  const network = setup("1");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address);
  const lane = await app.pair(relay);
  network.addresses = [B];
  vi.advanceTimersByTime(2_000);
  const pending = await relay.connect();
  app.close();
  app.close();
  pending.welcome({ tickets: ["b".repeat(22)], direct: [direct.address] });
  await Promise.all([lane.closed, pending.closed]);
  await NodeAssert.rejects(app.open(), { failure: "unreachable" });
  network.addresses = [C];
  vi.advanceTimersByTime(60_000);
  NodeAssert.deepEqual(app.tickets, []);
  NodeAssert.deepEqual(app.addresses.get(), []);
  NodeAssert.equal(direct.attempts(), 0);
  NodeAssert.equal(relay.attempts(), 2);
});

it("network changes cancel discovery and obsolete welcomes cannot replace newer state", async () => {
  const network = setup("1");
  const relay = await peer("relay");
  const stale = await peer("direct");
  const app = await client(relay.address, false);
  const opening = app.open();
  const first = await relay.connect();
  const second = await relay.connect();
  network.addresses = [B];
  vi.advanceTimersByTime(2_000);
  const superseded = await relay.connect();
  NodeAssert.deepEqual(superseded.hello.here, [B]);
  network.addresses = [A];
  vi.advanceTimersByTime(2_000);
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
});

it("close stops a relay before TLS and prevents a new open", async () => {
  setup("1");
  const relay = await peer("relay");
  const app = await client(relay.address);
  const opening = app.open();
  const pending = await relay.next();
  app.close();
  await NodeAssert.rejects(opening, { failure: "unreachable" });
  await pending.closed;
  await NodeAssert.rejects(app.open(), { failure: "unreachable" });
  NodeAssert.equal(relay.attempts(), 1);
});

it("close stops a direct connection awaiting admission and cancels the relay head start", async () => {
  setup();
  const direct = await peer("direct");
  const relay = await peer("relay");
  const app = await client(relay.address, true, [direct.address]);
  const opening = app.open();
  const pending = await direct.connect();
  pending.welcome();
  app.close();
  await NodeAssert.rejects(opening, { failure: "unreachable" });
  await pending.closed;
  vi.advanceTimersByTime(60_000);
  NodeAssert.equal(relay.attempts(), 0);
});

it("a network change stops a pending promotion without disturbing the relay", async () => {
  const network = setup("1");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address);
  await app.pair(relay, { direct: [direct.address], passing: true });
  const candidate = await direct.connect();
  candidate.welcome();
  network.addresses = [B];
  vi.advanceTimersByTime(2_000);
  await candidate.closed;
  const discovery = await relay.connect();
  discovery.welcome();
  await discovery.closed;
  NodeAssert.equal(await app.ask(), "relay/read");
  NodeAssert.equal(relay.attempts(), 2);
  NodeAssert.equal(direct.attempts(), 1);
});

it.each(["expiry", "network change"])(
  "a delayed relay failure cannot dial a temporary address after %s",
  async (change) => {
    const network = setup("1");
    const relay = await peer("relay");
    const direct = await peer("direct");
    const app = await client(relay.address);
    const lane = await app.pair(relay, { direct: [direct.address], passing: true });
    const better = await direct.connect();
    better.welcome();
    better.admit();
    await lane.closed;
    NodeAssert.equal(await app.ask(), "direct/read");

    // A missed ping selects the relay first. Advance the watcher without yielding a pong.
    for (let i = 0; i < 13; i++) vi.advanceTimersByTime(2_000);
    await better.closed;
    await app.closed[1];
    const fallback = app.open();
    const requests = await relay.next();
    const sockets = await relay.next();
    if (change === "expiry") vi.advanceTimersByTime(4_000);
    else network.addresses = [B];
    requests.drop();
    sockets.drop();
    await NodeAssert.rejects(fallback, { failure: "unreachable" });
    NodeAssert.equal(direct.attempts(), 1);
  },
);

it.each(["before the dial", "during admission"])(
  "an unsent read retry uses the relay when a temporary address expires %s",
  async (stage) => {
    const network = setup("1");
    const relay = await peer("relay");
    const direct = await peer("direct");
    const app = await client(relay.address);
    const original = await app.pair(relay, { direct: [direct.address], passing: true });
    const promoted = await direct.connect();
    promoted.welcome();
    promoted.admit();
    await original.closed;
    promoted.drop();
    await app.closed[1];
    vi.advanceTimersByTime(27_000);
    const read = localRequest(app.port, "GET", "/pending");
    for (const dial of [await direct.next(), await direct.next()]) dial.drop();
    const failed = [await relay.next(), await relay.next()];
    if (stage === "before the dial") vi.advanceTimersByTime(3_000);
    for (const dial of failed) dial.drop();
    if (stage === "during admission") {
      const pending = await direct.connect();
      pending.welcome({ tickets: ["a".repeat(22)] });
      vi.advanceTimersByTime(3_000);
      await pending.closed;
    }
    const fallback = await relay.connect();
    fallback.welcome();
    fallback.admit();
    NodeAssert.equal(await read.status, 200);
    NodeAssert.deepEqual(relay.submitted, ["GET /pending"]);
    NodeAssert.deepEqual(direct.submitted, []);
    NodeAssert.deepEqual(app.tickets, []);
    NodeAssert.equal(direct.attempts(), stage === "before the dial" ? 3 : 4);
    NodeAssert.equal(network.relayDials, 4);
  },
);

it.each([
  { pairing: true, why: "invite_invalid", failure: "link-invalid" },
  { pairing: false, why: "not_approved", failure: "not-approved" },
])("a direct-only refusal preserves $failure", async ({ pairing, why, failure }) => {
  setup();
  const direct = await peer("direct");
  const app = await client("", pairing, [direct.address]);
  const refused = NodeAssert.rejects(app.open(), { failure });
  for (let i = 0; i < (pairing ? 1 : 2); i++) {
    const lane = await direct.connect();
    NodeAssert.equal("invite" in lane.hello, pairing);
    lane.welcome({ answer: "refused", why });
  }
  await refused;
  NodeAssert.deepEqual(direct.submitted, []);
});

it("a temporary direct welcome cannot replace the configured addresses", async () => {
  setup("1");
  const relay = await peer("relay");
  const fixed = await peer("direct");
  const temp = await peer("direct");
  const app = await client(relay.address, true, [fixed.address]);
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

it("an HTTP-only direct peer cannot displace a relay that carries WebSockets", async () => {
  setup("1");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address, false);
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
  NodeAssert.equal(await upgrade(app.port).message, "relay");
  NodeAssert.equal(relay.attempts(), 2);
});

it("closing invalidates a pending open of an existing session", async () => {
  setup();
  const relay = await peer("relay");
  const app = await client(relay.address);
  const lane = await app.pair(relay);
  const reopened = app.open();
  app.close();
  await NodeAssert.rejects(reopened, { failure: "unreachable" });
  await lane.closed;
});

it("a network change during a direct handshake stops it before hello even between polls", async () => {
  const network = setup("1");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address);
  await app.pair(relay, { direct: [direct.address], passing: true });
  const pending = await direct.next();
  network.addresses = [B];
  await NodeAssert.rejects(pending.accept(), /closed before hello/);
  NodeAssert.equal(await app.ask(), "relay/read");
  NodeAssert.equal(relay.attempts(), 1);
});

it.each([false, true])(
  "only the newest relay reply updates routes with discovery=%s",
  async (opted) => {
    setup(opted ? "1" : "0");
    const relay = await peer("relay");
    const stale = await peer("direct");
    const app = await client(relay.address, false);
    const opening = app.open();
    const first = await relay.connect();
    const second = await relay.connect();
    NodeAssert.equal("here" in first.hello, opted);
    NodeAssert.equal("here" in second.hello, opted);
    second.welcome({ direct: [], tickets: ["b".repeat(22)] });
    await NodeEvents.EventEmitter.once(second.admit(), "localSettings");
    first.welcome({ direct: [stale.address], tickets: ["a".repeat(22)] });
    await NodeEvents.EventEmitter.once(first.admit(), "localSettings");
    await opening;
    NodeAssert.deepEqual(app.tickets, ["b".repeat(22)]);
    NodeAssert.deepEqual(app.addresses.get(), []);
    NodeAssert.equal(stale.attempts(), 0);
  },
);

it("an HTTP relay expanding the fixed list keeps the original probe without redialling it", async () => {
  setup();
  const relay = await peer("relay");
  const fixed = await peer("direct");
  const added = await peer("direct");
  const app = await client(relay.address, true, [fixed.address]);
  const opening = app.open();
  const original = await fixed.connect();
  original.welcome();
  vi.advanceTimersByTime(250);
  const requests = await relay.connect();
  requests.welcome({ direct: [fixed.address, added.address] });
  requests.admit();
  await opening;
  const next = await added.connect();
  next.welcome();
  original.admit();
  await Promise.all([requests.closed, next.closed]);
  NodeAssert.equal(await app.ask(), "direct/read");
  NodeAssert.deepEqual(app.addresses.get(), [fixed.address, added.address]);
  NodeAssert.equal(fixed.attempts(), 1);
  NodeAssert.equal(added.attempts(), 1);
  NodeAssert.deepEqual(fixed.submitted, ["GET /read"]);
  NodeAssert.deepEqual(added.submitted, []);
  NodeAssert.deepEqual(relay.submitted, []);
});

it("a withdrawn fixed address cannot promote or publish its earlier welcome", async () => {
  setup();
  const relay = await peer("relay");
  const fixed = await peer("direct");
  const app = await client(relay.address, true, [fixed.address]);
  const opening = app.open();
  const candidate = await fixed.connect();
  candidate.welcome({ direct: [fixed.address], tickets: ["a".repeat(22)] });
  vi.advanceTimersByTime(250);
  const lane = await relay.connect();
  lane.welcome({ direct: [], tickets: ["b".repeat(22)] });
  lane.admit();
  await opening;
  NodeAssert.deepEqual(app.addresses.get(), []);
  candidate.admit();
  NodeAssert.equal(
    await Promise.race([candidate.closed.then(() => "fixed"), lane.closed.then(() => "relay")]),
    "fixed",
  );
  NodeAssert.equal(await app.ask(), "relay/read");
  NodeAssert.deepEqual(app.addresses.get(), []);
  NodeAssert.deepEqual(app.tickets, ["b".repeat(22)]);
  NodeAssert.equal(relay.attempts(), 1);
});

async function pendingCaller(app: Awaited<ReturnType<typeof client>>, socket: boolean) {
  const accepted = NodeEvents.EventEmitter.once(app.listener, socket ? "upgrade" : "request");
  const pending = socket
    ? upgrade(app.port, "/abandoned")
    : localRequest(app.port, "DELETE", "/abandoned");
  const [, response] = await accepted;
  return {
    cancel: async () => {
      const closed = NodeEvents.EventEmitter.once(response, socket ? "end" : "close");
      pending.cancel();
      await closed;
    },
  };
}

it.each([
  { first: "requests", retained: true, fallback: "none" },
  { first: "sockets", retained: true, fallback: "none" },
  { first: "requests", retained: false, fallback: "none" },
  { first: "sockets", retained: false, fallback: "none" },
  { first: "requests", retained: false, fallback: "dropped" },
  { first: "sockets", retained: false, fallback: "dropped" },
  { first: "requests", retained: false, fallback: "silent" },
  { first: "sockets", retained: false, fallback: "silent" },
])(
  "updates fixed routes with $first admitted first, retained=$retained and fallback=$fallback",
  async ({ first, retained, fallback }) => {
    const network = setup();
    const named = fallback !== "none";
    const relay = named ? await peer("relay") : undefined;
    const direct = await peer("direct");
    const added = await peer("direct");
    const app = await client(relay?.address ?? "", true, [direct.address]);
    // Establish the lane identities before racing their admissions.
    const original = await app.pair(direct);
    const socket = upgrade(app.port);
    const sockets = await direct.connect();
    original.drop();
    await app.closed[0];
    const opening = app.open().then(
      () => "opened",
      () => "failed",
    );
    const requests = await direct.connect();
    const received = NodeEvents.EventEmitter.once(app.listener, "request");
    const mutation = localRequest(app.port, "DELETE", "/change");
    await received;
    const httpFirst = first === "requests";
    const abandoned = named ? await pendingCaller(app, httpFirst) : undefined;
    // Another window can open after the list changes but before the old dial has closed.
    const reopening = app.updated
      .then(() => app.open())
      .then(
        () => "opened",
        () => "failed",
      );
    const [winner, waiting] = httpFirst ? [requests, sockets] : [sockets, requests];
    const updated = retained ? [direct.address, added.address] : [added.address];
    waiting.welcome({ direct: [direct.address], tickets: ["a".repeat(22)] });
    winner.welcome({ direct: updated, tickets: ["b".repeat(22)] });
    winner.admit();
    if (httpFirst) NodeAssert.equal(await mutation.status, 200);
    else NodeAssert.equal(await socket.message, "direct");
    NodeAssert.deepEqual(app.addresses.get(), updated);
    if (retained) {
      waiting.admit();
    } else {
      await waiting.closed;
      const pending = await relay?.next();
      if (fallback === "dropped") pending?.drop();
      const next = await Promise.race([added.connect(), httpFirst ? socket.message : opening]);
      NodeAssert.ok(typeof next === "object", `pending caller finished early: ${next}`);
      NodeAssert.equal("invite" in next.hello, false);
      NodeAssert.equal("here" in next.hello, false);
      next.welcome();
      vi.advanceTimersByTime(fallback === "silent" ? 3_900 : 250);
      await abandoned?.cancel();
      next.admit();
      await pending?.closed;
    }
    NodeAssert.equal(await opening, "opened");
    NodeAssert.equal(await reopening, "opened");
    NodeAssert.equal(await mutation.status, 200);
    NodeAssert.equal(await socket.message, "direct");
    const calls = httpFirst
      ? ["DELETE /change", "CONNECT /socket"]
      : ["CONNECT /socket", "DELETE /change"];
    NodeAssert.deepEqual(direct.submitted, retained ? calls : calls.slice(0, 1));
    NodeAssert.deepEqual(added.submitted, retained ? [] : calls.slice(1));
    NodeAssert.equal(added.attempts(), retained ? 0 : 1);
    NodeAssert.equal(network.relayDials, named ? 1 : 0);
    if (relay) NodeAssert.deepEqual(relay.submitted, []);
    NodeAssert.deepEqual(app.addresses.get(), updated);
    NodeAssert.deepEqual(app.tickets, ["b".repeat(22)]);
  },
);

async function missedDirectPing(flag?: string, retained?: string) {
  const network = setup(flag);
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address, true, [direct.address]);
  const original = await app.pair(direct, retained ? { direct: [direct.address, retained] } : {});
  vi.advanceTimersByTime(26_000);
  await original.closed;
  await app.closed[0];
  return { app, direct, relay, network };
}

async function recoverBoth(
  method: string,
  options: { flag?: string; setupMs?: number; retained?: string } = {},
) {
  const state = await missedDirectPing(options.flag, options.retained);
  const { app, relay } = state;
  state.network.relaySetupMs = options.setupMs ?? 0;
  const requested = NodeEvents.EventEmitter.once(app.listener, "request");
  const upgraded = NodeEvents.EventEmitter.once(app.listener, "upgrade");
  const request = localRequest(app.port, method, "/once");
  await requested;
  const socket = upgrade(app.port);
  await upgraded;
  const pending = [await relay.next(), await relay.next()];
  return { ...state, request, socket, pending };
}

it("a silent preferred relay leaves time for one direct submission per lane including setup", async () => {
  const { direct, relay, network, request, socket, pending } = await recoverBoth("POST", {
    setupMs: 250,
  });
  vi.advanceTimersByTime(11_000 - network.relayDials * network.relaySetupMs);
  const candidates = [await direct.connect(), await direct.connect()];
  for (const candidate of candidates) {
    NodeAssert.equal("here" in candidate.hello, false);
    NodeAssert.equal("invite" in candidate.hello, false);
    candidate.welcome();
  }
  vi.advanceTimersByTime(3_900);
  for (const candidate of candidates) candidate.admit();
  NodeAssert.equal(await request.status, 200);
  NodeAssert.equal(await socket.message, "direct");
  await Promise.all(pending.map((lane) => lane.closed));
  NodeAssert.deepEqual(direct.submitted.sort(), ["CONNECT /socket", "POST /once"]);
  NodeAssert.deepEqual(relay.submitted, []);
  NodeAssert.equal(direct.attempts(), 3);
  NodeAssert.equal(network.relayDials, 2);
});

it.each(["hello", "welcome"])(
  "a preferred relay stalled after %s keeps the direct fallback available",
  async (stage) => {
    const { app, direct, relay, request, socket, pending } = await recoverBoth("POST");
    const opening = app.open();
    for (const attempt of pending) {
      const lane = await attempt.accept();
      NodeAssert.equal("here" in lane.hello, false);
      if (stage === "welcome") lane.welcome({ direct: [], tickets: ["s".repeat(22)] });
    }
    vi.advanceTimersByTime(11_000);
    for (const lane of [await direct.connect(), await direct.connect()]) {
      lane.welcome();
      lane.admit();
    }
    await opening;
    await Promise.all(pending.map((attempt) => attempt.closed));
    NodeAssert.equal(await request.status, 200);
    NodeAssert.equal(await socket.message, "direct");
    NodeAssert.deepEqual(direct.submitted.sort(), ["CONNECT /socket", "POST /once"]);
    NodeAssert.deepEqual(relay.submitted, []);
    NodeAssert.deepEqual(app.addresses.get(), [direct.address]);
    NodeAssert.deepEqual(app.tickets, []);
  },
);

it("an authenticated refusal on the preferred relay stops the fallback", async () => {
  const { app, direct, relay } = await missedDirectPing();
  const refused = NodeAssert.rejects(app.open(), { failure: "not-approved" });
  for (const lane of [await relay.connect(), await relay.connect()]) {
    lane.welcome({ answer: "refused", why: "not_approved" });
    await lane.closed;
  }
  await refused;
  vi.advanceTimersByTime(15_000);
  NodeAssert.equal(direct.attempts(), 1);
  NodeAssert.deepEqual(relay.submitted, []);
});

it.each([false, true])(
  "the preferred relay wins with direct admission pending=%s",
  async (late) => {
    const { app, direct, relay, request, socket, pending } = await recoverBoth(
      "POST",
      late ? { flag: "1" } : {},
    );
    vi.advanceTimersByTime(late ? 11_000 : 10_900);
    const candidates = late ? [await direct.connect(), await direct.connect()] : [];
    for (const candidate of candidates)
      candidate.welcome({ direct: [], tickets: ["d".repeat(22)] });
    for (const attempt of pending) {
      const winner = await attempt.accept();
      NodeAssert.equal("here" in winner.hello, late);
      if (late) NodeAssert.deepEqual(winner.hello.here, [A]);
      winner.welcome();
      winner.admit();
    }
    NodeAssert.equal(await request.status, 200);
    NodeAssert.equal(await socket.message, "relay");
    await Promise.all(candidates.map((candidate) => candidate.closed));
    vi.advanceTimersByTime(5_000);
    NodeAssert.equal(await app.ask(), "relay/read");
    NodeAssert.equal(direct.attempts(), late ? 3 : 1);
    NodeAssert.deepEqual(direct.submitted, []);
    NodeAssert.deepEqual(relay.submitted.sort(), ["CONNECT /socket", "GET /read", "POST /once"]);
    NodeAssert.deepEqual(app.addresses.get(), [direct.address]);
    NodeAssert.deepEqual(app.tickets, []);
  },
);

it.each(["admitted", "expired"])(
  "a relay-first read retry counts setup against the original deadline when %s",
  async (outcome) => {
    const { network, direct, relay, request, socket, pending } = await recoverBoth("GET", {
      setupMs: 250,
    });
    vi.advanceTimersByTime(9_000 - network.relayDials * network.relaySetupMs);
    for (const attempt of pending) attempt.drop();
    for (const attempt of [await direct.next(), await direct.next()]) attempt.drop();
    NodeAssert.equal(await socket.message, "lost");
    const retry = await relay.next();
    vi.advanceTimersByTime(2_000 - network.relaySetupMs);
    const backup = await direct.connect();
    backup.welcome();
    if (outcome === "expired") {
      vi.advanceTimersByTime(DIRECT_TIMEOUT_MS);
      await backup.closed;
    } else {
      vi.advanceTimersByTime(3_900);
      backup.admit();
    }
    NodeAssert.equal(await request.status, outcome === "expired" ? 502 : 200);
    await retry.closed;
    NodeAssert.equal(network.relayDials, 3);
    NodeAssert.equal(direct.attempts(), 4);
    NodeAssert.deepEqual(direct.submitted, outcome === "expired" ? [] : ["GET /once"]);
    NodeAssert.deepEqual(relay.submitted, []);
  },
);

it.each([
  { method: "GET", outcome: "admitted" },
  { method: "HEAD", outcome: "admitted" },
  { method: "GET", outcome: "expired" },
])(
  "the unsent $method retry gets one new address within its original deadline when $outcome",
  async ({ method, outcome }) => {
    const retained = await peer("direct");
    const added = await peer("direct");
    const { app, direct, relay, request, socket, pending } = await recoverBoth(method, {
      retained: retained.address,
    });
    for (const attempt of pending) attempt.drop();
    for (const address of [direct, retained]) {
      (await address.next()).drop();
      (await address.next()).drop();
    }
    NodeAssert.equal(await socket.message, "lost");
    const retry = await relay.next();
    vi.advanceTimersByTime(10_000);
    const live = upgrade(app.port, "/live");
    (await relay.next()).drop();
    const winner = await direct.connect();
    const competing = await retained.connect();
    vi.advanceTimersByTime(1_000);
    const withdrawn = await direct.connect();
    const kept = await retained.connect();
    withdrawn.welcome();
    kept.welcome();
    vi.advanceTimersByTime(1_000);
    winner.welcome({ direct: [retained.address, added.address] });
    winner.admit();
    NodeAssert.equal(await live.message, "direct");
    await Promise.all([competing.closed, withdrawn.closed]);
    vi.advanceTimersByTime(250);
    const next = await added.connect();
    next.welcome();
    const expired = outcome === "expired";
    vi.advanceTimersByTime(DIRECT_TIMEOUT_MS - (expired ? 1_250 : 1_350));
    if (expired) await next.closed;
    else next.admit();
    NodeAssert.equal(await request.status, expired ? 502 : 200);
    await Promise.all([retry.closed, kept.closed]);
    NodeAssert.equal(added.attempts(), 1);
    NodeAssert.equal(retained.attempts(), 4);
    NodeAssert.equal(direct.attempts(), 5);
    NodeAssert.equal(relay.attempts(), 4);
    NodeAssert.deepEqual(added.submitted, expired ? [] : [method + " /once"]);
    NodeAssert.deepEqual(direct.submitted, ["CONNECT /live"]);
    NodeAssert.deepEqual(retained.submitted, []);
    NodeAssert.deepEqual(relay.submitted, []);
  },
);

it.each([
  { first: "GET", later: "HEAD", expires: false },
  { first: "HEAD", later: "GET", expires: false },
  { first: "GET", later: "HEAD", expires: true },
])(
  "an expired $first leaves the shared retry available to $later, expires=$expires",
  async ({ first, later, expires }) => {
    const { app, direct, relay } = await missedDirectPing();
    const added = await peer("direct");
    const early = localRequest(app.port, first, "/expired");
    const initial = [await relay.next(), await relay.next()];
    vi.advanceTimersByTime(5_000);
    const joined = NodeEvents.EventEmitter.once(app.listener, "request");
    const live = localRequest(app.port, later, "/later");
    await joined;
    vi.advanceTimersByTime(5_000);
    for (const attempt of initial) attempt.drop();
    (await direct.next()).drop();
    const retry = await relay.next();
    vi.advanceTimersByTime(1_000);
    const backup = await direct.next();
    backup.drop();
    await backup.closed;
    vi.advanceTimersByTime(DIRECT_TIMEOUT_MS);
    NodeAssert.equal(await early.status, 502);

    vi.advanceTimersByTime(1_000);
    const socket = upgrade(app.port);
    const sibling = await relay.connect();
    // Start late enough that the caller expires before the direct timer.
    if (expires) vi.advanceTimersByTime(500);
    sibling.welcome({ direct: [added.address] });
    sibling.admit();
    NodeAssert.equal(await socket.message, "relay");
    const next = await added.connect();
    next.welcome();
    vi.advanceTimersByTime(expires ? 3_500 : 3_900);
    if (expires) await next.closed;
    else next.admit();
    NodeAssert.equal(await live.status, expires ? 502 : 200);
    await retry.closed;
    NodeAssert.deepEqual(direct.submitted, []);
    NodeAssert.deepEqual(added.submitted, expires ? [] : [later + " /later"]);
    NodeAssert.deepEqual(relay.submitted, ["CONNECT /socket"]);
    NodeAssert.equal(added.attempts(), 1);
    NodeAssert.equal(direct.attempts(), 3);
    NodeAssert.equal(relay.attempts(), 4);
  },
);

it("the last cancelled caller stops pending relays before a backup can open", async () => {
  const { app, direct, relay } = await missedDirectPing();
  const abandoned = await pendingCaller(app, false);
  const relays = [await relay.next(), await relay.next()];
  await abandoned.cancel();
  vi.advanceTimersByTime(11_000);
  const result = await Promise.race([
    Promise.all(relays.map((lane) => lane.closed)).then(() => "closed"),
    direct.next().then(() => "dialled"),
  ]);
  NodeAssert.equal(result, "closed");
  NodeAssert.equal(direct.attempts(), 1);
  NodeAssert.deepEqual(relay.submitted, []);
});

it.each([false, true])(
  "the preferred relay backup keeps a live caller when another cancels, socket=%s",
  async (socket) => {
    const { app, direct, relay } = await missedDirectPing();
    const abandoned = await pendingCaller(app, socket);
    const relays = [await relay.next(), await relay.next()];
    const joined = NodeEvents.EventEmitter.once(app.listener, socket ? "upgrade" : "request");
    const live = socket
      ? upgrade(app.port, "/live").message
      : localRequest(app.port, "POST", "/live").status;
    await joined;
    vi.advanceTimersByTime(11_000);
    const backup = await direct.connect();
    backup.welcome();
    await abandoned.cancel();
    backup.admit();
    NodeAssert.equal(await live, socket ? "direct" : 200);
    await Promise.all(relays.map((lane) => lane.closed));
    NodeAssert.equal(direct.attempts(), 2);
    NodeAssert.deepEqual(direct.submitted, [socket ? "CONNECT /live" : "POST /live"]);
    NodeAssert.deepEqual(relay.submitted, []);
  },
);

it.each(["local cancellation", "gateway closure"])(
  "%s stops both sides of a relay-first race during direct admission",
  async (reason) => {
    const { app, direct, relay, request, socket, pending, network } = await recoverBoth("DELETE");
    vi.advanceTimersByTime(11_000);
    const backups = [await direct.connect(), await direct.connect()];
    for (const candidate of backups) candidate.welcome({ direct: [], tickets: ["s".repeat(22)] });
    if (reason === "gateway closure") app.close();
    else {
      request.cancel();
      socket.cancel();
    }
    NodeAssert.equal(await request.status, undefined);
    NodeAssert.equal(await socket.message, "lost");
    await Promise.all([...pending, ...backups].map((attempt) => attempt.closed));
    vi.advanceTimersByTime(60_000);
    NodeAssert.deepEqual(app.addresses.get(), [direct.address]);
    NodeAssert.deepEqual(app.tickets, []);
    NodeAssert.deepEqual(direct.submitted, []);
    NodeAssert.deepEqual(relay.submitted, []);
    NodeAssert.equal(network.relayDials, 2);
    NodeAssert.equal(direct.attempts(), 3);
  },
);

async function replaceBackup() {
  const state = await recoverBoth("POST");
  const { direct, pending, request, socket } = state;
  const added = await peer("direct");
  vi.advanceTimersByTime(11_000);
  const winner = await direct.connect();
  const withdrawn = await direct.connect();
  withdrawn.welcome({ direct: [direct.address], tickets: ["a".repeat(22)] });
  vi.advanceTimersByTime(1_000);
  winner.welcome({ direct: [added.address] });
  winner.admit();
  await withdrawn.closed;
  const next = await added.connect();
  const closed = await Promise.race(pending.map((lane) => lane.closed.then(() => lane)));
  const remaining = pending.find((lane) => lane !== closed);
  NodeAssert.ok(remaining);
  const first = await Promise.race([request.status, socket.message]);
  NodeAssert.ok(first === 200 || first === "direct");
  return { ...state, winner, added, next, remaining, waitingForSocket: first === 200 };
}

it.each(["direct", "relay"])(
  "the late %s can still win when a sibling withdraws the original backup",
  async (route) => {
    const { app, direct, relay, request, socket, added, next, remaining, waitingForSocket } =
      await replaceBackup();
    next.welcome({ tickets: ["b".repeat(22)] });
    vi.advanceTimersByTime(2_900);
    if (route === "direct") {
      next.admit();
      await remaining.closed;
    } else {
      const late = await remaining.accept();
      late.welcome();
      late.admit();
      await next.closed;
    }
    NodeAssert.equal(await request.status, 200);
    NodeAssert.equal(await socket.message, waitingForSocket ? route : "direct");
    const submitted = [waitingForSocket ? "CONNECT /socket" : "POST /once"];
    NodeAssert.deepEqual(direct.submitted, [waitingForSocket ? "POST /once" : "CONNECT /socket"]);
    NodeAssert.deepEqual(added.submitted, route === "direct" ? submitted : []);
    NodeAssert.deepEqual(relay.submitted, route === "relay" ? submitted : []);
    NodeAssert.equal(added.attempts(), 1);
    NodeAssert.equal(relay.attempts(), 2);
    NodeAssert.deepEqual(app.addresses.get(), [added.address]);
    NodeAssert.deepEqual(app.tickets, route === "direct" ? ["b".repeat(22)] : []);
  },
);

it("only a later caller may use a shared replacement after the original deadline", async () => {
  const { app, added, next, remaining, request, socket, relay, waitingForSocket } =
    await replaceBackup();
  next.welcome();
  const joined = NodeEvents.EventEmitter.once(
    app.listener,
    waitingForSocket ? "upgrade" : "request",
  );
  const live = waitingForSocket
    ? upgrade(app.port, "/live").message
    : localRequest(app.port, "POST", "/live").status;
  await joined;
  vi.advanceTimersByTime(OPEN_TIMEOUT_MS - 12_000);
  NodeAssert.equal(await request.status, waitingForSocket ? 200 : 502);
  NodeAssert.equal(await socket.message, waitingForSocket ? "lost" : "direct");
  await remaining.closed;
  next.admit();
  NodeAssert.equal(await live, waitingForSocket ? "direct" : 200);
  NodeAssert.equal(added.attempts(), 1);
  NodeAssert.deepEqual(added.submitted, [waitingForSocket ? "CONNECT /live" : "POST /live"]);
  NodeAssert.deepEqual(relay.submitted, []);
});

it("cancelling the last waiter stops the replacement and its still silent relay", async () => {
  const { app, added, next, remaining, request, socket, relay, waitingForSocket } =
    await replaceBackup();
  next.welcome({ direct: [], tickets: ["b".repeat(22)] });
  if (waitingForSocket) socket.cancel();
  else request.cancel();
  await Promise.all([remaining.closed, next.closed]);
  vi.advanceTimersByTime(4_000);
  NodeAssert.equal(added.attempts(), 1);
  NodeAssert.equal(relay.attempts(), 2);
  NodeAssert.deepEqual(added.submitted, []);
  NodeAssert.deepEqual(relay.submitted, []);
  NodeAssert.deepEqual(app.addresses.get(), [added.address]);
  NodeAssert.deepEqual(app.tickets, []);
});

it("a second withdrawal during relay recovery cannot start a third selection", async () => {
  const { app, winner, added, next, remaining, request, socket, relay, waitingForSocket } =
    await replaceBackup();
  const latest = await peer("direct");
  next.welcome({ direct: [added.address] });
  winner.drop();
  await Promise.all(app.closed.slice(1, 3));
  const fresh = waitingForSocket
    ? localRequest(app.port, "POST", "/fresh").status
    : upgrade(app.port, "/fresh").message;
  const updated = await relay.connect();
  updated.welcome({ direct: [latest.address] });
  updated.admit();
  NodeAssert.equal(await fresh, waitingForSocket ? 200 : "relay");
  await next.closed;
  remaining.drop();
  const result = await Promise.race([Promise.all([request.status, socket.message]), latest.next()]);
  NodeAssert.deepEqual(result, waitingForSocket ? [200, "lost"] : [502, "direct"]);
  NodeAssert.equal(relay.attempts(), 3);
  NodeAssert.deepEqual(added.submitted, []);
  NodeAssert.equal(latest.attempts(), 0);
  NodeAssert.deepEqual(app.addresses.get(), [latest.address]);
});

it.each(["requests", "sockets"] as const)(
  "direct-first recovery also tries the added address with %s admitted first",
  async (first) => {
    setup();
    const relay = await peer("relay");
    const direct = await peer("direct");
    const retained = await peer("direct");
    const added = await peer("direct");
    const app = await client(relay.address, true, [direct.address]);
    const original = await app.pair(direct, { direct: [direct.address, retained.address] });
    const socket = upgrade(app.port);
    const sockets = [await direct.connect(), await retained.connect()] as const;
    original.drop();
    await app.closed[0];
    const write = localRequest(app.port, "POST", "/once");
    const requests = [await direct.connect(), await retained.connect()] as const;
    vi.advanceTimersByTime(250);
    const pending = [await relay.next(), await relay.next()];
    const [winner, competing] = first === "requests" ? requests : sockets;
    const [withdrawn, kept] = first === "requests" ? sockets : requests;
    withdrawn.welcome();
    kept.welcome();
    winner.welcome({ direct: [retained.address, added.address] });
    winner.admit();
    await Promise.all([competing.closed, withdrawn.closed]);
    vi.advanceTimersByTime(250);
    const next = await added.connect();
    next.welcome();
    next.admit();
    NodeAssert.equal(await write.status, 200);
    NodeAssert.equal(await socket.message, "direct");
    await Promise.all([kept.closed, ...pending.map((lane) => lane.closed)]);
    NodeAssert.equal(added.attempts(), 1);
    NodeAssert.equal(retained.attempts(), 2);
    NodeAssert.deepEqual(direct.submitted, [
      first === "requests" ? "POST /once" : "CONNECT /socket",
    ]);
    NodeAssert.deepEqual(added.submitted, [
      first === "requests" ? "CONNECT /socket" : "POST /once",
    ]);
    NodeAssert.deepEqual(retained.submitted, []);
    NodeAssert.deepEqual(relay.submitted, []);
  },
);

it.each(["direct", "submitted", "cancelled"])(
  "a direct-first GET retry follows one replacement only while unsent, outcome=%s",
  async (outcome) => {
    setup();
    const relay = await peer("relay");
    const direct = await peer("direct");
    const added = await peer("direct");
    const app = await client(relay.address, true, [direct.address]);
    const original = await app.pair(direct);
    const socket = upgrade(app.port);
    const winner = await direct.connect();
    original.drop();
    await app.closed[0];
    const read = localRequest(app.port, "GET", "/once");
    (await direct.next()).drop();
    (await relay.next()).drop();
    const retry = await direct.connect();
    retry.welcome();
    winner.welcome({ direct: [added.address] });
    winner.admit();
    NodeAssert.equal(await socket.message, "direct");
    await retry.closed;
    const fallback = await relay.next();
    const next = await added.connect();
    next.welcome();
    if (outcome === "submitted") {
      const lane = await fallback.accept();
      await next.closed;
      lane.welcome();
      lane.admit(undefined, (stream) => stream.close(NodeHttp2.constants.NGHTTP2_CANCEL));
      NodeAssert.equal(await read.status, 502);
    } else if (outcome === "cancelled") {
      read.cancel();
      await Promise.all([next.closed, fallback.closed]);
      NodeAssert.equal(await read.status, undefined);
    } else {
      next.admit();
      NodeAssert.equal(await read.status, 200);
      await fallback.closed;
    }
    NodeAssert.equal(direct.attempts(), 4);
    NodeAssert.equal(relay.attempts(), 2);
    NodeAssert.equal(added.attempts(), 1);
    NodeAssert.deepEqual(direct.submitted, ["CONNECT /socket"]);
    NodeAssert.deepEqual(relay.submitted, outcome === "submitted" ? ["GET /once"] : []);
    NodeAssert.deepEqual(added.submitted, outcome === "direct" ? ["GET /once"] : []);
  },
);

async function pendingUpgrade() {
  setup();
  const relay = await peer("relay");
  const direct = await peer("direct");
  const retained = await peer("direct");
  const added = await peer("direct");
  const app = await client(relay.address, true, [direct.address]);
  const original = await app.pair(direct, { direct: [direct.address, retained.address] });
  const socket = upgrade(app.port);
  const withdrawn = await direct.connect();
  const kept = await retained.connect();
  const keptClosed = app.closed.at(-1);
  NodeAssert.ok(keptClosed);
  withdrawn.welcome();
  kept.welcome();
  vi.advanceTimersByTime(250);
  const stalled = await relay.connect();
  const disconnected = app.closed.at(-1);
  NodeAssert.ok(disconnected);
  stalled.welcome();
  original.drop();
  await app.closed[0];
  const write = localRequest(app.port, "POST", "/once");
  const winner = await direct.connect();
  const competing = await retained.connect();
  winner.welcome({ direct: [retained.address, added.address] });
  winner.admit();
  NodeAssert.equal(await write.status, 200);
  await Promise.all([withdrawn.closed, competing.closed]);
  return { app, socket, relay, direct, retained, added, kept, keptClosed, stalled, disconnected };
}

it.each([
  { winner: "retained", failed: "neither" },
  { winner: "added", failed: "neither" },
  { winner: "retained", failed: "added" },
  { winner: "retained", failed: "added before relay loss" },
  { winner: "added", failed: "retained" },
  { winner: "neither", failed: "both" },
])(
  "a disconnected upgrade follows the admitted lane, winner=$winner and failed=$failed",
  async ({ winner, failed }) => {
    const { app, socket, relay, direct, retained, added, kept, keptClosed, stalled, disconnected } =
      await pendingUpgrade();
    vi.advanceTimersByTime(250);
    const next = await added.connect();
    const nextClosed = app.closed.at(-1);
    NodeAssert.ok(nextClosed);
    next.welcome({ tickets: ["e".repeat(22)] });
    if (failed === "added before relay loss") {
      next.drop();
      await nextClosed;
    }
    stalled.drop();
    await disconnected;
    if (failed === "added" || failed === "both") {
      next.drop();
      await nextClosed;
    }
    if (failed === "retained" || failed === "both") {
      kept.drop();
      await keptClosed;
    }
    if (winner === "retained") kept.admit();
    if (winner === "added") next.admit();
    NodeAssert.equal(await socket.message, winner === "neither" ? "lost" : "direct");
    if (winner !== "retained") await kept.closed;
    if (winner !== "added") await next.closed;
    NodeAssert.equal(added.attempts(), 1);
    NodeAssert.equal(retained.attempts(), 2);
    NodeAssert.equal(relay.attempts(), 1);
    NodeAssert.deepEqual(relay.submitted, []);
    NodeAssert.deepEqual(direct.submitted, ["POST /once"]);
    NodeAssert.deepEqual(retained.submitted, winner === "retained" ? ["CONNECT /socket"] : []);
    NodeAssert.deepEqual(added.submitted, winner === "added" ? ["CONNECT /socket"] : []);
    NodeAssert.deepEqual(app.tickets, winner === "added" ? ["e".repeat(22)] : []);
  },
);

it.each([
  "direct",
  "relay",
  "cancelled before dial",
  "cancelled during admission",
  "zero capacity",
  "replacement failed",
])(
  "a direct-first upgrade keeps its replacement through relay SETTINGS when %s",
  async (outcome) => {
    const { app, socket, relay, direct, retained, added, kept, stalled } = await pendingUpgrade();
    if (outcome === "cancelled before dial") {
      socket.cancel();
      await Promise.all([kept.closed, stalled.closed]);
      vi.advanceTimersByTime(4_000);
      NodeAssert.equal(await socket.message, "lost");
      NodeAssert.equal(added.attempts(), 0);
      NodeAssert.deepEqual(relay.submitted, []);
      NodeAssert.deepEqual(direct.submitted, ["POST /once"]);
      return;
    }
    vi.advanceTimersByTime(250);
    const next = await added.connect();
    next.welcome({ tickets: ["e".repeat(22)] });
    const cancelled = outcome === "cancelled during admission";
    const viaRelay = outcome === "relay" || outcome === "replacement failed";
    if (viaRelay) {
      if (outcome === "replacement failed") {
        next.drop();
        await next.closed;
      }
      stalled.admit();
    } else if (cancelled) socket.cancel();
    else {
      if (outcome === "zero capacity") {
        stalled.admit({ enableConnectProtocol: true, maxConcurrentStreams: 0 });
        await stalled.closed;
      }
      next.admit();
    }
    const viaDirect = !cancelled && !viaRelay;
    NodeAssert.equal(await socket.message, cancelled ? "lost" : viaRelay ? "relay" : "direct");
    if (!viaDirect) await next.closed;
    if (!viaRelay) await stalled.closed;
    vi.advanceTimersByTime(DIRECT_TIMEOUT_MS);
    await kept.closed;
    NodeAssert.equal(added.attempts(), 1);
    NodeAssert.equal(retained.attempts(), 2);
    NodeAssert.equal(relay.attempts(), 1);
    NodeAssert.deepEqual(added.submitted, viaDirect ? ["CONNECT /socket"] : []);
    NodeAssert.deepEqual(direct.submitted, ["POST /once"]);
    NodeAssert.deepEqual(retained.submitted, []);
    NodeAssert.deepEqual(relay.submitted, viaRelay ? ["CONNECT /socket"] : []);
    NodeAssert.deepEqual(app.tickets, viaDirect ? ["e".repeat(22)] : []);
  },
);

it("an idle relay uses the first upgrade's own replacement deadline", async () => {
  setup();
  const relay = await peer("relay");
  const direct = await peer("direct");
  const added = await peer("direct");
  const app = await client(relay.address, false, [direct.address]);
  const opening = app.open();
  const initial = [await direct.connect(), await direct.connect()];
  vi.advanceTimersByTime(250);
  const waiting = [await relay.next(), await relay.next()];
  // Neither direct peer supports upgrades, so only HTTP can publish the new list.
  for (const lane of initial) {
    lane.welcome({ direct: [added.address] });
    lane.admit({ enableConnectProtocol: false });
  }
  await opening;
  const unused = await Promise.race(waiting.map((lane) => lane.closed.then(() => lane)));
  const idle = waiting.find((lane) => lane !== unused);
  NodeAssert.ok(idle);
  const stalled = await idle.accept();
  // The prewarm's original deadline has passed, but the relay started 250 ms later.
  vi.advanceTimersByTime(OPEN_TIMEOUT_MS - 200);
  NodeAssert.equal(added.attempts(), 0);
  const live = upgrade(app.port);
  const next = await added.connect();
  next.welcome();
  next.admit();
  NodeAssert.equal(await live.message, "direct");
  await stalled.closed;
  NodeAssert.deepEqual(added.submitted, ["CONNECT /socket"]);
  NodeAssert.deepEqual(direct.submitted, []);
  NodeAssert.deepEqual(relay.submitted, []);
  NodeAssert.equal(added.attempts(), 1);
  NodeAssert.equal(relay.attempts(), 2);
});

async function mixedReplacement(first: "requests" | "sockets", delay = 1_000) {
  const retained = await peer("direct");
  const added = await peer("direct");
  const { app, direct, relay } = await missedDirectPing(undefined, retained.address);
  // Leave just the waiting lane on its silent relay before starting the sibling that updates it.
  const write = () => localRequest(app.port, "POST", "/once");
  const request = first === "sockets" ? write() : undefined;
  const socket = first === "requests" ? upgrade(app.port) : undefined;
  const pending = [await relay.next(), await relay.next()];
  vi.advanceTimersByTime(11_000);
  const withdrawn = await direct.connect();
  const kept = await retained.connect();
  const stale = { direct: [direct.address, retained.address], tickets: ["a".repeat(22)] };
  withdrawn.welcome(stale);
  kept.welcome(stale);
  const idle = await Promise.race(pending.map((lane) => lane.closed.then(() => lane)));
  const silent = pending.find((lane) => lane !== idle);
  NodeAssert.ok(silent);
  const status = (request ?? write()).status;
  const message = (socket ?? upgrade(app.port)).message;
  (await relay.next()).drop();
  const winner = await direct.connect();
  const competing = await retained.connect();
  vi.advanceTimersByTime(delay);
  const updated = [retained.address, added.address];
  winner.welcome({ direct: updated, tickets: ["b".repeat(22)] });
  winner.admit();
  await Promise.all([competing.closed, withdrawn.closed]);
  if (first === "requests") NodeAssert.equal(await status, 200);
  else NodeAssert.equal(await message, "direct");
  NodeAssert.deepEqual(direct.submitted, [first === "requests" ? "POST /once" : "CONNECT /socket"]);
  const cancel = () => (request ?? socket)?.cancel();
  return { app, direct, relay, retained, kept, added, status, message, silent, updated, cancel };
}

it("a mixed replacement cancels the withdrawn backup and keeps the retained dial", async () => {
  const { app, direct, retained, kept, added, status, message, silent, updated } =
    await mixedReplacement("requests");
  kept.admit();
  NodeAssert.equal(await status, 200);
  NodeAssert.equal(await message, "direct");
  await silent.closed;
  NodeAssert.deepEqual([...direct.submitted, ...retained.submitted].sort(), [
    "CONNECT /socket",
    "POST /once",
  ]);
  NodeAssert.deepEqual(app.addresses.get(), updated);
  NodeAssert.deepEqual(app.tickets, ["b".repeat(22)]);
  NodeAssert.equal(retained.attempts(), 2);
  NodeAssert.equal(added.attempts(), 0);
});

it.each(["requests", "sockets"] as const)(
  "a silent retained address cannot block a new backup with %s admitted first",
  async (first) => {
    const late = first === "sockets";
    const { app, retained, kept, added, relay, status, message, silent, updated } =
      await mixedReplacement(first, late ? DIRECT_TIMEOUT_MS - 200 : 1_000);
    if (!late) vi.advanceTimersByTime(250);
    const next = await added.connect();
    next.welcome();
    vi.advanceTimersByTime(late ? 100 : 2_650);
    next.admit();
    NodeAssert.equal(await status, 200);
    NodeAssert.equal(await message, "direct");
    await Promise.all([kept.closed, silent.closed]);
    NodeAssert.equal(added.attempts(), 1);
    NodeAssert.equal(retained.attempts(), 2);
    NodeAssert.deepEqual(added.submitted, [
      first === "requests" ? "CONNECT /socket" : "POST /once",
    ]);
    NodeAssert.deepEqual(retained.submitted, []);
    NodeAssert.deepEqual(relay.submitted, []);
    NodeAssert.deepEqual(app.addresses.get(), updated);
    NodeAssert.deepEqual(app.tickets, ["b".repeat(22)]);
  },
);

it.each(["retained", "relay", "cancelled"] as const)(
  "an added address closes without submitting when the outcome is %s",
  async (outcome) => {
    const { app, retained, kept, added, relay, message, silent, updated, cancel } =
      await mixedReplacement("requests");
    vi.advanceTimersByTime(250);
    const next = await added.connect();
    next.welcome({ direct: [], tickets: ["c".repeat(22)] });
    vi.advanceTimersByTime(2_650);
    if (outcome === "retained") kept.admit();
    else if (outcome === "relay") {
      const late = await silent.accept();
      late.welcome();
      late.admit();
    } else cancel();
    await next.closed;
    if (outcome !== "retained") await kept.closed;
    if (outcome !== "relay") await silent.closed;
    const expected = { retained: "direct", relay: "relay", cancelled: "lost" };
    NodeAssert.equal(await message, expected[outcome]);
    NodeAssert.deepEqual(added.submitted, []);
    NodeAssert.deepEqual(retained.submitted, outcome === "retained" ? ["CONNECT /socket"] : []);
    NodeAssert.deepEqual(relay.submitted, outcome === "relay" ? ["CONNECT /socket"] : []);
    NodeAssert.equal(added.attempts(), 1);
    NodeAssert.equal(retained.attempts(), 2);
    NodeAssert.deepEqual(app.addresses.get(), updated);
    NodeAssert.deepEqual(app.tickets, ["b".repeat(22)]);
  },
);

it("a delayed fallback counts the address revision it actually dialled", async () => {
  const { app, direct, relay, network } = await missedDirectPing();
  const replacement = await peer("direct");
  const requested = NodeEvents.EventEmitter.once(app.listener, "request");
  const upgraded = NodeEvents.EventEmitter.once(app.listener, "upgrade");
  const write = localRequest(app.port, "POST", "/once");
  const socket = upgrade(app.port);
  await Promise.all([requested, upgraded]);
  const first = await relay.next();
  const second = await relay.next();
  first.drop();
  const winner = await direct.connect();
  winner.welcome({ direct: [replacement.address] });
  winner.admit();
  await app.updated;
  second.drop();
  (await replacement.next()).drop();
  const outcome = await Promise.race([
    Promise.all([write.status, socket.message]),
    replacement.next(),
  ]);
  NodeAssert.deepEqual(
    outcome,
    direct.submitted[0] === "POST /once" ? [200, "lost"] : [502, "direct"],
  );
  NodeAssert.equal(direct.submitted.length, 1);
  NodeAssert.equal(network.relayDials, 2);
  NodeAssert.equal(replacement.attempts(), 1);
  NodeAssert.deepEqual(replacement.submitted, []);
});

it("a second withdrawal stops the pending write and only a new caller tries the next address", async () => {
  const network = setup();
  const relay = await peer("relay");
  const direct = await peer("direct");
  const replacement = await peer("direct");
  const latest = await peer("direct");
  const app = await client(relay.address, true, [direct.address]);
  const original = await app.pair(direct);
  const socket = upgrade(app.port);
  const sockets = await direct.connect();
  original.drop();
  await app.closed[0];
  const write = localRequest(app.port, "DELETE", "/pending");
  const waiting = await direct.connect();
  waiting.welcome();
  sockets.welcome({ direct: [replacement.address] });
  sockets.admit();
  NodeAssert.equal(await socket.message, "direct");
  await waiting.closed;
  (await relay.next()).drop();
  const stale = await replacement.connect();
  stale.welcome({ direct: [replacement.address], tickets: ["a".repeat(22)] });

  sockets.drop();
  await app.closed[1];
  const nextSocket = upgrade(app.port, "/next");
  const winner = await replacement.connect();
  winner.welcome({ direct: [latest.address], tickets: ["b".repeat(22)] });
  winner.admit();
  NodeAssert.equal(await nextSocket.message, "direct");
  await stale.closed;
  const next = latest.next();
  NodeAssert.equal(await Promise.race([write.status, next]), 502);
  NodeAssert.deepEqual(app.addresses.get(), [latest.address]);
  NodeAssert.deepEqual(app.tickets, ["b".repeat(22)]);
  NodeAssert.deepEqual(direct.submitted, ["CONNECT /socket"]);
  NodeAssert.deepEqual(replacement.submitted, ["CONNECT /next"]);
  NodeAssert.equal(network.relayDials, 1);

  const fresh = localRequest(app.port, "POST", "/fresh");
  const admitted = await (await next).accept();
  admitted.welcome();
  admitted.admit();
  NodeAssert.equal(await fresh.status, 200);
  NodeAssert.deepEqual(latest.submitted, ["POST /fresh"]);
});

it("a read redirected to the new fixed address stops if that dial fails", async () => {
  setup();
  const direct = await peer("direct");
  const replacement = await peer("direct");
  const app = await client("", true, [direct.address]);
  const original = await app.pair(direct);
  const socket = upgrade(app.port);
  const sockets = await direct.connect();
  original.drop();
  await app.closed[0];
  const read = localRequest(app.port, "GET", "/pending");
  const waiting = await direct.connect();
  waiting.welcome();
  sockets.welcome({ direct: [replacement.address] });
  sockets.admit();
  NodeAssert.equal(await socket.message, "direct");
  await waiting.closed;
  const retry = await replacement.next();
  retry.drop();
  NodeAssert.equal(await Promise.race([read.status, replacement.next()]), 502);
  NodeAssert.equal(replacement.attempts(), 1);
  NodeAssert.deepEqual(replacement.submitted, []);
  NodeAssert.deepEqual(direct.submitted, ["CONNECT /socket"]);
});

it("a saved direct-only desktop starts when the first admission replaces the other dial", async () => {
  setup();
  const direct = await peer("direct");
  const replacement = await peer("direct");
  await using runtime = desktop();
  const app = await runtime.runPromise(SealedMachines.SealedMachines);
  const machine = { hostname: "", key: MACHINE.digest, direct: [direct.address] };
  const opening = runtime.runPromise(app.open({ machine, appKey: generateAppKey() }));
  const waiting = await direct.connect();
  const first = await direct.connect();
  waiting.welcome({ direct: [direct.address] });
  first.welcome({ direct: [replacement.address] });
  first.admit();
  const access = opening.then((result) => {
    NodeAssert.equal(result.type, "open");
    const port = Number(new URL(result.httpBaseUrl).port);
    return Promise.all([read(port), upgrade(port).message]);
  });
  const next = await Promise.race([replacement.connect(), access]);
  NodeAssert.ok(!Array.isArray(next));
  NodeAssert.equal("invite" in next.hello, false);
  next.welcome();
  next.admit();
  await waiting.closed;
  NodeAssert.deepEqual(await access, ["direct/read", "direct"]);
  NodeAssert.equal(direct.submitted.length, 1);
  NodeAssert.equal(replacement.submitted.length, 1);
  NodeAssert.equal(direct.attempts(), 2);
  NodeAssert.equal(replacement.attempts(), 1);
  await runtime.runPromise(app.close(machine));
  await Promise.all([first.closed, next.closed]);
});

it.each(["discovery", "promotion"])(
  "losing the relay cancels its pending %s without waiting for a timeout",
  async (work) => {
    const network = setup("1");
    const relay = await peer("relay");
    const direct = await peer("direct");
    const app = await client(relay.address);
    const lane = await app.pair(
      relay,
      work === "promotion" ? { passing: true, direct: [direct.address] } : {},
    );
    if (work === "discovery") {
      network.addresses = [B];
      vi.advanceTimersByTime(2_000);
    }
    const pending = await (work === "discovery" ? relay : direct).connect();
    if (work === "promotion") pending.welcome();
    lane.drop();
    await Promise.all([app.closed[0], pending.closed]);
    NodeAssert.deepEqual(app.addresses.get(), []);
    NodeAssert.deepEqual(app.tickets, []);
    NodeAssert.equal(relay.attempts(), work === "discovery" ? 2 : 1);
  },
);

it("moving during discovery TLS still asks on the new network", async () => {
  const network = setup("1");
  const relay = await peer("relay");
  const app = await client(relay.address);
  await app.pair(relay);
  network.addresses = [B];
  vi.advanceTimersByTime(2_000);
  const pending = await relay.next();
  network.addresses = [C];
  await NodeAssert.rejects(pending.accept(), /closed before hello/);
  vi.advanceTimersByTime(2_000);
  const discovery = await relay.connect();
  NodeAssert.deepEqual(discovery.hello.here, [C]);
  app.close();
  await discovery.closed;
});

it("a retiring relay drops discovery while its submitted request drains", async () => {
  const network = setup("1");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address, true, [direct.address]);
  const opening = app.open();
  const candidate = await direct.connect();
  candidate.welcome();
  vi.advanceTimersByTime(250);
  const lane = await relay.connect();
  const submitted = Promise.withResolvers<NodeHttp2.ServerHttp2Stream>();
  lane.welcome();
  lane.admit(undefined, submitted.resolve);
  await opening;
  const mutation = localRequest(app.port, "DELETE", "/pending");
  const stream = await submitted.promise;
  network.addresses = [B];
  vi.advanceTimersByTime(2_000);
  (await direct.next()).drop();
  const discovery = await relay.connect();
  NodeAssert.deepEqual(discovery.hello.here, [B]);
  candidate.admit();
  await discovery.closed;
  NodeAssert.equal(await app.ask(), "direct/read");
  stream.respond({ ":status": 204 });
  stream.end();
  NodeAssert.equal(await mutation.status, 204);
  await lane.closed;
  NodeAssert.deepEqual(relay.submitted, ["DELETE /pending"]);
  NodeAssert.deepEqual(direct.submitted, ["GET /read"]);
});

it.each(["no fixed route", "failed fixed route", "failed fixed route after pairing"])(
  "a move allows rediscovery with %s",
  async (scenario) => {
    const network = setup("1");
    const relay = await peer("relay");
    const stale = await peer("direct");
    const fixed = scenario === "no fixed route" ? undefined : await peer("direct");
    const app = await client(relay.address, true, fixed ? [fixed.address] : []);
    const opening = app.open();
    if (fixed) (await fixed.next()).drop();
    const lane = await relay.connect();
    if (scenario === "failed fixed route after pairing") {
      lane.welcome();
      lane.admit();
      await opening;
    }
    network.addresses = [B];
    vi.advanceTimersByTime(2_000);
    if (fixed && scenario === "failed fixed route after pairing") {
      (await fixed.next()).drop();
    } else {
      lane.welcome({ passing: true, direct: [stale.address] });
      lane.admit();
      await opening;
    }
    const current = await relay.connect();
    NodeAssert.deepEqual(current.hello.here, [B]);
    NodeAssert.equal("invite" in current.hello, false);
    const fresh = await peer("direct");
    current.welcome({ passing: true, direct: [fresh.address] });
    await current.closed;
    const candidate = await fresh.connect();
    candidate.welcome();
    NodeAssert.equal(await app.ask(), "relay/read");
    candidate.admit();
    await lane.closed;
    NodeAssert.equal(await app.ask(), "direct/read");
    NodeAssert.equal(stale.attempts(), 0);
    NodeAssert.deepEqual(app.addresses.get(), fixed ? [fixed.address] : []);
  },
);

it("the hello limit does not hide changes elsewhere on the network", async () => {
  const network = setup("1");
  const relay = await peer("relay");
  const app = await client(relay.address);
  const here = Array.from({ length: 32 }, (_, i) => `127.0.0.${100 + i}`);
  network.addresses = [...here, ...here, "127.0.0.132"];
  const lane = await app.pair(relay);
  NodeAssert.deepEqual(lane.hello.here, here);
  network.addresses = [...here, ...here, "127.0.0.133"];
  vi.advanceTimersByTime(2_000);
  const current = await relay.connect();
  NodeAssert.deepEqual(current.hello.here, here);
  current.welcome();
  await current.closed;
});

it("the relay remains usable when the OS cannot list interfaces", async () => {
  const network = setup("1");
  const relay = await peer("relay");
  const app = await client(relay.address);
  network.unavailable = true;
  const lane = await app.pair(relay);
  NodeAssert.equal("here" in lane.hello, false);
  vi.advanceTimersByTime(2_000);
  NodeAssert.equal(await app.ask(), "relay/read");
  NodeAssert.equal(relay.attempts(), 1);
  network.unavailable = false;
  vi.advanceTimersByTime(2_000);
  const current = await relay.connect();
  NodeAssert.deepEqual(current.hello.here, [A]);
  current.welcome();
  await current.closed;
});

it("an old welcome without interfaces cannot cancel fresh discovery during admission", async () => {
  const network = setup("1");
  network.unavailable = true;
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address, false);
  const opening = app.open();
  const first = await relay.connect();
  const delayed = await relay.connect();
  NodeAssert.equal("here" in delayed.hello, false);
  first.welcome();
  await NodeEvents.EventEmitter.once(first.admit(), "localSettings");
  network.unavailable = false;
  vi.advanceTimersByTime(2_000);
  const discovery = await relay.connect();
  NodeAssert.deepEqual(discovery.hello.here, [A]);
  discovery.welcome({ passing: true, direct: [direct.address], tickets: ["b".repeat(22)] });
  await discovery.closed;
  const candidates = [await direct.connect(), await direct.connect()];
  for (const candidate of candidates) candidate.welcome();
  delayed.welcome({ tickets: ["a".repeat(22)] });
  await NodeEvents.EventEmitter.once(delayed.admit(), "localSettings");
  await opening;
  NodeAssert.deepEqual(app.tickets, ["b".repeat(22)]);
  for (const candidate of candidates) candidate.admit();
  await Promise.all([first.closed, delayed.closed]);
  NodeAssert.equal(await app.ask(), "direct/read");
  NodeAssert.deepEqual(app.addresses.get(), []);
});

it("a pairing open follows an admitted fixed route before the relay welcomes", async () => {
  setup();
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address, true, [direct.address]);
  const opening = app.open().then(
    () => "open",
    () => "failed",
  );
  const fixed = await direct.connect();
  fixed.welcome();
  vi.advanceTimersByTime(250);
  const stalled = await relay.connect();
  NodeAssert.equal(stalled.hello.invite, invite.secret);
  fixed.admit();
  await stalled.closed;
  NodeAssert.equal(await opening, "open");
  NodeAssert.equal(await app.ask(), "direct/read");
  NodeAssert.equal(relay.attempts(), 1);
  NodeAssert.equal(direct.attempts(), 1);
});

it("a saved opening follows a direct route offered by the sockets relay", async () => {
  setup("1");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address);
  const original = await app.pair(relay);
  const socket = upgrade(app.port);
  const sockets = await relay.connect();
  original.drop();
  await app.closed[0];
  const opening = app.open().then(
    () => "open",
    () => "failed",
  );
  const requests = await relay.connect();
  NodeAssert.equal("invite" in requests.hello, false);
  sockets.welcome({ passing: true, direct: [direct.address] });
  sockets.admit();
  NodeAssert.equal(await socket.message, "relay");
  for (const candidate of [await direct.connect(), await direct.connect()]) {
    candidate.welcome();
    candidate.admit();
  }
  await requests.closed;
  NodeAssert.equal(await opening, "open");
  NodeAssert.equal(await app.ask(), "direct/read");
  NodeAssert.deepEqual(relay.submitted, ["CONNECT /socket"]);
  NodeAssert.deepEqual(direct.submitted, ["GET /read"]);
  socket.cancel();
  await sockets.closed;
});

it("an upgrade waiting on relay SETTINGS submits CONNECT once on the promoted lane", async () => {
  setup("1");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address);
  await app.pair(relay);
  const socket = upgrade(app.port);
  const sockets = await relay.connect();
  sockets.welcome({ passing: true, direct: [direct.address] });
  for (const candidate of [await direct.connect(), await direct.connect()]) {
    candidate.welcome();
    candidate.admit();
  }
  await sockets.closed;
  NodeAssert.equal(await socket.message, "direct");
  NodeAssert.deepEqual(relay.submitted, []);
  NodeAssert.deepEqual(direct.submitted, ["CONNECT /socket"]);
  NodeAssert.equal(relay.attempts(), 2);
});

it("a CONNECT already submitted on the relay is not repeated after promotion", async () => {
  setup("1");
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address);
  const requests = await app.pair(relay);
  const upgradeAttempt = upgrade(app.port);
  const sockets = await relay.connect();
  const submitted = Promise.withResolvers<NodeHttp2.ServerHttp2Stream>();
  sockets.welcome({ passing: true, direct: [direct.address] });
  sockets.admit(undefined, submitted.resolve);
  const stream = await submitted.promise;
  const candidates = [await direct.connect(), await direct.connect()];
  // The sockets relay stays open to drain. A round trip after each admission PING lets
  // both clients process the acknowledgement before the next upgrade.
  await Promise.all(
    candidates.map(async (candidate) => {
      candidate.welcome();
      const session = candidate.admit();
      await NodeEvents.EventEmitter.once(session, "ping");
      await new Promise<void>((resolve, reject) => {
        session.ping((error) => (error ? reject(error) : resolve()));
      });
    }),
  );
  await requests.closed;
  const later = upgrade(app.port, "/later");
  NodeAssert.equal(await later.message, "direct");
  stream.close(NodeHttp2.constants.NGHTTP2_CANCEL);
  NodeAssert.equal(await upgradeAttempt.message, "lost");
  await sockets.closed;
  NodeAssert.deepEqual(relay.submitted, ["CONNECT /socket"]);
  NodeAssert.deepEqual(direct.submitted, ["CONNECT /later"]);
});

it("cancelled DELETE and WebSocket never submit during a shared redial", async () => {
  setup();
  const relay = await peer("relay");
  const app = await client(relay.address);
  const original = await app.pair(relay);
  original.drop();
  await app.closed[0];

  const received = NodeEvents.EventEmitter.once(app.listener, "request");
  const mutation = localRequest(app.port, "DELETE", "/abandoned");
  const [, response] = await received;
  const cancelledRequest = NodeEvents.EventEmitter.once(response, "close");
  const pending = [await relay.next(), await relay.next()];
  const upgraded = NodeEvents.EventEmitter.once(app.listener, "upgrade");
  const abandoned = upgrade(app.port, "/abandoned");
  const [, connection] = await upgraded;
  const cancelledSocket = NodeEvents.EventEmitter.once(connection, "end");
  const liveReceived = NodeEvents.EventEmitter.once(app.listener, "request");
  const liveRead = app.ask();
  const liveUpgraded = NodeEvents.EventEmitter.once(app.listener, "upgrade");
  const liveSocket = upgrade(app.port);
  await Promise.all([liveReceived, liveUpgraded]);
  mutation.cancel();
  abandoned.cancel();
  await Promise.all([cancelledRequest, cancelledSocket]);

  for (const dial of pending) {
    const lane = await dial.accept();
    lane.welcome();
    lane.admit();
  }
  NodeAssert.equal(await liveRead, "relay/read");
  NodeAssert.equal(await liveSocket.message, "relay");
  NodeAssert.deepEqual(relay.submitted.sort(), ["CONNECT /socket", "GET /read"]);
  NodeAssert.equal(relay.attempts(), 3);
});

it.each(["GET", "HEAD"])(
  "retries an unsent %s once when both relay upgrades fail before TLS",
  async (method) => {
    setup();
    const relay = await peer("relay");
    const app = await client(relay.address);
    const original = await app.pair(relay);
    original.drop();
    await app.closed[0];
    const read = localRequest(app.port, method, "/pending");
    const pending = [await relay.next(), await relay.next()];
    for (const attempt of pending) attempt.drop();
    const retry = await Promise.race([relay.connect(), read.status]);
    NodeAssert.ok(retry && typeof retry === "object", `read ended before retry: ${retry}`);
    NodeAssert.equal("invite" in retry.hello, false);
    retry.welcome();
    retry.admit();
    NodeAssert.equal(await read.status, 200);
    NodeAssert.deepEqual(relay.submitted, [method + " /pending"]);
    NodeAssert.equal(relay.attempts(), 4);
  },
);

it.each(["sockets", "requests"])(
  "the first fixed address from %s can reach a sibling still waiting for relay TLS",
  async (first) => {
    setup();
    const relay = await peer("relay");
    const direct = await peer("direct");
    const app = await client(relay.address);
    const original = await app.pair(relay);
    const socket = upgrade(app.port);
    const sockets = await relay.next();
    original.drop();
    await app.closed[0];
    const read = localRequest(app.port, "GET", "/once");
    (await relay.next()).drop();
    const retry = await relay.next();
    const socketFirst = first === "sockets";
    const [speaker, silent] = socketFirst ? [sockets, retry] : [retry, sockets];
    const lane = await speaker.accept();
    NodeAssert.equal("here" in lane.hello, false);
    lane.welcome({ direct: [direct.address] });
    if (!socketFirst) {
      lane.admit();
      NodeAssert.equal(await read.status, 200);
    }
    // When the socket speaks first, HTTP-only direct peers keep CONNECT on that relay.
    for (const candidate of [await direct.connect(), await direct.connect()]) {
      candidate.welcome();
      candidate.admit({ enableConnectProtocol: !socketFirst });
    }
    await silent.closed;
    if (socketFirst) lane.admit();
    NodeAssert.equal(await read.status, 200);
    NodeAssert.equal(await socket.message, socketFirst ? "relay" : "direct");
    NodeAssert.deepEqual(app.addresses.get(), [direct.address]);
    NodeAssert.deepEqual(direct.submitted, [socketFirst ? "GET /once" : "CONNECT /socket"]);
    NodeAssert.deepEqual(relay.submitted, [socketFirst ? "CONNECT /socket" : "GET /once"]);
    NodeAssert.equal(direct.attempts(), 2);
    NodeAssert.equal(relay.attempts(), 4);
  },
);

it("a fixed upgrade gets a fresh probe on a new network with discovery off", async () => {
  const network = setup();
  const relay = await peer("relay");
  const fixed = await peer("direct");
  const app = await client(relay.address, true, [fixed.address]);
  await app.pair(fixed);
  const socket = upgrade(app.port);
  const original = await fixed.connect();
  original.welcome();
  vi.advanceTimersByTime(250);
  const stalled = await relay.connect();
  const disconnected = app.closed.at(-1);
  NodeAssert.ok(disconnected);
  NodeAssert.equal("here" in stalled.hello, false);
  stalled.welcome();
  network.addresses = [B];
  vi.advanceTimersByTime(1_750);
  const fresh = fixed.next();
  stalled.drop();
  await disconnected;
  vi.advanceTimersByTime(DIRECT_TIMEOUT_MS - 2_000);
  await original.closed;
  const dial = await Promise.race([fresh, socket.message]);
  NodeAssert.ok(typeof dial !== "string", "the old visit suppressed the new dial");
  const next = await dial.accept();
  next.welcome();
  next.admit();
  NodeAssert.equal(await socket.message, "direct");
  NodeAssert.equal(fixed.attempts(), 3);
  NodeAssert.equal(relay.attempts(), 1);
  NodeAssert.deepEqual(fixed.submitted, ["CONNECT /socket"]);
  NodeAssert.deepEqual(relay.submitted, []);
});

// Disconnecting HTTP releases its probe, whichever order the two connections arrived in.
async function remainingProbe<T extends { readonly closed: Promise<void> }>(probes: readonly T[]) {
  const unused = await Promise.race(probes.map((probe) => probe.closed.then(() => probe)));
  const kept = probes.find((probe) => probe !== unused);
  NodeAssert.ok(kept);
  return kept;
}

it.each(["admission", "cancellation", "expiry"])(
  "a temporary offer joins a disconnected upgrade through %s",
  async (outcome) => {
    setup("1");
    const relay = await peer("relay");
    const fixed = await peer("direct");
    const temporary = await peer("direct");
    const app = await client(relay.address, true, [fixed.address]);
    const original = await app.pair(fixed);
    const socket = upgrade(app.port);
    const retained = await fixed.connect();
    retained.welcome();
    vi.advanceTimersByTime(250);
    const stalled = await relay.connect();
    const disconnected = app.closed.at(-1);
    NodeAssert.ok(disconnected);
    stalled.welcome();
    stalled.drop();
    await disconnected;
    original.drop();
    await app.closed[0];
    vi.advanceTimersByTime(DIRECT_TIMEOUT_MS - 4_000);

    const opening = app.open();
    const sibling = await fixed.connect();
    sibling.welcome();
    vi.advanceTimersByTime(750);
    const requests = await relay.connect();
    NodeAssert.deepEqual(requests.hello.here, [A]);
    requests.welcome({ passing: true, direct: [temporary.address] });
    requests.admit();
    await opening;
    const first = await temporary.connect();
    const second = temporary.connect();
    // The retained dial expires a second before the offer's own admission window ends.
    vi.advanceTimersByTime(3_000);
    await retained.closed;
    const next = await Promise.race([second, socket.message]);
    NodeAssert.ok(typeof next !== "string", "the upgrade lost the new offer");
    for (const probe of [first, next]) probe.welcome({ tickets: ["t".repeat(22)] });
    requests.drop();
    await sibling.closed;
    const kept = await remainingProbe([first, next]);
    if (outcome === "admission") kept.admit();
    else if (outcome === "cancellation") socket.cancel();
    else vi.advanceTimersByTime(OPEN_TIMEOUT_MS - DIRECT_TIMEOUT_MS);
    const admitted = outcome === "admission";
    if (!admitted) await kept.closed;
    NodeAssert.equal(await socket.message, admitted ? "direct" : "lost");
    NodeAssert.equal(temporary.attempts(), 2);
    NodeAssert.equal(fixed.attempts(), 3);
    NodeAssert.equal(relay.attempts(), 2);
    NodeAssert.deepEqual(app.addresses.get(), [fixed.address]);
    NodeAssert.deepEqual(app.tickets, admitted ? ["t".repeat(22)] : []);
    NodeAssert.deepEqual(temporary.submitted, admitted ? ["CONNECT /socket"] : []);
    NodeAssert.deepEqual(fixed.submitted, []);
    NodeAssert.deepEqual(relay.submitted, []);
  },
);

it.each(["one waiter", "first cancelled", "last cancelled", "probe expired"])(
  "an idle socket prewarm shares its first fixed probe after relay loss with %s",
  async (outcome) => {
    const network = setup("1");
    const relay = await peer("relay");
    const direct = await peer("direct");
    const app = await client(relay.address, false);
    const opening = app.open();
    const lanes = [await relay.connect(), await relay.connect()];
    for (const lane of lanes) lane.welcome();
    await opening;
    // Learn the address only after HTTP opens, leaving the idle socket without SETTINGS.
    network.addresses = [B];
    vi.advanceTimersByTime(2_000);
    const discovery = await relay.connect();
    discovery.welcome({ direct: [direct.address] });
    await discovery.closed;
    const probes = [await direct.connect(), await direct.connect()];
    for (const probe of probes) probe.welcome();
    vi.advanceTimersByTime(2_000);
    const duplicate = direct.next().then((attempt) => {
      attempt.drop();
      return "duplicate";
    });
    const abandoned = outcome === "first cancelled" ? await pendingCaller(app, true) : undefined;
    const joined = NodeEvents.EventEmitter.once(app.listener, "upgrade");
    const socket = upgrade(app.port);
    await joined;
    await abandoned?.cancel();
    for (const lane of lanes) lane.drop();
    await Promise.all(app.closed.slice(0, 2));
    const kept = await remainingProbe(probes);
    vi.advanceTimersByTime(DIRECT_TIMEOUT_MS - 2_100);
    const cancelled = outcome === "last cancelled";
    const expired = outcome === "probe expired";
    if (cancelled) socket.cancel();
    else if (expired) vi.advanceTimersByTime(100);
    else kept.admit();
    if (cancelled || expired) await kept.closed;
    const expected = cancelled || expired ? "lost" : "direct";
    NodeAssert.equal(await Promise.race([socket.message, duplicate]), expected);
    NodeAssert.equal(direct.attempts(), 2);
    NodeAssert.deepEqual(relay.submitted, []);
    NodeAssert.deepEqual(direct.submitted, expected === "direct" ? ["CONNECT /socket"] : []);
  },
);

it("a retry shares the read's original deadline without expiring a later caller", async () => {
  const network = setup();
  const relay = await peer("relay");
  const app = await client(relay.address);
  const original = await app.pair(relay);
  original.drop();
  await app.closed[0];
  const earlier = localRequest(app.port, "GET", "/expired");
  const pending = [await relay.next(), await relay.next()];
  vi.advanceTimersByTime(OPEN_TIMEOUT_MS - 3_000);
  for (const attempt of pending) attempt.drop();
  const retry = await relay.next();
  const joined = NodeEvents.EventEmitter.once(app.listener, "request");
  const later = localRequest(app.port, "HEAD", "/live");
  await joined;
  vi.advanceTimersByTime(3_000);
  NodeAssert.equal(await earlier.status, 502);
  const next = await retry.accept();
  next.welcome();
  next.admit();
  NodeAssert.equal(await later.status, 200);
  NodeAssert.deepEqual(relay.submitted, ["HEAD /live"]);
  NodeAssert.equal(network.relayDials, 4);
});

it("a waiting upgrade gets one deadline across a relay failure and replacement admission", async () => {
  const network = setup();
  const relay = await peer("relay");
  const direct = await peer("direct");
  const replacement = await peer("direct");
  const app = await client(relay.address, true, [direct.address]);
  const original = await app.pair(direct);
  const earlier = upgrade(app.port, "/expired");
  const waiting = await direct.connect();
  waiting.welcome();
  original.drop();
  await app.closed[0];
  // The replacement is first learned at 12 seconds, after the initial direct dial timed out.
  vi.advanceTimersByTime(250);
  const fallback = await relay.next();
  vi.advanceTimersByTime(OPEN_TIMEOUT_MS - 3_250);
  await waiting.closed;
  const opening = app.open();
  const winner = await direct.connect();
  winner.welcome({ direct: [replacement.address] });
  winner.admit();
  await opening;
  fallback.drop();
  const next = await replacement.connect();
  next.welcome();
  const joined = NodeEvents.EventEmitter.once(app.listener, "upgrade");
  const later = upgrade(app.port, "/live");
  await joined;
  vi.advanceTimersByTime(3_000);
  NodeAssert.equal(await earlier.message, "lost");
  next.admit();
  NodeAssert.equal(await later.message, "direct");
  NodeAssert.deepEqual(replacement.submitted, ["CONNECT /live"]);
  NodeAssert.equal(replacement.attempts(), 1);
  NodeAssert.equal(network.relayDials, 1);
});

it("an upgrade waiting for relay SETTINGS expires without closing a later upgrade", async () => {
  const network = setup();
  const relay = await peer("relay");
  const direct = await peer("direct");
  const app = await client(relay.address);
  await app.pair(relay);
  const earlier = upgrade(app.port, "/expired");
  const sockets = await relay.connect();
  sockets.welcome({ direct: [direct.address] });
  // The direct attempts prove the welcome has arrived and only SETTINGS are outstanding.
  for (const dial of [await direct.next(), await direct.next()]) dial.drop();
  vi.advanceTimersByTime(OPEN_TIMEOUT_MS - 3_000);
  const joined = NodeEvents.EventEmitter.once(app.listener, "upgrade");
  const later = upgrade(app.port, "/live");
  await joined;
  vi.advanceTimersByTime(3_000);
  NodeAssert.equal(await earlier.message, "lost");
  sockets.admit();
  NodeAssert.equal(await later.message, "relay");
  NodeAssert.deepEqual(relay.submitted, ["CONNECT /live"]);
  NodeAssert.equal(network.relayDials, 2);
});

it("shares one last dial between unsent reads and stops when it fails", async () => {
  setup();
  const relay = await peer("relay");
  const app = await client(relay.address);
  const original = await app.pair(relay);
  original.drop();
  await app.closed[0];
  const get = localRequest(app.port, "GET", "/get");
  const pending = [await relay.next(), await relay.next()];
  const received = NodeEvents.EventEmitter.once(app.listener, "request");
  const head = localRequest(app.port, "HEAD", "/head");
  await received;
  for (const attempt of pending) attempt.drop();
  const retry = await relay.next();
  retry.drop();
  const result = await Promise.race([Promise.all([get.status, head.status]), relay.next()]);
  NodeAssert.deepEqual(result, [502, 502]);
  NodeAssert.deepEqual(relay.submitted, []);
  NodeAssert.equal(relay.attempts(), 4);
});

it("neither a cancelled read nor an unsent write starts another dial", async () => {
  const network = setup();
  const relay = await peer("relay");
  const app = await client(relay.address);
  const original = await app.pair(relay);
  original.drop();
  await app.closed[0];
  const received = NodeEvents.EventEmitter.once(app.listener, "request");
  const read = localRequest(app.port, "GET", "/cancelled");
  const [, response] = await received;
  const closed = NodeEvents.EventEmitter.once(response, "close");
  const pending = [await relay.next(), await relay.next()];
  const joined = NodeEvents.EventEmitter.once(app.listener, "request");
  const write = localRequest(app.port, "POST", "/once");
  await joined;
  read.cancel();
  await closed;
  for (const attempt of pending) attempt.drop();
  NodeAssert.equal(await read.status, undefined);
  NodeAssert.equal(await Promise.race([write.status, relay.next()]), 502);
  NodeAssert.deepEqual(relay.submitted, []);
  // A redundant dial could still be in outer TLS when the write's response arrives.
  NodeAssert.equal(network.relayDials, 3);
});

it.each(["GET", "HEAD", "DELETE", "POST"])(
  "does not repeat a submitted %s on stream loss",
  async (method) => {
    setup();
    const relay = await peer("relay");
    const app = await client(relay.address);
    const opening = app.open();
    const lane = await relay.connect();
    lane.welcome();
    lane.admit(undefined, (stream) => stream.close(NodeHttp2.constants.NGHTTP2_CANCEL));
    await opening;
    NodeAssert.equal(await localRequest(app.port, method, "/lost").status, 502);
    NodeAssert.deepEqual(relay.submitted, [method + " /lost"]);
  },
);

it.each(["completion", "cancellation"])(
  "a submitted mutation stays on a retired relay until %s without blocking open",
  async (ending) => {
    setup();
    const relay = await peer("relay");
    const direct = await peer("direct");
    const app = await client(relay.address, true, [direct.address]);
    const opening = app.open();
    const candidate = await direct.connect();
    candidate.welcome({ tickets: ["d".repeat(22)] });
    vi.advanceTimersByTime(250);
    const stalled = await relay.connect();
    const request = NodeEvents.EventEmitter.once(app.listener, "request");
    const mutation = localRequest(app.port, "DELETE", "/pending");
    await request;
    candidate.admit();
    await opening;
    NodeAssert.equal(await app.ask(), "direct/read");

    // The replacement must be usable while the relay still owes its welcome and a response.
    const submitted = Promise.withResolvers<NodeHttp2.ServerHttp2Stream>();
    stalled.welcome({ tickets: ["r".repeat(22)], direct: [] });
    stalled.admit(undefined, submitted.resolve);
    const stream = await submitted.promise;
    if (ending === "completion") {
      stream.respond({ ":status": 204 });
      stream.end();
      NodeAssert.equal(await mutation.status, 204);
    } else {
      mutation.cancel();
      NodeAssert.equal(await mutation.status, undefined);
    }
    await stalled.closed;
    NodeAssert.deepEqual(relay.submitted, ["DELETE /pending"]);
    NodeAssert.deepEqual(direct.submitted, ["GET /read"]);
    NodeAssert.deepEqual(app.addresses.get(), [direct.address]);
    NodeAssert.deepEqual(app.tickets, ["d".repeat(22)]);
  },
);

it("cancelling one upgrade during SETTINGS does not submit it or cancel a live upgrade", async () => {
  setup();
  const relay = await peer("relay");
  const app = await client(relay.address);
  await app.pair(relay);
  const upgraded = NodeEvents.EventEmitter.once(app.listener, "upgrade");
  const abandoned = upgrade(app.port, "/abandoned");
  const [, connection] = await upgraded;
  const sockets = await relay.connect();
  sockets.welcome();
  const ended = NodeEvents.EventEmitter.once(connection, "end");
  const accepted = NodeEvents.EventEmitter.once(app.listener, "upgrade");
  const active = upgrade(app.port);
  await accepted;
  abandoned.cancel();
  await ended;
  sockets.admit();
  NodeAssert.equal(await active.message, "relay");
  NodeAssert.deepEqual(relay.submitted, ["CONNECT /socket"]);
});

it("close stops callers waiting for a shared redial and WebSocket SETTINGS", async () => {
  const network = setup("1");
  const relay = await peer("relay");
  const app = await client(relay.address);
  const original = await app.pair(relay);
  const socket = upgrade(app.port);
  const sockets = await relay.connect();
  sockets.welcome();
  original.drop();
  await app.closed[0];
  const mutation = localRequest(app.port, "DELETE", "/pending");
  const pending = await relay.next();
  const joined = NodeEvents.EventEmitter.once(app.listener, "request");
  const read = localRequest(app.port, "HEAD", "/pending");
  await joined;
  app.close();
  NodeAssert.equal(await mutation.status, undefined);
  NodeAssert.equal(await read.status, undefined);
  NodeAssert.equal(await socket.message, "lost");
  await Promise.all([sockets.closed, pending.closed, ...app.closed]);
  vi.advanceTimersByTime(60_000);
  NodeAssert.deepEqual(relay.submitted, []);
  NodeAssert.equal(network.relayDials, 3);
});
