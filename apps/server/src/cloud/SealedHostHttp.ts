// oxlint-disable effecttsgo/node-builtin-import -- the admitted TLS stream stays in-process.
// The local socket pair lets Node's existing HTTP server own parsing, streaming and WebSocket upgrades.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";
import * as NodeZlib from "node:zlib";
import { sampleSealedCompression } from "@t3tools/shared/sealedCompression";

const HOP_BY_HOP = new Set([
  "connection",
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
const PACKED = "x-agent-uplink-packed";
const UNPACKED_LENGTH = "x-agent-uplink-length";
const MIN_PACKED_BYTES = 512;
const MAX_SEALED_HTTP2_SESSIONS = 64;
const MAX_STREAMS_PER_SESSION = 32;
const UPLOAD_STREAM_WINDOW = 512 * 1024;
// Leave room for another upload without allowing every stream to fill a full window at once.
const UPLOAD_SESSION_WINDOW = 2 * UPLOAD_STREAM_WINDOW;
const MAX_HEADER_LIST_SIZE = 32 * 1024;

const PRIVATE_ANYWHERE =
  /token|passw|secret|credential|oauth|signin|signup|login|logon|apikey|authent|authori[sz]/;
const PRIVATE_WORD =
  /(^|[^a-z0-9])(auth|sign|sso|saml|oidc|otp|totp|mfa|keys?|jwt|callback|connect|pair|redeem|approve)([^a-z0-9]|$)/;
const PACKED_TYPE =
  /^(image\/(?!svg\+xml)|video\/|audio\/|font\/woff|application\/(zip|gzip|zstd|x-7z-compressed|x-xz|x-bzip2|pdf)(;|\s|$))/i;

const constants = NodeZlib.constants;
const admittedSockets = new Set<NodeTls.TLSSocket>();
const sealedSockets = new WeakSet<object>();
const sealedRequests = new WeakSet<object>();
const sealedSocketRoutes = new WeakMap<object, "direct" | "hosted">();
const markedServers = new WeakSet<NodeHttp.Server>();

/** The request came from an already admitted sealed TLS carrier. */
export function isSealedHostRequest(request: NodeHttp.IncomingMessage): boolean {
  return sealedRequests.has(request) || isSealedHostSocket(request.socket);
}

/** The socket was created inside the sealed HTTP bridge, never accepted from the network. */
export function isSealedHostSocket(socket: unknown): boolean {
  return typeof socket === "object" && socket !== null && sealedSockets.has(socket);
}

/** The direct or hosted route stamped on a bridge-created request socket. */
export function sealedHostRequestRoute(request: unknown): "direct" | "hosted" | undefined {
  if (typeof request !== "object" || request === null || !("socket" in request)) return undefined;
  const socket = (request as { readonly socket?: unknown }).socket;
  return typeof socket === "object" && socket !== null ? sealedSocketRoutes.get(socket) : undefined;
}

/**
 * Serves HTTP/2 from an admitted TLS socket through the existing Node HTTP server.
 * `clientUnpacks` is the authenticated client's negotiated zstd response capability.
 * `direct` records whether admission came through the private direct listener.
 */
export function serveSealedHostHttp(
  socket: NodeTls.TLSSocket,
  server: NodeHttp.Server,
  clientUnpacks = false,
  direct = false,
): void {
  if (socket.destroyed || admittedSockets.has(socket)) return;
  if (admittedSockets.size >= MAX_SEALED_HTTP2_SESSIONS) {
    socket.destroy();
    return;
  }

  admittedSockets.add(socket);
  markSealedSocket(socket, direct);
  installRequestMarker(server);

  const transport = makeHttp2Transport(socket);
  let session: NodeHttp2.ServerHttp2Session;
  try {
    session = NodeHttp2.performServerHandshake(transport.duplex, {
      settings: {
        enableConnectProtocol: true,
        initialWindowSize: UPLOAD_STREAM_WINDOW,
        maxConcurrentStreams: MAX_STREAMS_PER_SESSION,
        maxHeaderListSize: MAX_HEADER_LIST_SIZE,
      },
    });
    session.setLocalWindowSize(UPLOAD_SESSION_WINDOW);
  } catch {
    admittedSockets.delete(socket);
    sealedSockets.delete(socket);
    sealedSocketRoutes.delete(socket);
    transport.duplex.destroy();
    return;
  }

  session.on("error", () => socket.destroy());
  session.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    const authority = validAuthority(headers);
    if (authority === undefined) {
      rejectStream(stream, 421);
      return;
    }

    if (headers[":method"] === "CONNECT") {
      if (headers[":protocol"] !== "websocket") {
        rejectStream(stream, 405);
        return;
      }
      bridgeWebSocket(stream, headers, authority, server, direct);
      return;
    }

    const method = headerString(headers[":method"]);
    const path = headerString(headers[":path"]);
    if (!method || !path || (!path.startsWith("/") && path !== "*")) {
      rejectStream(stream, 400);
      return;
    }
    bridgeRequest(stream, headers, authority, method, path, server, clientUnpacks, direct);
  });

  const cleanup = () => {
    admittedSockets.delete(socket);
    sealedSockets.delete(socket);
    sealedSocketRoutes.delete(socket);
  };
  socket.once("close", cleanup);
  session.once("close", () => {
    admittedSockets.delete(socket);
    sealedSockets.delete(socket);
    sealedSocketRoutes.delete(socket);
    if (!transport.duplex.destroyed) transport.duplex.destroy();
    if (!socket.destroyed) socket.end();
  });
  transport.start();
}

interface Http2Transport {
  readonly duplex: NodeStream.Duplex;
  readonly start: () => void;
}

/** Set up HTTP/2 before releasing bytes that TLS may already have buffered. */
function makeHttp2Transport(socket: NodeTls.TLSSocket): Http2Transport {
  socket.pause();
  let started = false;
  const duplex = new NodeStream.Duplex({
    read: () => {
      if (started && !socket.destroyed) socket.resume();
    },
    write: (chunk, _encoding, callback) => {
      if (socket.destroyed) {
        callback(new Error("The sealed TLS socket is closed"));
        return;
      }
      socket.write(chunk, callback);
    },
    final: (callback) => socket.end(callback),
    destroy: (error, callback) => {
      if (!socket.destroyed) socket.destroy(error ?? undefined);
      callback(error);
    },
  });
  duplex.on("error", () => undefined);

  const onData = (chunk: Buffer) => {
    if (!duplex.push(chunk)) socket.pause();
  };
  socket.on("data", onData);
  socket.once("end", () => duplex.push(null));
  socket.once("close", () => {
    if (!duplex.destroyed) duplex.destroy();
  });

  return {
    duplex,
    start: () => {
      started = true;
      socket.resume();
    },
  };
}

function installRequestMarker(server: NodeHttp.Server): void {
  if (markedServers.has(server)) return;
  markedServers.add(server);
  server.prependListener("request", (request) => {
    if (!isSealedHostSocket(request.socket)) return;
    sealedRequests.add(request);
    // The HTTP/1 pair is an implementation detail. Keep the request's actual wire version visible.
    request.httpVersion = "2.0";
    request.httpVersionMajor = 2;
    request.httpVersionMinor = 0;
    replaceIncomingHeaders(request, stripHopByHop(request.headers));
  });
  server.prependListener("upgrade", (request) => {
    if (isSealedHostSocket(request.socket)) sealedRequests.add(request);
  });
}

function markSealedSocket(socket: object, direct: boolean): void {
  sealedSockets.add(socket);
  sealedSocketRoutes.set(socket, direct ? "direct" : "hosted");
}

function forwardRequestTimeout(
  socket: NodeStream.Duplex,
  stream: NodeHttp2.ServerHttp2Stream,
): void {
  let listening = false;
  const onTimeout = () => socket.emit("timeout");
  Object.defineProperty(socket, "setTimeout", {
    configurable: true,
    value: (msecs: number, callback?: () => void) => {
      if (!listening) {
        listening = true;
        stream.on("timeout", onTimeout);
        socket.once("close", () => stream.off("timeout", onTimeout));
      }
      stream.setTimeout(msecs);
      if (callback !== undefined) socket.once("timeout", callback);
      return socket;
    },
  });
}

function bridgeRequest(
  stream: NodeHttp2.ServerHttp2Stream,
  headers: NodeHttp2.IncomingHttpHeaders,
  authority: ParsedAuthority,
  method: string,
  path: string,
  server: NodeHttp.Server,
  clientUnpacks: boolean,
  direct: boolean,
): void {
  const incoming = toIncomingHeaders(headers, authority.value);
  const packed = headerString(headers[PACKED]);
  const packedLength = headerString(headers[UNPACKED_LENGTH]);

  let expectedLength: number | undefined;
  if (packed !== undefined) {
    if (packed !== "zstd" || incoming["content-encoding"] !== undefined) {
      rejectStream(stream, 400);
      return;
    }
    if (packedLength !== undefined) {
      if (!/^\d+$/.test(packedLength) || !Number.isSafeInteger(Number(packedLength))) {
        rejectStream(stream, 400);
        return;
      }
      expectedLength = Number(packedLength);
      incoming["content-length"] = packedLength;
    }
    if (!bodyPolicyAllows(path, incoming)) {
      rejectStream(stream, 400);
      return;
    }
  } else if (packedLength !== undefined) {
    rejectStream(stream, 400);
    return;
  }

  if (clientUnpacks && responsePolicyAllowsZstd(method, path, incoming)) {
    // Compression is negotiated inside the sealed carrier; let the server return the plain body.
    incoming["accept-encoding"] = "identity";
  }

  const pair = NodeStream.duplexPair();
  const [inside, outside] = pair;
  markSealedSocket(inside, direct);
  markSealedSocket(outside, direct);
  forwardRequestTimeout(inside, stream);
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    sealedSockets.delete(inside);
    sealedSockets.delete(outside);
    sealedSocketRoutes.delete(inside);
    sealedSocketRoutes.delete(outside);
    inside.destroy();
    outside.destroy();
  };

  server.emit("connection", inside as unknown as NodeNet.Socket);

  let request: NodeHttp.ClientRequest;
  try {
    request = NodeHttp.request({
      protocol: "http:",
      host: authority.hostname,
      port: authority.port,
      method,
      path,
      headers: incoming,
      createConnection: () => outside as unknown as NodeNet.Socket,
    });
  } catch {
    rejectStream(stream, 502);
    cleanup();
    return;
  }

  let responseStarted = false;
  const fail = () => {
    if (stream.destroyed) return;
    if (responseStarted) stream.destroy();
    else {
      responseStarted = true;
      rejectStream(stream, 502);
    }
    cleanup();
  };

  request.on("continue", () => {
    if (stream.destroyed || stream.headersSent) return;
    try {
      stream.additionalHeaders({ ":status": 100 });
    } catch {
      stream.close(NodeHttp2.constants.NGHTTP2_CANCEL);
    }
  });
  request.once("response", (response) => {
    if (stream.destroyed) {
      response.destroy();
      cleanup();
      return;
    }
    responseStarted = true;
    forwardResponse(response, stream, {
      method,
      path,
      requestHeaders: incoming,
      clientUnpacks,
    });
  });
  request.once("upgrade", (response, upgradedSocket, head) => {
    if (stream.destroyed) {
      upgradedSocket.destroy();
      cleanup();
      return;
    }
    responseStarted = true;
    forwardUpgrade(response, upgradedSocket, head, stream);
  });
  request.once("error", fail);
  request.once("close", () => {
    if (!responseStarted && !stream.destroyed) fail();
  });
  stream.once("close", () => {
    request.destroy();
    cleanup();
  });

  request.flushHeaders();
  if (packed === "zstd") {
    const unpacker = makeUnpacker();
    const verifier = exactLengthVerifier(expectedLength);
    // An HTTP/1 response can close its socket while the inner response is still streaming.
    verifier.pipe(request);
    NodeStream.pipeline(stream, unpacker, verifier, (error) => {
      if (error && !stream.destroyed) stream.close(NodeHttp2.constants.NGHTTP2_PROTOCOL_ERROR);
    });
  } else {
    stream.pipe(request);
  }
}

function bridgeWebSocket(
  stream: NodeHttp2.ServerHttp2Stream,
  headers: NodeHttp2.IncomingHttpHeaders,
  authority: ParsedAuthority,
  server: NodeHttp.Server,
  direct: boolean,
): void {
  const path = headerString(headers[":path"]);
  if (!path || (!path.startsWith("/") && path !== "*")) {
    rejectStream(stream, 400);
    return;
  }
  const incoming = toIncomingHeaders(headers, authority.value);
  delete incoming[PACKED];
  delete incoming[UNPACKED_LENGTH];
  incoming.connection = "Upgrade";
  incoming.upgrade = "websocket";
  incoming["sec-websocket-key"] = NodeCrypto.randomBytes(16).toString("base64");
  incoming["sec-websocket-version"] = "13";

  const [inside, outside] = NodeStream.duplexPair();
  markSealedSocket(inside, direct);
  markSealedSocket(outside, direct);
  server.emit("connection", inside as unknown as NodeNet.Socket);

  let request: NodeHttp.ClientRequest;
  try {
    request = NodeHttp.request({
      protocol: "http:",
      host: authority.hostname,
      port: authority.port,
      method: "GET",
      path,
      headers: incoming,
      createConnection: () => outside as unknown as NodeNet.Socket,
    });
  } catch {
    rejectStream(stream, 502);
    inside.destroy();
    outside.destroy();
    return;
  }

  let upgraded = false;
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    sealedSockets.delete(inside);
    sealedSockets.delete(outside);
    sealedSocketRoutes.delete(inside);
    sealedSocketRoutes.delete(outside);
    inside.destroy();
    outside.destroy();
  };
  request.once("response", (response) => {
    if (upgraded) return;
    upgraded = true;
    const responseHeaders = cleanUpgradeHeaders(response.headers);
    const status = response.statusCode ?? 502;
    responseStarted(stream, status, responseHeaders);
    response.pipe(stream);
    response.once("end", () => cleanup());
  });
  request.once("upgrade", (response, upgradedSocket, head) => {
    if (stream.destroyed) {
      upgradedSocket.destroy();
      cleanup();
      return;
    }
    upgraded = true;
    const responseHeaders = cleanUpgradeHeaders(response.headers);
    responseStarted(
      stream,
      response.statusCode === 101 ? 200 : (response.statusCode ?? 502),
      responseHeaders,
    );
    if (head.length > 0) stream.write(head);
    upgradedSocket.on("error", () => stream.destroy());
    stream.on("error", () => upgradedSocket.destroy());
    upgradedSocket.pipe(stream);
    stream.pipe(upgradedSocket);
  });
  request.once("error", () => {
    if (!stream.destroyed && !upgraded) rejectStream(stream, 502);
    cleanup();
  });
  stream.once("close", () => {
    request.destroy();
    cleanup();
  });
  request.end();
}

function forwardResponse(
  response: NodeHttp.IncomingMessage,
  stream: NodeHttp2.ServerHttp2Stream,
  options: {
    readonly method: string;
    readonly path: string;
    readonly requestHeaders: NodeHttp.IncomingHttpHeaders;
    readonly clientUnpacks: boolean;
  },
): void {
  const status = response.statusCode ?? 502;
  const headers = cleanOutgoingHeaders(response.headers);
  const eligible =
    options.clientUnpacks &&
    responsePolicyAllowsZstd(options.method, options.path, options.requestHeaders) &&
    responseBodyPolicyAllowsZstd(status, options.requestHeaders, headers);

  const forward = (pack: boolean) => {
    if (stream.destroyed) {
      response.destroy();
      return;
    }
    const fail = (error: NodeJS.ErrnoException | null) => {
      if (error && !stream.destroyed) stream.destroy(error);
    };
    if (pack) {
      const length = headerString(headers["content-length"]);
      const packed: NodeHttp2.OutgoingHttpHeaders = { ...headers, [PACKED]: "zstd" };
      delete packed["content-length"];
      if (length !== undefined) packed[UNPACKED_LENGTH] = length;
      responseStarted(stream, status, packed);
      NodeStream.pipeline(response, makePacker(), stream, fail);
    } else {
      responseStarted(stream, status, headers);
      NodeStream.pipeline(response, stream, fail);
    }
  };
  const selection = eligible
    ? sampleSealedCompression(response, headers["content-length"])
    : undefined;
  if (selection) void selection.then(forward).catch((cause) => stream.destroy(cause as Error));
  else forward(eligible);
}

function responseStarted(
  stream: NodeHttp2.ServerHttp2Stream,
  status: number,
  headers: NodeHttp2.OutgoingHttpHeaders,
): void {
  if (stream.destroyed) return;
  try {
    stream.respond({ ":status": status, ...headers });
  } catch (error) {
    stream.destroy(error as Error);
  }
}

function forwardUpgrade(
  response: NodeHttp.IncomingMessage,
  socket: NodeStream.Duplex,
  head: Buffer,
  stream: NodeHttp2.ServerHttp2Stream,
): void {
  const headers = cleanUpgradeHeaders(response.headers);
  responseStarted(
    stream,
    response.statusCode === 101 ? 200 : (response.statusCode ?? 502),
    headers,
  );
  if (head.length > 0) stream.write(head);
  socket.on("error", () => stream.destroy());
  stream.on("error", () => socket.destroy());
  socket.pipe(stream);
  stream.pipe(socket);
}

function rejectStream(stream: NodeHttp2.ServerHttp2Stream, status: number): void {
  if (stream.destroyed) return;
  try {
    stream.respond(
      { ":status": status, "content-length": "0", "cache-control": "no-store" },
      { endStream: true },
    );
  } catch {
    stream.close(NodeHttp2.constants.NGHTTP2_PROTOCOL_ERROR);
  }
}

interface ParsedAuthority {
  readonly value: string;
  readonly hostname: string;
  readonly port: number;
}

function validAuthority(headers: NodeHttp2.IncomingHttpHeaders): ParsedAuthority | undefined {
  const authority = headerString(headers[":authority"]);
  const host = headerString(headers.host);
  if (
    (headers[":authority"] !== undefined && authority === undefined) ||
    (headers.host !== undefined && host === undefined)
  )
    return undefined;
  if (!authority && !host) return undefined;
  if (authority && host && authority.toLowerCase() !== host.toLowerCase()) return undefined;
  const value = authority ?? host;
  if (!value || /[\s\r\n/@?#]/.test(value)) return undefined;
  try {
    const parsed = new URL(`http://${value}`);
    if (
      parsed.hostname === "" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    )
      return undefined;
    return {
      value,
      hostname: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 80,
    };
  } catch {
    return undefined;
  }
}

function toIncomingHeaders(
  headers: NodeHttp2.IncomingHttpHeaders,
  authority: string,
): NodeHttp.IncomingHttpHeaders {
  const result: NodeHttp.IncomingHttpHeaders = {};
  const nominated = connectionTokens(headers.connection);
  for (const [name, value] of Object.entries(headers)) {
    if (
      name.startsWith(":") ||
      name === "host" ||
      name === PACKED ||
      name === UNPACKED_LENGTH ||
      HOP_BY_HOP.has(name) ||
      nominated.has(name) ||
      value === undefined
    )
      continue;
    result[name] = value;
  }
  result.host = headerString(headers.host) ?? authority;
  return result;
}

function cleanOutgoingHeaders(
  headers: NodeHttp.IncomingHttpHeaders,
): NodeHttp2.OutgoingHttpHeaders {
  const nominated = connectionTokens(headers.connection);
  const result: NodeHttp2.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (
      name.startsWith(":") ||
      name === "host" ||
      name === PACKED ||
      name === UNPACKED_LENGTH ||
      HOP_BY_HOP.has(name) ||
      nominated.has(name) ||
      value === undefined
    )
      continue;
    result[name] = value;
  }
  return result;
}

function cleanUpgradeHeaders(headers: NodeHttp.IncomingHttpHeaders): NodeHttp2.OutgoingHttpHeaders {
  const result = cleanOutgoingHeaders(headers);
  // RFC 8441 lets the desktop gateway calculate the accept value from its local browser's key.
  delete result["sec-websocket-accept"];
  return result;
}

function stripHopByHop(headers: NodeHttp.IncomingHttpHeaders): NodeHttp.IncomingHttpHeaders {
  const nominated = connectionTokens(headers.connection);
  const result: NodeHttp.IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(name) && !nominated.has(name) && value !== undefined) result[name] = value;
  }
  return result;
}

function replaceIncomingHeaders(
  request: NodeHttp.IncomingMessage,
  headers: NodeHttp.IncomingHttpHeaders,
): void {
  request.headers = headers;
  request.rawHeaders = Object.entries(headers)
    .flatMap(([name, value]) =>
      (Array.isArray(value) ? value : value === undefined ? [] : [value]).map((item) => [
        name,
        String(item),
      ]),
    )
    .flat();
  request.headersDistinct = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      Array.isArray(value) ? [...value] : value === undefined ? [] : [value],
    ]),
  );
}

function connectionTokens(value: string | string[] | undefined): Set<string> {
  const tokens = Array.isArray(value) ? value : value ? [value] : [];
  return new Set(
    tokens.flatMap((item) => item.split(",")).map((item) => item.trim().toLowerCase()),
  );
}

function headerString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function bodyPolicyAllows(path: string, headers: NodeHttp.IncomingHttpHeaders): boolean {
  const length = headers["content-length"];
  return (
    (length === undefined || Number(length) >= MIN_PACKED_BYTES) &&
    headers["content-encoding"] === undefined &&
    !hasCacheDirective(headers["cache-control"], "no-store") &&
    !hasCacheDirective(headers["cache-control"], "no-transform") &&
    !PACKED_TYPE.test(headerString(headers["content-type"]) ?? "") &&
    !isPrivatePath(path)
  );
}

function responsePolicyAllowsZstd(
  method: string,
  path: string,
  requestHeaders: NodeHttp.IncomingHttpHeaders,
): boolean {
  return (
    method !== "HEAD" &&
    requestHeaders.range === undefined &&
    !hasCacheDirective(requestHeaders["cache-control"], "no-store") &&
    !hasCacheDirective(requestHeaders["cache-control"], "no-transform") &&
    !isPrivatePath(path)
  );
}

function responseBodyPolicyAllowsZstd(
  status: number,
  requestHeaders: NodeHttp.IncomingHttpHeaders,
  responseHeaders: NodeHttp2.OutgoingHttpHeaders,
): boolean {
  const lengthValue = headerString(responseHeaders["content-length"]);
  const length = lengthValue === undefined ? undefined : Number(lengthValue);
  return (
    status >= 200 &&
    status !== 204 &&
    status !== 304 &&
    requestHeaders.range === undefined &&
    !hasCacheDirective(requestHeaders["cache-control"], "no-transform") &&
    !hasCacheDirective(responseHeaders["cache-control"], "no-store") &&
    !hasCacheDirective(responseHeaders["cache-control"], "no-transform") &&
    responseHeaders["content-encoding"] === undefined &&
    !PACKED_TYPE.test(headerString(responseHeaders["content-type"]) ?? "") &&
    (length === undefined || length >= MIN_PACKED_BYTES)
  );
}

function hasCacheDirective(
  value: string | readonly string[] | number | undefined,
  directive: string,
): boolean {
  const items: readonly string[] =
    value === undefined
      ? []
      : typeof value === "number" || typeof value === "string"
        ? [String(value)]
        : value;
  return items.some((item) =>
    item.split(",").some((part) => part.trim().split("=", 1)[0]?.toLowerCase() === directive),
  );
}

function isPrivatePath(url: string): boolean {
  const path = url
    .split("?", 1)[0]!
    .replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .toLowerCase();
  return PRIVATE_ANYWHERE.test(path) || PRIVATE_WORD.test(path);
}

function makePacker(): NodeZlib.ZstdCompress {
  return NodeZlib.createZstdCompress({
    flush: constants.ZSTD_e_flush,
    params: {
      [constants.ZSTD_c_compressionLevel]: 1,
      [constants.ZSTD_c_windowLog]: 18,
    },
  });
}

function makeUnpacker(): NodeZlib.ZstdDecompress {
  return NodeZlib.createZstdDecompress({
    params: { [constants.ZSTD_d_windowLogMax]: 20 },
  });
}

function exactLengthVerifier(expected: number | undefined): NodeStream.Transform {
  let length = 0;
  return new NodeStream.Transform({
    transform(chunk: Buffer, _encoding, callback) {
      length += chunk.length;
      if (expected !== undefined && length > expected) {
        callback(new Error("The unpacked body exceeds its declared length"));
        return;
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (expected !== undefined && length !== expected) {
        callback(new Error("The unpacked body does not match its declared length"));
        return;
      }
      callback();
    },
  });
}
