// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- TLS and carrier deadlines use Node runtime APIs.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import { readDirectAddresses } from "@t3tools/shared/remote";

const ALPN = "agentuplink-sealed-mtls/0";
const EXPORTER = "EXPORTER-agentuplink-sealed-app-0";
const PASS_LABEL = "agentuplink-sealed-pass-1\0";
const PASS_KEY_LABEL = "agentuplink-sealed-pass-key-1\0";
const MAX_FRAME_BYTES = 4_096;
const MAX_HERE_ADDRESSES = 32;
const PHASE_TIMEOUT_MS = 60_000;
const AUTHORIZATION_TIMEOUT_MS = 15_000;

export interface SealedHostAdmission {
  readonly socket: NodeTls.TLSSocket;
  /** Whether the app offered to unpack zstd-compressed request bodies. */
  readonly clientUnpacks: boolean;
  /** SHA-256 of the verified, uncompressed P-256 point as base64url. */
  readonly deviceId: string;
}

interface HostPem {
  readonly privateKey: string;
  readonly certificate: string;
}

export type SealedHostTlsOptions = (HostPem | { readonly secureContext: NodeTls.SecureContext }) & {
  readonly authorize: (input: {
    readonly publicPoint: Buffer;
    readonly invite: string | undefined;
    readonly name: string | undefined;
    readonly here: readonly string[];
  }) => Promise<
    | {
        readonly allowed: true;
        readonly direct: readonly string[];
        readonly passing?: boolean;
      }
    | {
        readonly allowed: false;
        readonly why: "not_approved" | "invite_invalid" | "unavailable";
      }
  >;
};

export function makeSealedHostContext(identity: HostPem): NodeTls.SecureContext {
  return NodeTls.createSecureContext({
    key: identity.privateKey,
    cert: identity.certificate,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    ecdhCurve: "X25519MLKEM768",
    secureOptions: NodeCrypto.constants.SSL_OP_NO_TICKET,
  });
}

/** Computes the desktop client's one-use preflight pass for a known app key or invite. */
export function sealedHostPreflightPass(
  first: Uint8Array,
  identity: { readonly publicPoint: Uint8Array } | { readonly invite: string },
): string {
  const known =
    "invite" in identity ? Buffer.from(identity.invite, "utf8") : Buffer.from(identity.publicPoint);
  const key = NodeCrypto.createHash("sha256").update(PASS_KEY_LABEL).update(known).digest();
  return NodeCrypto.createHmac("sha256", key).update(PASS_LABEL).update(first).digest("base64url");
}

interface ParsedHello {
  readonly publicPoint: Buffer;
  readonly signature: Buffer;
  readonly clientUnpacks: boolean;
  readonly invite: string | undefined;
  readonly name: string | undefined;
  readonly here: readonly string[];
}

function decodeBase64Url(value: unknown, length: number): Buffer | undefined {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === length && decoded.toString("base64url") === value ? decoded : undefined;
}

function parseHello(body: Buffer): ParsedHello | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return undefined;
  }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return undefined;
  const hello = decoded as Record<string, unknown>;
  const publicPoint = decodeBase64Url(hello.key, 65);
  const signature = decodeBase64Url(hello.signature, 64);
  if (publicPoint === undefined || publicPoint[0] !== 4 || signature === undefined)
    return undefined;
  if (hello.zstd !== undefined && typeof hello.zstd !== "boolean") return undefined;
  if (hello.invite !== undefined && typeof hello.invite !== "string") return undefined;
  if (hello.name !== undefined && typeof hello.name !== "string") return undefined;
  if (hello.here !== undefined && !Array.isArray(hello.here)) return undefined;
  const listedHere = (hello.here ?? []) as unknown[];
  if (listedHere.some((address) => typeof address !== "string")) return undefined;
  return {
    publicPoint,
    signature,
    clientUnpacks: hello.zstd === true,
    invite: hello.invite as string | undefined,
    name: hello.name as string | undefined,
    here: listedHere
      .filter(
        (address): address is string => typeof address === "string" && NodeNet.isIP(address) !== 0,
      )
      .slice(0, MAX_HERE_ADDRESSES),
  };
}

function frame(body: Buffer): Buffer | undefined {
  if (body.length === 0 || body.length > MAX_FRAME_BYTES) return undefined;
  const framed = Buffer.allocUnsafe(body.length + 2);
  framed.writeUInt16BE(body.length, 0);
  body.copy(framed, 2);
  return framed;
}

function framedJson(value: unknown): Buffer | undefined {
  try {
    return frame(Buffer.from(JSON.stringify(value)));
  } catch {
    return undefined;
  }
}

function readExactly(socket: NodeTls.TLSSocket, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let received = 0;
    const clean = () => {
      socket.off("readable", read);
      socket.off("end", ended);
      socket.off("close", closed);
      socket.off("error", failed);
    };
    const fail = (cause: Error) => {
      clean();
      reject(cause);
    };
    const ended = () => fail(new Error("sealed TLS peer ended before its Hello was complete"));
    const closed = () => fail(new Error("sealed TLS carrier closed before its Hello was complete"));
    const failed = (error: Error) => fail(error);
    const read = () => {
      while (received < length) {
        const part = socket.read(length - received) as Buffer | null;
        if (part === null) break;
        parts.push(part);
        received += part.length;
      }
      if (received === length) {
        clean();
        resolve(Buffer.concat(parts, length));
      }
    };

    socket.on("readable", read);
    socket.once("end", ended);
    socket.once("close", closed);
    socket.once("error", failed);
    if (socket.destroyed || socket.readableEnded) closed();
    else read();
  });
}

function waitForSecure(socket: NodeTls.TLSSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const clean = () => {
      socket.off("secure", secured);
      socket.off("error", failed);
      socket.off("close", closed);
    };
    const secured = () => {
      clean();
      resolve();
    };
    const failed = (error: Error) => {
      clean();
      reject(error);
    };
    const closed = () => {
      clean();
      reject(new Error("sealed TLS carrier closed during the handshake"));
    };
    socket.once("secure", secured);
    socket.once("error", failed);
    socket.once("close", closed);
    if (socket.destroyed) closed();
  });
}

function peerPoint(
  socket: NodeTls.TLSSocket,
): { point: Buffer; key: NodeCrypto.KeyObject } | undefined {
  try {
    const certificate = socket.getPeerX509Certificate();
    if (certificate === undefined) return undefined;
    const key = certificate.publicKey;
    const jwk = key.export({ format: "jwk" });
    if (jwk.kty !== "EC" || jwk.crv !== "P-256" || jwk.x === undefined || jwk.y === undefined)
      return undefined;
    const x = Buffer.from(jwk.x, "base64url");
    const y = Buffer.from(jwk.y, "base64url");
    if (
      x.length !== 32 ||
      y.length !== 32 ||
      x.toString("base64url") !== jwk.x ||
      y.toString("base64url") !== jwk.y
    )
      return undefined;
    return { point: Buffer.concat([Buffer.of(4), x, y]), key };
  } catch {
    return undefined;
  }
}

function write(socket: NodeTls.TLSSocket, bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      socket.write(bytes, (error?: Error | null) => (error ? reject(error) : resolve()));
    } catch (error) {
      reject(error);
    }
  });
}

function end(socket: NodeTls.TLSSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      socket.end(resolve);
    } catch (error) {
      reject(error);
    }
  });
}

function withTimeout<T>(
  socket: NodeTls.TLSSocket,
  work: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const clean = () => {
      clearTimeout(timer);
      socket.off("close", closed);
      socket.off("end", ended);
    };
    const finish = (effect: () => void) => {
      if (settled) return;
      settled = true;
      clean();
      effect();
    };
    const closed = () =>
      finish(() => reject(new Error("sealed TLS carrier closed during authorization")));
    const ended = () =>
      finish(() => reject(new Error("sealed TLS peer ended during authorization")));
    const timer = setTimeout(
      () => finish(() => reject(new Error("sealed host authorization timed out"))),
      timeoutMs,
    );
    socket.once("close", closed);
    socket.once("end", ended);
    if (socket.destroyed || socket.readableEnded) {
      closed();
      return;
    }
    Promise.resolve(work).then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

/** Accepts the desktop's sealed mutual-TLS protocol and leaves post-Hello bytes for HTTP/2. */
export async function acceptSealedHostTls(
  carrier: NodeStream.Duplex,
  options: SealedHostTlsOptions,
): Promise<SealedHostAdmission | undefined> {
  if (carrier.destroyed) return undefined;

  let socket: NodeTls.TLSSocket;
  try {
    const secureContext =
      "secureContext" in options ? options.secureContext : makeSealedHostContext(options);
    socket = new NodeTls.TLSSocket(carrier, {
      isServer: true,
      secureContext,
      requestCert: true,
      // Self-signed app certificates are expected. OpenSSL still requires CertificateVerify;
      // this endpoint separately requires a certificate and binds it to the signed Hello below.
      rejectUnauthorized: false,
      ALPNProtocols: [ALPN],
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ecdhCurve: "X25519MLKEM768",
      secureOptions: NodeCrypto.constants.SSL_OP_NO_TICKET,
    });
  } catch {
    carrier.destroy();
    return undefined;
  }
  // Keep a listener after admission so an early carrier failure cannot become an unhandled error.
  socket.on("error", () => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let admitted = false;
  let ended = false;
  const armDeadline = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(
      () => socket.destroy(new Error("sealed host phase timed out")),
      PHASE_TIMEOUT_MS,
    );
  };
  const clearDeadline = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  try {
    armDeadline();
    await waitForSecure(socket);
    clearDeadline();
    if (
      socket.getProtocol() !== "TLSv1.3" ||
      socket.alpnProtocol !== ALPN ||
      socket.isSessionReused()
    )
      return undefined;
    const peer = peerPoint(socket);
    if (peer === undefined) return undefined;

    armDeadline();
    const header = await readExactly(socket, 2);
    const length = header.readUInt16BE(0);
    if (length === 0 || length > MAX_FRAME_BYTES) return undefined;
    const body = await readExactly(socket, length);
    clearDeadline();
    socket.pause();

    const hello = parseHello(body);
    if (hello === undefined || !hello.publicPoint.equals(peer.point)) return undefined;

    const exported = socket.exportKeyingMaterial(32, EXPORTER, Buffer.alloc(0));
    const signed = Buffer.concat([Buffer.from(`${EXPORTER}\0`), exported]);
    if (
      !NodeCrypto.verify(
        "sha256",
        signed,
        { key: peer.key, dsaEncoding: "ieee-p1363" },
        hello.signature,
      )
    )
      return undefined;

    let decision: Awaited<ReturnType<SealedHostTlsOptions["authorize"]>>;
    try {
      decision = await withTimeout(
        socket,
        Promise.resolve().then(() =>
          options.authorize({
            publicPoint: Buffer.from(hello.publicPoint),
            invite: hello.invite,
            name: hello.name,
            here: hello.here,
          }),
        ),
        AUTHORIZATION_TIMEOUT_MS,
      );
    } catch {
      decision = { allowed: false, why: "unavailable" };
    }

    armDeadline();
    if (decision.allowed === false) {
      const refusal = framedJson({ answer: "refused", why: decision.why });
      if (refusal === undefined) return undefined;
      await write(socket, refusal);
      await end(socket);
      ended = true;
      return undefined;
    }

    const direct = readDirectAddresses(decision.direct);
    const welcome = framedJson({
      answer: "welcome",
      zstd: true,
      tickets: [],
      direct: direct ?? [],
      passing: decision.passing === true,
    });
    if (direct === null || welcome === undefined) {
      const refusal = framedJson({ answer: "refused", why: "unavailable" });
      if (refusal === undefined) return undefined;
      await write(socket, refusal);
      await end(socket);
      ended = true;
      return undefined;
    }

    await write(socket, welcome);
    clearDeadline();
    admitted = true;
    return {
      socket,
      clientUnpacks: hello.clientUnpacks,
      deviceId: NodeCrypto.createHash("sha256").update(hello.publicPoint).digest("base64url"),
    };
  } catch {
    return undefined;
  } finally {
    clearDeadline();
    if (!admitted && !ended && !socket.destroyed) socket.destroy();
  }
}
