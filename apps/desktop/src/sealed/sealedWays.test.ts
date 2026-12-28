// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- a machine made of Node's own TLS and HTTP/2.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { afterEach, expect, it } from "@effect/vitest";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
} from "@t3tools/client-runtime/connection";
import { EMPTY_CONNECTION_CATALOG_DOCUMENT } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { MachineLists } from "./machineLists.ts";
import * as SealedMachines from "./SealedMachines.ts";
import { addressesOf, readKeptAddresses } from "./sealedAddresses.ts";
import { generateAppKey } from "./sealedConnection.ts";
import { openSealedGateway } from "./sealedGateway.ts";
import { MACHINE, OTHER_MACHINE, type TestKey } from "./testKeys.ts";
import { openBestWay, openDirectWay } from "./sealedWays.ts";

const ends: Array<() => void> = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
});

/** Answers each request with its path. */
async function machine(
  key: TestKey,
  { direct, refusedInvite }: { direct?: string[]; refusedInvite?: string } = {},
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
      ALPNProtocols: ["agentuplink-sealed/0"],
      ecdhCurve: "X25519MLKEM768",
    });
    tls.on("error", () => undefined);
    tls.once("data", (hello: Buffer) => {
      hellos++;
      const { invite }: { invite?: string } = JSON.parse(
        hello.subarray(2, 2 + hello.readUInt16BE(0)).toString(),
      );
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
  return { address, requests, headers, invites, hellos: () => hellos, end };
}

const options = (key: TestKey, invite?: string) => ({
  machine: { hostname: "", key: key.digest },
  appKey: generateAppKey(),
  ...(invite === undefined ? {} : { invite: { secret: invite, name: "Test" } }),
});

it.live(
  "checks a new invite even with the saved app key and keeps the working gateway on refusal",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const environment = {
        path: yield* Path.Path,
        stateDir: yield* fs.makeTempDirectoryScoped(),
      } as DesktopEnvironment.DesktopEnvironment["Service"];
      const services = yield* Layer.build(SealedMachines.layer).pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
        Effect.provideService(HostProcess.Hostname, "Test"),
      );
      const machines = Context.get(services, SealedMachines.SealedMachines);
      const refusedInvite = "a".repeat(43);
      const fresh = "b".repeat(43);
      const home = yield* Effect.promise(() => machine(MACHINE, { refusedInvite }));
      const saved = {
        machine: { hostname: "", key: MACHINE.digest, direct: [home.address] },
        appKey: generateAppKey(),
      };
      const open = Effect.fnUntraced(function* (inviteSecret?: string) {
        const result = yield* machines.open(
          inviteSecret === undefined ? saved : { ...saved, inviteSecret },
        );
        if (result.type !== "open") throw new Error(result.failure);
        return result.httpBaseUrl;
      });
      const connectionId = "sealed:desk";
      const catalog = (token: string) => ({
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        profiles: [
          new BearerConnectionProfile({
            connectionId,
            environmentId: EnvironmentId.make("desk"),
            label: "Desk",
            httpBaseUrl: "https://sealed.invalid/",
            wsBaseUrl: "wss://sealed.invalid/",
            sealed: saved.machine,
          }),
        ],
        credentials: [
          {
            connectionId,
            credential: new BearerConnectionCredential({
              token,
              sealedAppKey: saved.appKey,
            }),
          },
        ],
      });
      yield* machines.reconcile(catalog("original"), true);
      const original = yield* open();
      const refused = yield* machines.open({ ...saved, inviteSecret: refusedInvite });
      expect(refused.type === "failed" && refused.failure).toBe("link-invalid");
      expect(yield* open()).toBe(original);

      const replacement = yield* open(fresh);
      expect(replacement).not.toBe(original);
      expect(yield* open(fresh)).toBe(replacement);
      yield* machines.reconcile(catalog("original"));
      expect(yield* open()).toBe(original);
      yield* machines.reconcile(catalog("paired"));
      expect(yield* open()).toBe(replacement);
      const before = home.hellos();
      for (const path of ["one", "two"]) {
        const body = yield* HttpClient.get(new URL(path, replacement)).pipe(
          Effect.flatMap((response) => response.text),
        );
        expect(body).toBe(`answered /${path}`);
      }
      expect(home.hellos()).toBe(before);
      expect(home.invites).toEqual([refusedInvite, fresh]);
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.provide(NodeHttpClient.layerUndici),
    ),
);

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
