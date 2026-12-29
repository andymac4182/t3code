// oxlint-disable effecttsgo/node-builtin-import -- exercise real TLS and HTTP/2 streams in-process.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";
import * as NodeZlib from "node:zlib";

import { expect, it } from "@effect/vitest";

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
  options: { readonly clientUnpacks?: boolean; readonly direct?: boolean } = {},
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
    serveSealedHostHttp(socket, server, options.clientUnpacks ?? false, options.direct ?? false);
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

it("unpacks streamed request bodies and packs eligible responses with the same zstd wire", async () => {
  const expectedUpload = Buffer.alloc(8192, 0x61);
  const expectedDownload = Buffer.alloc(8192, 0x62);
  const incompressible = NodeCrypto.randomBytes(32 * 1024);
  const uploadSeen = Promise.withResolvers<{
    readonly body: Buffer;
    readonly length: string | undefined;
    readonly marker: string | undefined;
  }>();
  const roundtripSeen = Promise.withResolvers<Buffer>();
  const acceptEncoding = new Map<string, string | undefined>();
  const server = NodeHttp.createServer((request, response) => {
    if (request.url === "/upload" || request.url === "/roundtrip") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.once("end", () => {
        const body = Buffer.concat(chunks);
        if (request.url === "/upload") {
          uploadSeen.resolve({
            body,
            length: request.headers["content-length"],
            marker:
              typeof request.headers["x-agent-uplink-packed"] === "string"
                ? request.headers["x-agent-uplink-packed"]
                : undefined,
          });
          response.writeHead(200, { "content-type": "text/plain", "content-length": "2" });
          response.end("ok");
        } else {
          roundtripSeen.resolve(body);
          response.writeHead(200, {
            "content-type": "text/plain",
            "content-length": String(expectedDownload.length),
            connection: "close",
          });
          response.end(expectedDownload);
        }
      });
      return;
    }

    const path = request.url ?? "/";
    acceptEncoding.set(path, request.headers["accept-encoding"]);
    if (path === "/download") {
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-length": String(expectedDownload.length),
      });
      response.end(expectedDownload);
      return;
    }
    if (path === "/random") {
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(incompressible.length),
      });
      response.end(incompressible);
      return;
    }

    const body = Buffer.alloc(4096, 0x63);
    if (path === "/range") {
      response.writeHead(206, {
        "content-type": "text/plain",
        "content-length": String(body.length),
        "content-range": "bytes 0-4095/8192",
      });
    } else if (path === "/no-transform") {
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-length": String(body.length),
        "cache-control": "private, no-transform",
      });
    } else if (path === "/encoded") {
      const encoded = NodeZlib.gzipSync(body);
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-encoding": "gzip",
        "content-length": String(encoded.length),
      });
      response.end(encoded);
      return;
    } else {
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-length": String(body.length),
      });
    }
    response.end(body);
  });
  const fixture = await openFixture(server, { clientUnpacks: true });
  try {
    const upload = fixture.client.request(
      {
        ":method": "POST",
        ":scheme": "https",
        ":authority": "sealed.example.test",
        ":path": "/upload",
        "content-type": "application/octet-stream",
        "x-agent-uplink-packed": "zstd",
        "x-agent-uplink-length": String(expectedUpload.length),
      },
      { endStream: false },
    );
    const uploadResponse = responseHeaders(upload);
    const uploadBody = readBody(upload);
    const packer = makeTestPacker();
    packer.pipe(upload);
    packer.end(expectedUpload);
    expect((await uploadResponse)[":status"]).toBe(200);
    expect((await uploadBody).toString()).toBe("ok");
    expect(await uploadSeen.promise).toEqual({
      body: expectedUpload,
      length: String(expectedUpload.length),
      marker: undefined,
    });

    const roundtrip = fixture.client.request(
      {
        ":method": "POST",
        ":scheme": "https",
        ":authority": "sealed.example.test",
        ":path": "/roundtrip",
        "content-type": "application/octet-stream",
        "x-agent-uplink-packed": "zstd",
        "x-agent-uplink-length": String(expectedUpload.length),
      },
      { endStream: false },
    );
    const roundtripResponse = responseHeaders(roundtrip);
    const roundtripBody = readBody(roundtrip.pipe(makeTestUnpacker()));
    const roundtripPacker = makeTestPacker();
    roundtripPacker.pipe(roundtrip);
    roundtripPacker.end(expectedUpload);
    const roundtripHeaders = await roundtripResponse;
    expect(roundtripHeaders[":status"]).toBe(200);
    expect(roundtripHeaders["x-agent-uplink-packed"]).toBe("zstd");
    expect(await roundtripSeen.promise).toEqual(expectedUpload);
    expect(await roundtripBody).toEqual(expectedDownload);

    const download = fixture.client.request({
      ":method": "GET",
      ":scheme": "https",
      ":authority": "sealed.example.test",
      ":path": "/download",
      "accept-encoding": "gzip, br",
    });
    const downloadHeaders = await responseHeaders(download);
    expect(downloadHeaders[":status"]).toBe(200);
    expect(downloadHeaders["x-agent-uplink-packed"]).toBe("zstd");
    expect(downloadHeaders["x-agent-uplink-length"]).toBe(String(expectedDownload.length));
    expect(downloadHeaders["content-length"]).toBeUndefined();
    const decoded = await readBody(download.pipe(makeTestUnpacker()));
    expect(decoded).toEqual(expectedDownload);
    expect(acceptEncoding.get("/download")).toBe("identity");

    const random = await requestBody(fixture.client, {
      ":method": "GET",
      ":scheme": "https",
      ":authority": "sealed.example.test",
      ":path": "/random",
    });
    expect(random.headers["x-agent-uplink-packed"]).toBeUndefined();
    expect(random.headers["content-length"]).toBe(String(incompressible.length));
    expect(random.body).toEqual(incompressible);

    for (const [path, extraHeaders] of [
      ["/api/auth/session", {}],
      ["/range", { range: "bytes=0-4095" }],
      ["/no-transform", { "cache-control": "no-transform", "accept-encoding": "gzip, br" }],
      ["/encoded", {}],
    ] as const) {
      const response = await requestBody(fixture.client, {
        ":method": "GET",
        ":scheme": "https",
        ":authority": "sealed.example.test",
        ":path": path,
        "accept-encoding": "gzip, br",
        ...extraHeaders,
      });
      expect(response.headers["x-agent-uplink-packed"]).toBeUndefined();
      if (path === "/encoded") expect(response.headers["content-encoding"]).toBe("gzip");
      expect(acceptEncoding.get(path)).toBe(path === "/encoded" ? "identity" : "gzip, br");
    }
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

function makeTestPacker(): NodeZlib.ZstdCompress {
  return NodeZlib.createZstdCompress({
    flush: NodeZlib.constants.ZSTD_e_flush,
    params: {
      [NodeZlib.constants.ZSTD_c_compressionLevel]: 1,
      [NodeZlib.constants.ZSTD_c_windowLog]: 18,
    },
  });
}

function makeTestUnpacker(): NodeZlib.ZstdDecompress {
  return NodeZlib.createZstdDecompress({
    params: { [NodeZlib.constants.ZSTD_d_windowLogMax]: 20 },
  });
}
