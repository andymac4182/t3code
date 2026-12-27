// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- a loopback HTTP listener in front of Node's own HTTP/2 client.
// The loopback address through which the app's windows reach one machine over sealed connections,
// as an SSH tunnel's local port does. Requests, pictures and WebSockets need nothing else.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import { packer, packsRequest, unpackedAnswer, unpacker, withPackedBody } from "./packedBodies.ts";
import type { KnownAddresses } from "./sealedAddresses.ts";
import { networkHere } from "./networkAddresses.ts";
import {
  openSealedConnection,
  type MachineAbilities,
  type SealedConnectionOptions,
} from "./sealedConnection.ts";
import { openBestWay, openDirectWay, watchNetwork, type Way } from "./sealedWays.ts";

const HOP_BY_HOP = new Set([
  "connection",
  "host",
  "http2-settings",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * Sockets and requests each have a connection of their own: on one, a small message would wait
 * behind whatever a large download has already put on the wire.
 */
type Lane = "sockets" | "requests";
const LANES: readonly Lane[] = ["sockets", "requests"];
/** For a connection to answer after this computer changed networks. */
const STILL_THERE_MS = 3_000;
/**
 * Somebody on the network can let a direct connection open and then swallow it, again and again.
 * After one that died without a word the server's way comes first for so long.
 */
const SERVER_FIRST_MS = 5 * 60_000;

type Request = (
  session: NodeHttp2.ClientHttp2Session,
  headers: NodeHttp2.OutgoingHttpHeaders,
  endStream: boolean,
) => NodeHttp2.ClientHttp2Stream;

export interface SealedGateway {
  readonly port: number;
  /** Resolves when the machine lets this app in, and says why when it does not. */
  readonly open: () => Promise<unknown>;
  readonly close: () => void;
}

const requestHeaders = (
  incoming: NodeHttp.IncomingHttpHeaders,
): Record<string, string | string[]> => {
  const nominated = new Set(
    (incoming.connection ?? "").split(",").map((name) => name.trim().toLowerCase()),
  );
  return Object.fromEntries(
    Object.entries(incoming).filter(
      (entry): entry is [string, string | string[]] =>
        entry[1] !== undefined && !HOP_BY_HOP.has(entry[0]) && !nominated.has(entry[0]),
    ),
  );
};

const responseHeaders = (incoming: NodeHttp2.IncomingHttpHeaders) =>
  Object.fromEntries(
    Object.entries(incoming).filter(
      (entry): entry is [string, string | string[]] =>
        entry[1] !== undefined && !entry[0].startsWith(":") && !HOP_BY_HOP.has(entry[0]),
    ),
  );

export async function openSealedGateway(
  options: SealedConnectionOptions & { readonly addresses: KnownAddresses },
): Promise<SealedGateway> {
  const { addresses } = options;
  // An invite works once, so only the first connection may carry it.
  let { invite } = options;
  const lanes = new Map<Lane, Promise<Way>>();
  /** All that are open, and what each still carries. */
  const sessions = new Map<NodeHttp2.ClientHttp2Session, Set<NodeHttp2.ClientHttp2Stream>>();
  /** These made way for a better one, and end with the last that they carry. */
  const retired = new WeakSet<NodeHttp2.ClientHttp2Session>();
  /** Connections whose machine said that it unpacks bodies. */
  const unpacking = new WeakSet<NodeHttp2.ClientHttp2Session>();
  /** What the machine opened for this app, and the network it is on then. */
  let passing: { readonly at: readonly string[]; readonly network: string } | undefined;
  let closed = false;
  let serverFirstUntil = 0;
  const serverFirst = () => options.machine.hostname !== "" && Date.now() < serverFirstUntil;

  const known = () => {
    const { invite: _spent, ...others } = options;
    const onSilence = () => (serverFirstUntil = Date.now() + SERVER_FIRST_MS);
    const rest = { ...others, onSilence };
    return invite === undefined ? rest : { ...rest, invite };
  };

  /**
   * Where to look for the machine now. What it opened for this app is asked for on that network
   * alone: elsewhere somebody else has the address, and would learn of it.
   */
  const directAddresses = () =>
    passing?.network === networkHere() ? [...addresses.get(), ...passing.at] : addresses.get();

  /** Whether the machine named a way that this app did not know. */
  const learn = (said: MachineAbilities, network: string, direct: boolean): boolean => {
    options.tickets?.put(said.tickets);
    if (said.passing) {
      const known = passing?.network === network && passing.at.join() === said.direct.join();
      passing = { at: said.direct, network };
      addresses.put([]);
      return !known;
    }
    // Over a connection of its own it has no reason to say this again.
    if (!direct) passing = undefined;
    return addresses.put(said.direct) && !direct;
  };

  /** Let `way` serve what `lane` asks for from now on, for as long as it is open. */
  const use = (lane: Lane, opening: Promise<Way>) => {
    lanes.set(lane, opening);
    const network = networkHere();
    const forget = () => {
      if (lanes.get(lane) === opening) lanes.delete(lane);
    };
    opening.then(({ connection: { http, welcomed }, direct }) => {
      welcomed.then(
        (said) => {
          invite = undefined;
          if (said.unpacks) unpacking.add(http);
          if (learn(said, network, direct)) void lookForDirect();
        },
        () => undefined,
      );
      sessions.set(http, new Set());
      http.once("close", () => {
        sessions.delete(http);
        forget();
      });
      http.once("goaway", forget);
      if (closed) http.destroy();
    }, forget);
    return opening;
  };

  const request: Request = (http, headers, endStream) => {
    const stream = http.request(headers, { endStream });
    const carried = sessions.get(http);
    carried?.add(stream);
    stream.once("close", () => {
      carried?.delete(stream);
      if (carried?.size === 0 && retired.has(http)) http.close();
    });
    return stream;
  };

  /**
   * What is under way on the old connection ends there, and nothing is cut off for this. So a
   * window's socket moves when it next opens, which it does after every change of network.
   */
  const improve = (lane: Lane, better: Way) => {
    const current = lanes.get(lane);
    if (closed || current === undefined) return better.connection.http.destroy();
    current.then(
      (old) => {
        if (lanes.get(lane) !== current || old.direct) return better.connection.http.destroy();
        void use(lane, Promise.resolve(better));
        // Not `close` yet: Node pings a session no more after that, and then a dead one is not seen.
        const { http } = old.connection;
        retired.add(http);
        if (sessions.get(http)?.size === 0) http.close();
      },
      () => better.connection.http.destroy(),
    );
  };

  const open = (lane: Lane): Promise<Way> => {
    const current = lanes.get(lane);
    if (current !== undefined) return current;
    const opening = use(
      lane,
      openBestWay(known(), directAddresses(), (better) => improve(lane, better), serverFirst()),
    );
    // A window that comes back wants both, and two at once cost no more time than one.
    if (invite === undefined)
      void open(lane === "sockets" ? "requests" : "sockets").catch(() => {});
    return opening;
  };

  /** One that takes requests: what opened a moment ago may have ended, or made way for a better one. */
  const session = async (lane: Lane): Promise<NodeHttp2.ClientHttp2Session> => {
    for (;;) {
      const opening = open(lane);
      const { http } = (await opening).connection;
      if (!http.closed && !http.destroyed) return http;
      if (lanes.get(lane) === opening) lanes.delete(lane);
    }
  };

  const lookForDirect = () =>
    Promise.all(
      LANES.map(async (lane) => {
        const way = await lanes.get(lane)?.catch(() => undefined);
        if (way === undefined || way.direct || invite !== undefined || serverFirst()) return;
        const better = await openDirectWay(known(), directAddresses()).catch(() => undefined);
        if (better !== undefined) improve(lane, better);
      }),
    );

  /** Ask over a connection of its own, because one that is open has asked on another network. */
  const askForDirect = async () => {
    const byServer = await lanes.get("requests")?.catch(() => undefined);
    if (byServer === undefined || byServer.direct || invite !== undefined || closed) return;
    const network = networkHere();
    const { http, welcomed } = await openSealedConnection(known());
    try {
      if (learn(await welcomed, network, false)) await lookForDirect();
    } finally {
      http.destroy();
    }
  };

  const stopWatching = watchNetwork(() => {
    // Another network, or the same after a while, has others on it.
    serverFirstUntil = 0;
    for (const http of sessions.keys()) {
      if (http.destroyed) continue;
      const late = setTimeout(() => http.destroy(), STILL_THERE_MS);
      http.ping(() => clearTimeout(late));
    }
    if (directAddresses().length > 0) void lookForDirect();
    else askForDirect().catch(() => undefined);
  });

  const server = NodeHttp.createServer({ requestTimeout: 0 });
  // The address the app asked for: the machine checks its signed requests against it.
  const address = () => `127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  // A web page elsewhere can point a name of its own at this port. The browser then sends that name.
  const isForUs = (request: NodeHttp.IncomingMessage) => request.headers.host === address();

  server.on("request", (asked, response) => {
    if (!isForUs(asked)) {
      response.writeHead(421).end();
      return;
    }
    // One that only reads is sent once more when its connection ends under it, as on a move.
    let again = asked.method === "GET" || asked.method === "HEAD";
    const failed = () => {
      if (response.headersSent || response.destroyed) response.destroy();
      else if (again) {
        again = false;
        session("requests").then(send).catch(failed);
      } else response.writeHead(502, { "cache-control": "no-store" }).end();
    };
    const send = (session: NodeHttp2.ClientHttp2Session) => {
      const hasBody =
        asked.headers["content-length"] !== undefined ||
        asked.headers["transfer-encoding"] !== undefined;
      const headers = requestHeaders(asked.headers);
      const packs =
        hasBody && unpacking.has(session) && packsRequest(asked.url ?? "/", asked.headers);
      const stream = request(
        session,
        {
          ...(packs ? withPackedBody(headers) : headers),
          ":method": asked.method,
          ":scheme": "http",
          ":authority": address(),
          ":path": asked.url,
        },
        !hasBody,
      );
      const pass = (
        answered: NodeHttp2.IncomingHttpHeaders & NodeHttp2.IncomingHttpStatusHeader,
      ) => {
        let answer;
        try {
          answer = unpackedAnswer(responseHeaders(answered));
        } catch (error) {
          stream.destroy(error as Error);
          return;
        }
        response.writeHead(answered[":status"] ?? 502, answer.headers);
        // The windows wait for the head of an event stream before its first event.
        response.flushHeaders();
        if (!answer.packed) {
          stream.pipe(response);
          return;
        }
        const unpacked = unpacker();
        unpacked.once("error", failed);
        unpacked.pipe(response);
        stream.pipe(unpacked);
      };
      // What came whole may still be on its way out.
      whenAnswered(stream, pass, failed, () => response.writableEnded);
      response.once("close", () => stream.close(NodeHttp2.constants.NGHTTP2_CANCEL));
      if (packs) {
        const packed = packer();
        packed.once("error", () => stream.destroy());
        packed.pipe(stream);
        asked.pipe(packed);
      } else if (hasBody) asked.pipe(stream);
    };
    session("requests").then(send).catch(failed);
  });

  server.on("upgrade", (asked, socket: NodeNet.Socket, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    socket.setNoDelay(true);
    const key = asked.headers["sec-websocket-key"];
    if (!isForUs(asked) || asked.headers.upgrade?.toLowerCase() !== "websocket" || !key) {
      socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
      return;
    }
    session("sockets")
      .then((http) => carryWebSocket(request, http, address(), asked, key, socket, head))
      .catch(() => socket.end("HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n"));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  return {
    port: (server.address() as NodeNet.AddressInfo).port,
    open: async () => {
      await (
        await open("requests")
      ).connection.welcomed;
    },
    close: () => {
      closed = true;
      stopWatching();
      server.close();
      server.closeAllConnections();
      for (const http of sessions.keys()) http.destroy();
    },
  };
}

/**
 * Tells once that the answer began and once that the stream was lost, and nothing after that: an
 * answer that comes as its connection ends is told later than the loss.
 */
export function whenAnswered(
  stream: NodeHttp2.ClientHttp2Stream,
  answered: (headers: NodeHttp2.IncomingHttpHeaders & NodeHttp2.IncomingHttpStatusHeader) => void,
  lost: () => void,
  isDone: () => boolean,
) {
  let whole = false;
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    lost();
  };
  stream.once("end", () => (whole = true));
  stream.once("response", (headers) => {
    if (!over) answered(headers);
  });
  stream.once("error", end);
  stream.once("aborted", end);
  stream.once("close", () => {
    if (!whole && !isDone()) end();
  });
}

/** RFC 6455 from the window, RFC 8441 to the machine, and the same frames between them. */
function carryWebSocket(
  send: Request,
  session: NodeHttp2.ClientHttp2Session,
  address: string,
  request: NodeHttp.IncomingMessage,
  key: string,
  socket: NodeStream.Duplex,
  head: Buffer,
) {
  const start = () => {
    const { "sec-websocket-key": _key, ...headers } = requestHeaders(request.headers);
    const stream = send(
      session,
      {
        ...headers,
        ":method": "CONNECT",
        ":protocol": "websocket",
        ":scheme": "http",
        ":authority": address,
        ":path": request.url,
      },
      false,
    );
    stream.once("response", (answer) => {
      const status = answer[":status"] ?? 502;
      const lines = Object.entries(responseHeaders(answer)).flatMap(([name, value]) =>
        [value].flat().map((one) => `${name}: ${one}\r\n`),
      );
      if (status !== 200) {
        socket.write(
          `HTTP/1.1 ${status} ${NodeHttp.STATUS_CODES[status] ?? ""}\r\n${lines.join("")}connection: close\r\n\r\n`,
        );
        stream.pipe(socket);
        return;
      }
      const accept = NodeCrypto.createHash("sha1")
        .update(key + WEBSOCKET_GUID)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n${lines.join("")}\r\n`,
      );
      if (head.length > 0) stream.write(head);
      stream.pipe(socket);
      socket.pipe(stream);
    });
    stream.on("error", () => socket.destroy());
    stream.once("close", () => socket.destroy());
    socket.once("close", () => stream.close(NodeHttp2.constants.NGHTTP2_CANCEL));
  };
  // The machine's settings say whether it takes WebSockets, and arrive with its first bytes.
  if (session.remoteSettings.enableConnectProtocol === true) return start();
  session.once("remoteSettings", start);
  session.once("close", () => socket.destroy());
}
