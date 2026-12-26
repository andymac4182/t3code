// oxlint-disable effecttsgo/node-builtin-import -- a loopback HTTP listener in front of Node's own HTTP/2 client.
// The loopback address through which the app's windows reach one machine over sealed connections,
// as an SSH tunnel's local port does. Requests, pictures and WebSockets need nothing else.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import { packer, packsRequest, unpackedAnswer, unpacker, withPackedBody } from "./packedBodies.ts";
import {
  openSealedConnection,
  type SealedConnection,
  type SealedConnectionOptions,
} from "./sealedConnection.ts";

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

export async function openSealedGateway(options: SealedConnectionOptions): Promise<SealedGateway> {
  // An invite works once, so only the first connection may carry it.
  let { invite } = options;
  const lanes = new Map<Lane, Promise<SealedConnection>>();
  /** Connections whose machine said that it unpacks bodies. */
  const unpacking = new WeakSet<NodeHttp2.ClientHttp2Session>();
  let closed = false;

  const open = (lane: Lane): Promise<SealedConnection> => {
    const current = lanes.get(lane);
    if (current !== undefined) return current;
    const { invite: _spent, ...known } = options;
    const opening = openSealedConnection(invite === undefined ? known : { ...known, invite });
    lanes.set(lane, opening);
    // A window that comes back wants both, and two at once cost no more time than one.
    if (invite === undefined)
      void open(lane === "sockets" ? "requests" : "sockets").catch(() => {});
    const forget = () => {
      if (lanes.get(lane) === opening) lanes.delete(lane);
    };
    opening.then(({ http, welcomed }) => {
      welcomed.then(
        ({ unpacks, tickets }) => {
          invite = undefined;
          options.tickets?.put(tickets);
          if (unpacks) unpacking.add(http);
        },
        () => undefined,
      );
      http.once("close", forget);
      http.once("goaway", forget);
      if (closed) http.destroy();
    }, forget);
    return opening;
  };

  const server = NodeHttp.createServer({ requestTimeout: 0 });
  // The address the app asked for: the machine checks its signed requests against it.
  const address = () => `127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  // A web page elsewhere can point a name of its own at this port. The browser then sends that name.
  const isForUs = (request: NodeHttp.IncomingMessage) => request.headers.host === address();

  server.on("request", (request, response) => {
    if (!isForUs(request)) {
      response.writeHead(421).end();
      return;
    }
    const failed = () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502, { "cache-control": "no-store" }).end();
    };
    open("requests").then(({ http: session }) => {
      const hasBody =
        request.headers["content-length"] !== undefined ||
        request.headers["transfer-encoding"] !== undefined;
      const headers = requestHeaders(request.headers);
      const packs =
        hasBody && unpacking.has(session) && packsRequest(request.url ?? "/", request.headers);
      const stream = session.request(
        {
          ...(packs ? withPackedBody(headers) : headers),
          ":method": request.method,
          ":scheme": "http",
          ":authority": address(),
          ":path": request.url,
        },
        { endStream: !hasBody },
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
        request.pipe(packed);
      } else if (hasBody) request.pipe(stream);
    }, failed);
  });

  server.on("upgrade", (request, socket: NodeNet.Socket, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    socket.setNoDelay(true);
    const key = request.headers["sec-websocket-key"];
    if (!isForUs(request) || request.headers.upgrade?.toLowerCase() !== "websocket" || !key) {
      socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
      return;
    }
    open("sockets").then(
      ({ http }) => carryWebSocket(http, address(), request, key, socket, head),
      () => socket.end("HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n"),
    );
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
      ).welcomed;
    },
    close: () => {
      closed = true;
      server.close();
      server.closeAllConnections();
      for (const lane of lanes.values()) {
        lane.then(
          ({ http }) => http.destroy(),
          () => undefined,
        );
      }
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
  session: NodeHttp2.ClientHttp2Session,
  address: string,
  request: NodeHttp.IncomingMessage,
  key: string,
  socket: NodeStream.Duplex,
  head: Buffer,
) {
  const start = () => {
    const { "sec-websocket-key": _key, ...headers } = requestHeaders(request.headers);
    const stream = session.request(
      {
        ...headers,
        ":method": "CONNECT",
        ":protocol": "websocket",
        ":scheme": "http",
        ":authority": address,
        ":path": request.url,
      },
      { endStream: false },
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
