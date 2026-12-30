// oxlint-disable effecttsgo/node-builtin-import -- exercise real TLS and HTTP/2 streams in-process.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import { expect, it, vi } from "@effect/vitest";
import { rejectRequestsUntilServing } from "../httpResponseErrorGuard.ts";
import { installSealedHostIngress } from "./SealedHostIngress.ts";
import { SealedHostStore } from "./SealedHostStore.ts";

import {
  isSealedHostRequest,
  isSealedHostSocket,
  sealedHostRequestRoute,
  serveSealedHostHttp,
} from "./SealedHostHttp.ts";

const testKey = NodeFS.readFileSync(
  new URL("../peer/fixtures/localhost-key.pem", import.meta.url),
  "utf8",
);
const testCertificate = NodeFS.readFileSync(
  new URL("../peer/fixtures/localhost-cert.pem", import.meta.url),
  "utf8",
);

interface Fixture {
  readonly client: NodeHttp2.ClientHttp2Session;
  readonly carrierClosed: Promise<void>;
  readonly close: () => Promise<void>;
}

async function openFixture(
  server: NodeHttp.Server,
  options: { readonly direct?: boolean } = {},
): Promise<Fixture> {
  const carriers = new Set<NodeTls.TLSSocket>();
  const carrierClosed = Promise.withResolvers<void>();
  const tlsServer = NodeTls.createServer({
    key: testKey,
    cert: testCertificate,
    ALPNProtocols: ["h2"],
  });
  tlsServer.on("secureConnection", (socket) => {
    carriers.add(socket);
    socket.once("close", () => {
      carriers.delete(socket);
      carrierClosed.resolve();
    });
    serveSealedHostHttp(socket, server, options.direct ?? false);
  });
  tlsServer.on("tlsClientError", () => undefined);
  await new Promise<void>((resolve, reject) => {
    tlsServer.once("error", reject);
    tlsServer.listen(0, "127.0.0.1", resolve);
  });
  const address = tlsServer.address();
  if (!address || typeof address === "string") throw new Error("TLS test server did not listen");

  const client = NodeHttp2.connect(`https://127.0.0.1:${address.port}`, {
    rejectUnauthorized: false,
    ALPNProtocols: ["h2"],
  });
  client.on("error", () => undefined);
  await new Promise<void>((resolve, reject) => {
    client.once("remoteSettings", resolve);
    client.once("error", reject);
  });

  return {
    client,
    carrierClosed: carrierClosed.promise,
    close: async () => {
      if (!client.destroyed) client.destroy();
      for (const socket of carriers) socket.destroy();
      await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
    },
  };
}

type ResponseHeaders = NodeHttp2.IncomingHttpHeaders & NodeHttp2.IncomingHttpStatusHeader;

function responseHeaders(stream: NodeHttp2.ClientHttp2Stream): Promise<ResponseHeaders> {
  return new Promise((resolve, reject) => {
    stream.once("response", resolve);
    stream.once("error", reject);
  });
}

async function readBody(stream: NodeStream.Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function requestBody(
  client: NodeHttp2.ClientHttp2Session,
  headers: NodeHttp2.OutgoingHttpHeaders,
): Promise<{ readonly headers: ResponseHeaders; readonly body: Buffer }> {
  const stream = client.request(headers);
  const response = responseHeaders(stream);
  const body = readBody(stream);
  return { headers: await response, body: await body };
}

it.each(["ready", "client leaves", "host disables encryption"])(
  "holds the sealed upgrade until both serving handlers are installed (%s)",
  async (state) => {
    const server = NodeHttp.createServer();
    const store = new SealedHostStore("unused");
    const identity = vi.spyOn(store, "identity").mockResolvedValue({
      privateKey: testKey,
      certificate: testCertificate,
      fingerprint: "test",
    });
    rejectRequestsUntilServing(server, undefined, () => ingress.routesReady());
    const ingress = installSealedHostIngress(server, store, {
      mode: "only",
      hosted: true,
      listen: null,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const [inside, outside] = NodeStream.duplexPair();
    try {
      server.emit("connection", inside as unknown as NodeNet.Socket);
      const upgrade = [
        "GET /agentuplink/sealed/0 HTTP/1.1",
        "Host: sealed.example.test",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        "x-sealed-hello: Fg",
        "",
        "",
      ].join("\r\n");
      await new Promise<void>((resolve, reject) =>
        outside.write(upgrade, (error) => (error ? reject(error) : resolve())),
      );
      expect(outside.readableLength).toBe(0);
      server.on("request", (_request, response) => response.writeHead(204).end());
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      expect(outside.readableLength).toBe(0);
      if (state !== "ready") {
        const closed = new Promise<void>((resolve) => inside.once("close", resolve));
        if (state === "client leaves") inside.destroy();
        else await ingress.refresh({ mode: "off", listen: null, hosted: false });
        await closed;
      }
      server.on("upgrade", (_request, socket) => socket.destroy());
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      if (state === "ready") {
        expect(outside.read()?.toString()).toContain("101 Switching Protocols");
      } else {
        expect(outside.readableLength).toBe(0);
        expect(identity).not.toHaveBeenCalled();
      }
    } finally {
      ingress.close();
      outside.destroy();
      inside.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

it("forwards streamed HTTP/2 requests through the real HTTP server and marks their route", async () => {
  const firstRequestChunk = Promise.withResolvers<void>();
  let observed:
    | {
        readonly host: string | undefined;
        readonly origin: string | undefined;
        readonly connection: string | undefined;
        readonly transferEncoding: string | undefined;
        readonly version: string;
        readonly trusted: boolean;
        readonly route: "direct" | "hosted" | undefined;
        readonly remoteAddress: string | undefined;
      }
    | undefined;
  const server = NodeHttp.createServer((request, response) => {
    observed = {
      host: request.headers.host,
      origin: request.headers.origin,
      connection: request.headers.connection,
      transferEncoding: request.headers["transfer-encoding"],
      version: request.httpVersion,
      trusted: isSealedHostRequest(request),
      route: sealedHostRequestRoute(request),
      remoteAddress: request.socket.remoteAddress,
    };
    request.on("data", (chunk: Buffer) => {
      firstRequestChunk.resolve();
      response.write(Buffer.concat([Buffer.from("echo:"), chunk]));
    });
    request.once("end", () => response.end("|done"));
  });
  const fixture = await openFixture(server, { direct: true });
  try {
    expect(fixture.client.remoteSettings.initialWindowSize).toBe(512 * 1024);
    const stream = fixture.client.request(
      {
        ":method": "POST",
        ":scheme": "https",
        ":authority": "sealed.example.test:7443",
        ":path": "/stream",
        origin: "https://client.example.test",
      },
      { endStream: false },
    );
    const chunks: Buffer[] = [];
    const firstReply = Promise.withResolvers<Buffer>();
    stream.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      firstReply.resolve(chunk);
    });
    const headers = responseHeaders(stream);
    stream.write("alpha");
    await firstRequestChunk.promise;
    expect((await firstReply.promise).toString()).toBe("echo:alpha");
    stream.end("beta");
    expect((await headers)[":status"]).toBe(200);
    await new Promise<void>((resolve) => stream.once("end", resolve));

    expect(Buffer.concat(chunks).toString()).toBe("echo:alphaecho:beta|done");
    expect(observed).toEqual({
      host: "sealed.example.test:7443",
      origin: "https://client.example.test",
      connection: undefined,
      transferEncoding: undefined,
      version: "2.0",
      trusted: true,
      route: "direct",
      remoteAddress: undefined,
    });
    expect(isSealedHostSocket({ remoteAddress: "127.0.0.1" })).toBe(false);
    expect(sealedHostRequestRoute({ socket: {} })).toBeUndefined();
  } finally {
    await fixture.close();
  }
});

it("rejects a Host value that disagrees with :authority before dispatch", async () => {
  let dispatched = false;
  const server = NodeHttp.createServer((_request, response) => {
    dispatched = true;
    response.end("unexpected");
  });
  const fixture = await openFixture(server);
  try {
    const result = await requestBody(fixture.client, {
      ":method": "GET",
      ":scheme": "https",
      ":authority": "sealed.example.test",
      ":path": "/authority",
      host: "attacker.example.test",
    });
    expect(result.headers[":status"]).toBe(421);
    expect(result.body).toHaveLength(0);
    expect(dispatched).toBe(false);
  } finally {
    await fixture.close();
  }
});

it("passes through an HTTP body and its ordinary content negotiation", async () => {
  const upload = Buffer.alloc(8192, 0x61);
  const download = Buffer.alloc(8192, 0x62);
  const observed = Promise.withResolvers<{ body: Buffer; acceptEncoding: string | undefined }>();
  const server = NodeHttp.createServer(async (request, response) => {
    observed.resolve({
      body: await readBody(request),
      acceptEncoding: request.headers["accept-encoding"],
    });
    response.writeHead(200, { "content-length": download.length, connection: "close" });
    response.end(download);
  });
  const fixture = await openFixture(server);
  try {
    const stream = fixture.client.request({
      ":method": "POST",
      ":scheme": "https",
      ":authority": "sealed.example.test",
      ":path": "/upload",
      "content-length": upload.length,
      "accept-encoding": "gzip, br",
    });
    const headers = responseHeaders(stream);
    const body = readBody(stream);
    stream.end(upload);
    expect(await observed.promise).toEqual({ body: upload, acceptEncoding: "gzip, br" });
    expect(await headers).toMatchObject({
      ":status": 200,
      "content-length": String(download.length),
    });
    expect((await headers)["x-agent-uplink-packed"]).toBeUndefined();
    expect(await body).toEqual(download);
  } finally {
    await fixture.close();
  }
});

it("rejects an old packed request before dispatching its encoded bytes", async () => {
  let dispatched = false;
  const server = NodeHttp.createServer((_request, response) => {
    dispatched = true;
    response.end();
  });
  const fixture = await openFixture(server);
  try {
    const result = await requestBody(fixture.client, {
      ":method": "POST",
      ":scheme": "https",
      ":authority": "sealed.example.test",
      ":path": "/upload",
      "x-agent-uplink-packed": "zstd",
      "x-agent-uplink-length": "8192",
    });
    expect(result.headers[":status"]).toBe(400);
    expect(dispatched).toBe(false);
  } finally {
    await fixture.close();
  }
});

it("forwards RFC 8441 WebSocket bytes through the existing HTTP upgrade handler", async () => {
  const upgraded = Promise.withResolvers<{
    readonly host: string | undefined;
    readonly origin: string | undefined;
    readonly trusted: boolean;
    readonly route: "direct" | "hosted" | undefined;
  }>();
  const server = NodeHttp.createServer();
  server.on("upgrade", (request, socket) => {
    upgraded.resolve({
      host: request.headers.host,
      origin: request.headers.origin,
      trusted: isSealedHostRequest(request),
      route: sealedHostRequestRoute(request),
    });
    socket.on("data", (chunk: Buffer) => socket.write(chunk));
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Accept: synthetic-inner-key",
        "Sec-WebSocket-Protocol: t3-rpc",
        "",
        "",
      ].join("\r\n"),
    );
  });
  const fixture = await openFixture(server);
  try {
    expect(fixture.client.remoteSettings.enableConnectProtocol).toBe(true);
    const stream = fixture.client.request(
      {
        ":method": "CONNECT",
        ":protocol": "websocket",
        ":scheme": "https",
        ":authority": "sealed.example.test:7443",
        ":path": "/ws",
        origin: "https://client.example.test",
      },
      { endStream: false },
    );
    const headers = await responseHeaders(stream);
    expect(headers[":status"]).toBe(200);
    expect(headers["sec-websocket-accept"]).toBeUndefined();
    expect(headers["sec-websocket-protocol"]).toBe("t3-rpc");
    expect(await upgraded.promise).toEqual({
      host: "sealed.example.test:7443",
      origin: "https://client.example.test",
      trusted: true,
      route: "hosted",
    });

    const frame = Buffer.from([0x81, 0x82, 0x12, 0x34, 0x56, 0x78, 0x7d, 0x07]);
    const echoed = Promise.withResolvers<Buffer>();
    stream.once("data", (chunk: Buffer) => echoed.resolve(chunk));
    stream.write(frame);
    expect(await echoed.promise).toEqual(frame);
  } finally {
    await fixture.close();
  }
});

it("forwards request idle timeouts to the matching HTTP/2 stream", async () => {
  const timedOut = Promise.withResolvers<void>();
  const server = NodeHttp.createServer((request) => {
    request.setTimeout(30, timedOut.resolve);
  });
  const fixture = await openFixture(server);
  try {
    const stream = fixture.client.request(
      {
        ":method": "POST",
        ":scheme": "https",
        ":authority": "sealed.example.test",
        ":path": "/stalled-upload",
      },
      { endStream: false },
    );
    stream.on("error", () => undefined);
    await timedOut.promise;
    stream.close(NodeHttp2.constants.NGHTTP2_CANCEL);
  } finally {
    await fixture.close();
  }
});

it("cleans up safely when the admitted TLS peer disappears without GOAWAY", async () => {
  const fixture = await openFixture(NodeHttp.createServer());
  try {
    fixture.client.destroy();
    await fixture.carrierClosed;
  } finally {
    await fixture.close();
  }
});

it("cancels a backpressured response when its carrier ends during a write", async () => {
  const [carrier, peer] = NodeStream.duplexPair();
  const started = Promise.withResolvers<NodeHttp.ServerResponse>();
  const closed = Promise.withResolvers<boolean>();
  const server = NodeHttp.createServer((_request, response) => {
    response.on("error", () => undefined);
    response.once("close", () => closed.resolve(response.writableFinished));
    response.write("opening");
    started.resolve(response);
  });
  const socket = new NodeTls.TLSSocket(carrier, {
    isServer: true,
    key: testKey,
    cert: testCertificate,
    ALPNProtocols: ["h2"],
  });
  socket.on("error", () => undefined);
  socket.once("secure", () => serveSealedHostHttp(socket, server));
  const released = new Promise<void>((resolve) => socket.once("close", resolve));
  const tls = NodeTls.connect({ socket: peer, rejectUnauthorized: false, ALPNProtocols: ["h2"] });
  const client = NodeHttp2.connect("https://localhost", { createConnection: () => tls });
  client.on("error", () => undefined);
  try {
    const stream = client.request({ ":path": "/download" });
    const first = new Promise<Buffer>((resolve, reject) => {
      stream.once("data", resolve);
      stream.on("error", reject);
    });
    expect((await first).toString()).toBe("opening");
    const response = await started.promise;
    // The receiver vanishes while another HTTP/2 frame is waiting to be written.
    peer.pause();
    response.write(Buffer.alloc(128 * 1024));
    peer.end();
    expect(await closed.promise).toBe(false);
    await released;
  } finally {
    client.destroy();
    tls.destroy();
    socket.destroy();
    carrier.destroy();
    peer.destroy();
  }
});
