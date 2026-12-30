// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Node owns TLS and its carrier sockets.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import type * as NodeStream from "node:stream";

import * as NodeWS from "@effect/platform-node/NodeWS";
import type { SealedConnectionsMode } from "@t3tools/contracts/settings";
import { formatHostForUrl } from "@t3tools/shared/hostClassification";

import { isPrivateNetworkAddress } from "../startupAccess.ts";
import { SEALED_REQUIRED_HEADER } from "./config.ts";
import { isSealedHostSocket, serveSealedHostHttp } from "./SealedHostHttp.ts";
import type { SealedHostStore } from "./SealedHostStore.ts";
import { acceptSealedHostTls, makeSealedHostContext } from "./SealedHostTls.ts";

const PATH = "/agentuplink/sealed/0";
const FIRST = "x-sealed-hello";
const PASS = "x-sealed-pass";
const MAX_FIRST = 4096;
const MAX_PENDING = 32;
const MAX_SESSIONS = 64;
const MAX_SEEN_DIRECT = 4096;
const RECHECK_MS = 3000;
const ASK_LEASE_MS = 30_000;

export interface HostSealedSettings {
  readonly mode: SealedConnectionsMode;
  readonly listen: string | null;
  readonly hosted: boolean;
}

function localSealedAddress(address: string): boolean {
  return (
    isPrivateNetworkAddress(address) ||
    (NodeNet.isIPv6(address) && (address === "::1" || /^f[cd][\da-f]{2}:/i.test(address)))
  );
}

export function directAddresses(listen: string | null): readonly string[] {
  if (listen === null || listen === "ask") return [];
  const colon = listen.lastIndexOf(":");
  const address = listen.slice(0, colon).replace(/^\[(.+)\]$/, "$1");
  const port = listen.slice(colon + 1);
  if (address === "0.0.0.0" || address === "::") {
    const nearby = Object.values(NodeOS.networkInterfaces())
      .flatMap((network) => network ?? [])
      .filter(
        ({ address: candidate, internal }) =>
          !internal &&
          localSealedAddress(candidate) &&
          (address === "::" || NodeNet.isIPv4(candidate)),
      )
      .map(({ address: candidate }) => `${formatHostForUrl(candidate)}:${port}`);
    return [...new Set(nearby)].slice(0, 8);
  }
  return localSealedAddress(address) ? [listen] : [];
}

function firstRecord(request: NodeHttp.IncomingMessage): Buffer | undefined {
  const encoded = request.headers[FIRST];
  if (typeof encoded !== "string" || encoded.length > MAX_FIRST) return undefined;
  const first = Buffer.from(encoded, "base64url");
  if (first[0] === 0x16 && first.toString("base64url") === encoded) return first;
  return undefined;
}

function refuse(response: NodeHttp.ServerResponse, announce = false): void {
  response.writeHead(403, {
    connection: "close",
    "cache-control": "no-store",
    "content-type": "text/plain",
    ...(announce ? { [SEALED_REQUIRED_HEADER]: "1" } : {}),
  });
  response.end("This T3 Code host requires a sealed connection.\n");
}

/** The WebSocket is a carrier. TLS, authorization and application dispatch all live in T3 Code. */
export function installSealedHostIngress(
  server: NodeHttp.Server,
  store: SealedHostStore,
  initial: HostSealedSettings,
) {
  const websockets = new NodeWS.WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: 256 * 1024,
  });
  const carriers = new Set<NodeStream.Duplex>();
  const directCarriers = new Set<NodeStream.Duplex>();
  const pending = new Set<NodeStream.Duplex>();
  // A carrier can arrive while migrations are running. The first admitted connection
  // installs request and upgrade markers which the startup guard would mistake for
  // application handlers. Keep these sockets under the existing pending limit and
  // deadline, before the host reads a one-use invite.
  let starting: Map<NodeStream.Duplex, () => Promise<void>> | undefined = new Map();
  const sessions = new Map<NodeStream.Duplex, string>();
  const oldUpgrades = new Set<NodeStream.Duplex>();
  const directSockets = new Set<NodeNet.Socket>();
  const seenDirect = new Set<string>();
  let settings = initial;
  let directServer: NodeHttp.Server | undefined;
  let bound: string | null = null;
  let asked: NodeHttp.Server | undefined;
  let openingAsk: Promise<NodeHttp.Server | undefined> | undefined;
  let askExpiry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let checking = false;
  let cachedTls:
    | {
        readonly certificate: string;
        readonly privateKey: string;
        readonly context: ReturnType<typeof makeSealedHostContext>;
      }
    | undefined;

  websockets.on("headers", (headers) => headers.push(`${FIRST}: read`));

  const serving = () => !closed && settings.mode !== "off";
  const allowsCarrier = (direct: boolean) => serving() && (direct || settings.hosted);

  const admit = async (
    raw: NodeStream.Duplex,
    carrier: NodeStream.Duplex,
    first: Buffer,
    direct: boolean,
  ) => {
    try {
      const identity = await store.identity();
      if (carrier.destroyed || !allowsCarrier(direct)) return;
      if (
        cachedTls?.certificate !== identity.certificate ||
        cachedTls.privateKey !== identity.privateKey
      ) {
        cachedTls = { ...identity, context: makeSealedHostContext(identity) };
      }
      carrier.unshift(first);
      const accepted = await acceptSealedHostTls(carrier, {
        secureContext: cachedTls.context,
        authorize: async (input) => {
          const result = await store.authorize({
            publicPoint: input.publicPoint,
            name: input.name ?? "Desktop",
            ...(input.invite === undefined ? {} : { invite: input.invite }),
          });
          if (!result.allowed) return result;
          const temporary = await offerDirect(input.here);
          return temporary.length > 0
            ? { allowed: true, direct: temporary, passing: true }
            : { allowed: true, direct: directAddresses(bound) };
        },
      });
      pending.delete(raw);
      if (!accepted || carrier.destroyed || !allowsCarrier(direct)) return;
      sessions.set(raw, accepted.deviceId);
      serveSealedHostHttp(accepted.socket, server, direct);
    } catch {
      carrier.destroy();
    } finally {
      pending.delete(raw);
      if (!sessions.has(raw)) carrier.destroy();
    }
  };

  const takeDirectPass = async (first: Buffer, pass: string | string[] | undefined) => {
    if (typeof pass !== "string" || !(await store.allowsDirect(first, pass))) return false;
    const id = NodeCrypto.createHash("sha256").update(first).digest("base64url");
    if (seenDirect.has(id)) return false;
    seenDirect.add(id);
    if (seenDirect.size > MAX_SEEN_DIRECT) {
      const oldest = seenDirect.values().next().value;
      if (oldest !== undefined) seenDirect.delete(oldest);
    }
    return true;
  };

  const upgrade = (
    request: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
    direct: boolean,
  ) => {
    socket.on("error", () => socket.destroy());
    const first = firstRecord(request);
    if (
      !allowsCarrier(direct) ||
      request.url !== PATH ||
      request.headers.origin !== undefined ||
      first === undefined ||
      pending.size >= MAX_PENDING ||
      carriers.size >= MAX_SESSIONS
    ) {
      socket.destroy();
      return;
    }
    pending.add(socket);
    carriers.add(socket);
    if (direct) directCarriers.add(socket);
    const timer = setTimeout(() => socket.destroy(), 5000);
    timer.unref();
    socket.once("close", () => {
      clearTimeout(timer);
      starting?.delete(socket);
      carriers.delete(socket);
      directCarriers.delete(socket);
      pending.delete(socket);
      sessions.delete(socket);
    });
    const proceed = async () => {
      try {
        if (socket.destroyed || !allowsCarrier(direct)) return;
        if (direct && !(await takeDirectPass(first, request.headers[PASS]))) {
          socket.destroy();
          return;
        }
        if (socket.destroyed || !allowsCarrier(direct)) {
          socket.destroy();
          return;
        }
        websockets.handleUpgrade(request, socket, head, (webSocket) => {
          const carrier = NodeWS.createWebSocketStream(webSocket);
          carrier.on("error", () => carrier.destroy());
          void admit(socket, carrier, first, direct);
        });
      } catch {
        socket.destroy();
      } finally {
        clearTimeout(timer);
      }
    };
    if (starting) starting.set(socket, proceed);
    else void proceed();
  };

  const emit = server.emit.bind(server);
  server.emit = (event: string, ...args: unknown[]) => {
    if (event === "request" || event === "checkContinue" || event === "checkExpectation") {
      const [request, response] = args as [NodeHttp.IncomingMessage, NodeHttp.ServerResponse];
      if (
        request.url === PATH ||
        (settings.mode === "only" && !isSealedHostSocket(request.socket))
      ) {
        refuse(
          response,
          settings.hosted &&
            settings.mode === "only" &&
            request.url === "/.well-known/t3/environment",
        );
        return true;
      }
    }
    if (event === "upgrade") {
      const [request, socket, head] = args as [NodeHttp.IncomingMessage, NodeStream.Duplex, Buffer];
      if (request.url === PATH) {
        upgrade(request, socket, head, false);
        return true;
      }
      if (!isSealedHostSocket(socket)) {
        if (settings.mode === "only") {
          socket.destroy();
          return true;
        }
        oldUpgrades.add(socket);
        socket.once("close", () => oldUpgrades.delete(socket));
      }
    }
    return emit(event, ...args);
  };

  async function openPrivateListener(host: string, port: number): Promise<NodeHttp.Server> {
    const listener = NodeHttp.createServer(
      { headersTimeout: 30_000, requestTimeout: 30_000 },
      (_request, response) => refuse(response),
    );
    listener.on("connection", (socket) => {
      if (
        ![socket.localAddress, socket.remoteAddress].every(
          (address) => address !== undefined && localSealedAddress(address),
        )
      ) {
        socket.destroy();
        return;
      }
      directSockets.add(socket);
      socket.once("close", () => directSockets.delete(socket));
    });
    listener.on("upgrade", (request, socket, head) => upgrade(request, socket, head, true));
    listener.maxConnections = MAX_SESSIONS;
    return new Promise((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(port, host, () => {
        listener.off("error", reject);
        listener.on("error", () => undefined);
        resolve(listener);
      });
    });
  }

  const expireAsk = () => {
    clearTimeout(askExpiry);
    asked?.close();
    asked = undefined;
  };

  async function offerDirect(here: readonly string[]): Promise<readonly string[]> {
    if (!serving() || settings.listen !== "ask" || here.length === 0) return [];
    openingAsk ??= asked
      ? Promise.resolve(asked)
      : openPrivateListener("0.0.0.0", 0).catch(() => undefined);
    const opening = openingAsk;
    const listener = await opening;
    if (openingAsk === opening) openingAsk = undefined;
    if (!listener) return [];
    if (!serving() || settings.listen !== "ask") {
      listener.close();
      return [];
    }
    asked = listener;
    clearTimeout(askExpiry);
    askExpiry = setTimeout(expireAsk, ASK_LEASE_MS);
    askExpiry.unref();
    const address = listener.address();
    return address && typeof address === "object" ? directAddresses(`0.0.0.0:${address.port}`) : [];
  }

  const closeDirect = () => {
    expireAsk();
    directServer?.close();
    directServer = undefined;
    bound = null;
    for (const socket of directSockets) socket.destroy();
    for (const socket of directCarriers) socket.destroy();
  };

  const refresh = async (next: HostSealedSettings) => {
    if (closed) return;
    const previous = settings;
    settings = next;
    if (next.mode === "only" && previous.mode !== "only") {
      for (const socket of oldUpgrades) socket.destroy();
      // End outstanding unsealed HTTP connections when the host starts requiring sealing.
      server.closeAllConnections();
    }
    for (const carrier of carriers) {
      if (!allowsCarrier(directCarriers.has(carrier))) carrier.destroy();
    }
    const listen = next.mode === "off" || next.listen === "ask" ? null : next.listen;
    if (
      listen === bound &&
      (listen !== null || (next.listen === previous.listen && next.mode === previous.mode))
    )
      return;
    closeDirect();
    if (listen === null) return;

    const colon = listen.lastIndexOf(":");
    const host = listen.slice(0, colon).replace(/^\[(.+)\]$/, "$1");
    const port = Number(listen.slice(colon + 1));
    const listener = await openPrivateListener(host, port);
    if (closed || settings !== next) listener.close();
    else {
      directServer = listener;
      bound = listen;
    }
  };

  const recheck = setInterval(() => {
    if (checking || sessions.size === 0) return;
    checking = true;
    const active = [...sessions];
    void store
      .list()
      .catch(() => [])
      .then((devices) => {
        const approved = new Set(devices.map(({ id }) => id));
        for (const [socket, device] of active) {
          if (!approved.has(device)) socket.destroy();
        }
      })
      .finally(() => {
        checking = false;
      });
  }, RECHECK_MS);
  recheck.unref();

  return {
    refresh,
    routesReady() {
      const waiting = starting;
      if (!waiting || closed) return;
      starting = undefined;
      for (const proceed of waiting.values()) void proceed();
    },
    close() {
      closed = true;
      starting?.clear();
      clearInterval(recheck);
      closeDirect();
      for (const carrier of carriers) carrier.destroy();
      websockets.close();
      server.emit = emit;
    },
  };
}
