// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/extends-native-error -- the encryption is Node's own TLS and HTTP/2 over a socket of our own, and `SealedMachines` is where Effect begins.
// One connection to a machine that the T3 Connect server between them carries and cannot read:
// a WebSocket, TLS 1.3 to the machine's own key inside it, and HTTP/2 inside that. The protocol is
// agentuplink's, version 0 (docs/end-to-end-encryption.md there), and was not reviewed by anyone
// outside yet.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import * as NodeWS from "@effect/platform-node/NodeWS";
import type { SealedMachine } from "@t3tools/contracts/ipc";

const PATH = "/agentuplink/sealed/0";
const ALPN = "agentuplink-sealed/0";
const EXPORTER = "EXPORTER-agentuplink-sealed-app-0";
const OPEN_TIMEOUT_MS = 15_000;
const PING_INTERVAL_MS = 15_000;
const PING_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 4_096;
/** A machine puts a TLS record in a message, or a few. */
const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_WAITING_FOR_PONG_BYTES = 1024 * 1024;
const STREAM_WINDOW = 8 * 1024 * 1024;
const CONNECTION_WINDOW = 16 * 1024 * 1024;

export type SealedFailure =
  /** Whoever answered does not hold the machine's key. Nothing was sent to it. */
  | "wrong-key"
  /** The machine does not know this app, or removed it. */
  | "not-approved"
  /** The link was used or ran out. */
  | "link-invalid"
  /** No encrypted connection came about. The reason can be the network, or whoever carries it. */
  | "unreachable";

export class SealedConnectionError extends Error {
  readonly failure: SealedFailure;
  constructor(failure: SealedFailure, cause?: unknown) {
    super(`Sealed connection failed: ${failure}`, cause === undefined ? undefined : { cause });
    this.failure = failure;
  }
}

export interface SealedInvite {
  readonly secret: string;
  /** What the machine calls this device in its list. */
  readonly name: string;
}

export interface SealedConnectionOptions {
  readonly machine: SealedMachine;
  /** This app's own key at the machine: P-256, PKCS #8 DER as base64url. */
  readonly appKey: string;
  readonly invite?: SealedInvite;
}

export const generateAppKey = (): string =>
  NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
    .privateKey.export({ type: "pkcs8", format: "der" })
    .toString("base64url");

function hello(options: SealedConnectionOptions, exported: Buffer): Buffer {
  const privateKey = NodeCrypto.createPrivateKey({
    key: Buffer.from(options.appKey, "base64url"),
    type: "pkcs8",
    format: "der",
  });
  const jwk = NodeCrypto.createPublicKey(privateKey).export({ format: "jwk" });
  const point = Buffer.concat([
    Buffer.of(4),
    Buffer.from(jwk.x!, "base64url"),
    Buffer.from(jwk.y!, "base64url"),
  ]);
  const signature = NodeCrypto.sign(
    "sha256",
    Buffer.concat([Buffer.from(`${EXPORTER}\0`), exported]),
    { key: privateKey, dsaEncoding: "ieee-p1363" },
  );
  const body = Buffer.from(
    JSON.stringify({
      key: point.toString("base64url"),
      signature: signature.toString("base64url"),
      ...(options.invite === undefined
        ? {}
        : { invite: options.invite.secret, name: options.invite.name }),
    }),
  );
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length);
  return Buffer.concat([length, body]);
}

/** `null` when the machine lets the app in. */
function refusal(answer: Buffer): SealedFailure | null {
  let said: unknown;
  try {
    said = JSON.parse(answer.toString());
  } catch {
    return "unreachable";
  }
  if (typeof said !== "object" || said === null) return "unreachable";
  if ("answer" in said && said.answer === "welcome") return null;
  const why = "why" in said ? said.why : undefined;
  if (why === "not_approved") return "not-approved";
  if (why === "invite_invalid") return "link-invalid";
  return "unreachable";
}

/**
 * What follows the machine's answer, as HTTP/2 wants it. The answer is taken off here, and the first
 * requests go out before it is in, because waiting would cost every connection a round trip. A
 * machine that refuses reads none of them.
 */
class AfterWelcome extends NodeStream.Duplex {
  readonly #socket: NodeTls.TLSSocket;
  readonly #welcomed: (error?: SealedConnectionError) => void;
  #answer: Buffer | null = Buffer.alloc(0);

  constructor(socket: NodeTls.TLSSocket, welcomed: (error?: SealedConnectionError) => void) {
    super();
    this.#socket = socket;
    this.#welcomed = welcomed;
    socket.on("data", (chunk: Buffer) => this.#take(chunk));
    socket.on("end", () => this.push(null));
    socket.on("error", (error) => this.destroy(error));
    socket.on("close", () => this.destroy());
    // Broken before anyone listened here.
    if (socket.destroyed) this.destroy();
  }

  #take(chunk: Buffer) {
    let rest = chunk;
    if (this.#answer !== null) {
      const read = Buffer.concat([this.#answer, chunk]);
      const end = read.length < 2 ? Infinity : 2 + read.readUInt16BE(0);
      if (end !== Infinity && end > 2 + MAX_ANSWER_BYTES) return this.#refuse("unreachable");
      if (read.length < end) {
        this.#answer = read;
        return;
      }
      this.#answer = null;
      const failure = refusal(read.subarray(2, end));
      if (failure !== null) return this.#refuse(failure);
      this.#welcomed();
      rest = read.subarray(end);
      if (rest.length === 0) return;
    }
    if (!this.push(rest)) this.#socket.pause();
  }

  #refuse(failure: SealedFailure) {
    const error = new SealedConnectionError(failure);
    this.#welcomed(error);
    this.destroy(error);
  }

  override _read() {
    this.#socket.resume();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.#socket.write(chunk, done);
  }

  override _final(done: () => void) {
    this.#socket.end(done);
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void) {
    this.#welcomed(new SealedConnectionError("unreachable", error ?? undefined));
    this.#socket.destroy();
    done(error);
  }
}

function machineKeyDigest(socket: NodeTls.TLSSocket): string | null {
  const key = socket.getPeerX509Certificate()?.publicKey.export({ type: "spki", format: "der" });
  return key === undefined ? null : NodeCrypto.createHash("sha256").update(key).digest("base64url");
}

/** Resolves once the far end of `carrier` has proved that it holds the machine's key. */
export function openTls(
  carrier: NodeStream.Duplex,
  machine: SealedMachine,
): Promise<NodeTls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = NodeTls.connect({
      socket: carrier,
      ALPNProtocols: [ALPN],
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ecdhCurve: "X25519MLKEM768",
      // The machine signs for itself. Its key is compared below, before anything is written, and
      // TLS has already made it prove that it holds that key.
      rejectUnauthorized: false,
      checkServerIdentity: () => undefined,
    });
    const fail = (cause?: unknown) => reject(new SealedConnectionError("unreachable", cause));
    // It stays: whoever carries the connection can break it at any moment, also between two
    // readers, and an error that nobody listens for ends the app.
    socket.on("error", fail);
    socket.once("close", fail);
    socket.once("secureConnect", () => {
      socket.off("close", fail);
      if (machineKeyDigest(socket) !== machine.key) {
        socket.destroy();
        reject(new SealedConnectionError("wrong-key"));
      } else if (socket.alpnProtocol !== ALPN || socket.getProtocol() !== "TLSv1.3") {
        socket.destroy();
        fail();
      } else {
        resolve(socket);
      }
    });
  });
}

export interface SealedConnection {
  readonly http: NodeHttp2.ClientHttp2Session;
  /** Settles with the machine's answer. Requests may be sent before. */
  readonly welcomed: Promise<void>;
}

/** Resolves once the far end has proved that it holds the machine's key. */
export async function openSealedConnection(
  options: SealedConnectionOptions,
): Promise<SealedConnection> {
  const webSocket = new NodeWS.WebSocket(`wss://${options.machine.hostname}${PATH}`, {
    perMessageDeflate: false,
    handshakeTimeout: OPEN_TIMEOUT_MS,
    followRedirects: false,
    maxPayload: MAX_MESSAGE_BYTES,
    autoPong: false,
  });
  // Whoever carries the connection can ask without end and read no answer. They would pile up here.
  webSocket.on("ping", (data) => {
    if (webSocket.bufferedAmount < MAX_WAITING_FOR_PONG_BYTES) webSocket.pong(data);
  });
  const carrier = NodeWS.createWebSocketStream(webSocket);
  // Whoever reads the stream hears of an error too; without a listener here one would end the app.
  carrier.on("error", () => undefined);
  const timer = setTimeout(() => webSocket.terminate(), OPEN_TIMEOUT_MS);
  try {
    const socket = await openTls(carrier, options.machine);
    const exported = socket.exportKeyingMaterial(32, EXPORTER, Buffer.alloc(0));
    let settle!: (error?: SealedConnectionError) => void;
    const welcomed = new Promise<void>((resolve, reject) => {
      settle = (error) => (error === undefined ? resolve() : reject(error));
    }).finally(() => clearTimeout(timer));
    welcomed.catch(() => undefined);
    socket.write(hello(options, exported));
    return { http: openHttp(new AfterWelcome(socket, settle), webSocket), welcomed };
  } catch (error) {
    clearTimeout(timer);
    webSocket.terminate();
    throw error instanceof SealedConnectionError
      ? error
      : new SealedConnectionError("unreachable", error);
  }
}

function openHttp(
  stream: NodeStream.Duplex,
  webSocket: NodeWS.WebSocket,
): NodeHttp2.ClientHttp2Session {
  const session = NodeHttp2.connect("https://machine.invalid", {
    createConnection: () => stream,
    settings: { enablePush: false, initialWindowSize: STREAM_WINDOW },
  });
  session.on("error", () => undefined);
  session.once("connect", () => session.setLocalWindowSize(CONNECTION_WINDOW));
  // A link that dies without a word, as when a laptop sleeps, is only seen by asking.
  const pings = setInterval(() => {
    const late = setTimeout(() => session.destroy(), PING_TIMEOUT_MS);
    if (!session.ping(() => clearTimeout(late))) clearTimeout(late);
  }, PING_INTERVAL_MS);
  session.once("close", () => {
    clearInterval(pings);
    webSocket.terminate();
  });
  return session;
}
