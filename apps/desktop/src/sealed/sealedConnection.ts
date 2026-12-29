// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/extends-native-error -- transport runs below the Effect runtime.
// One connection to a machine that the T3 Connect server between them carries and cannot read:
// a WebSocket, TLS 1.3 to the machine's own key inside it, and HTTP/2 inside that. The protocol is
// agentuplink's, version 0 (docs/end-to-end-encryption.md there), and was not reviewed by anyone
// outside yet.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import * as Asn1js from "asn1js";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as PkiJS from "pkijs";
import type { SealedMachine } from "@t3tools/contracts/ipc";

import { readDirectAddresses, SEALED_GATEWAY_OPEN_TIMEOUT_MS } from "@t3tools/shared/remote";
import type { Network } from "./networkAddresses.ts";
import { readTickets, ticketOfLink, type SealedTickets } from "./sealedTickets.ts";

const PATH = "/agentuplink/sealed/0";
/** How TLS begins, sent along with the request for the WebSocket. */
const FIRST_MESSAGE_HEADER = "x-sealed-hello";
const PASS_HEADER = "x-sealed-pass";
const TICKET_HEADER = "x-sealed-ticket";
/** The server between has no place left for this machine. */
const ERROR_HEADER = "agent-uplink-error";
const NO_PLACE_LEFT = "busy";
const PASS_LABEL = "agentuplink-sealed-pass-1\0";
const PASS_KEY_LABEL = "agentuplink-sealed-pass-key-1\0";
const ALPN = "agentuplink-sealed-mtls/0";
const EXPORTER = "EXPORTER-agentuplink-sealed-app-0";
const CLIENT_AUTH = "1.3.6.1.5.5.7.3.2";
// TCP, WebSocket, TLS, welcome and admission take several round trips before the app
// can send. Leave room for retransmissions on links with seconds of propagation delay.
export const OPEN_TIMEOUT_MS = SEALED_GATEWAY_OPEN_TIMEOUT_MS;
const PING_INTERVAL_MS = 15_000;
const PING_TIMEOUT_MS = 10_000;
const ACTIVE_PING_INTERVAL_MS = 4_000;
const ACTIVE_PING_MIN_TIMEOUT_MS = 1_500;
const MAX_PING_TIMEOUT_MS = 60_000;
const UNMEASURED_PING_TIMEOUT_MS = 45_000;
const MAX_ANSWER_BYTES = 4_096;
/** A machine puts a TLS record in a message, or a few. */
const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_WAITING_FOR_PONG_BYTES = 1024 * 1024;
const STREAM_WINDOW = 8 * 1024 * 1024;
const CONNECTION_WINDOW = 16 * 1024 * 1024;

export type SealedFailure =
  /** Whoever answered does not hold the machine's key. No application data was sent to it. */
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

/** The network and order are local even for a hello that discloses no addresses. */
interface RelayHello {
  readonly network: Network;
  readonly order: number;
  readonly request?: { readonly here: readonly string[]; readonly expiresAt: number };
}

export interface SealedConnectionOptions {
  readonly machine: SealedMachine;
  /** This app's own key at the machine: P-256, PKCS #8 DER as base64url. */
  readonly appKey: string;
  readonly invite?: SealedInvite;
  /** What earlier connections left for when the server between has no place left. */
  readonly tickets?: SealedTickets;
  /** A direct connection that was open answered no more, without a word. */
  readonly onSilence?: () => void;
  readonly signal?: AbortSignal;
  readonly onRelayHello?: () => RelayHello;
  readonly needsWebSockets?: boolean;
  /** A preferred relay must be usable before it can cancel a direct fallback. */
  readonly waitForAdmission?: boolean;
}

export const generateAppKey = (): string =>
  NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
    .privateKey.export({ type: "pkcs8", format: "der" })
    .toString("base64url");

const readAppKey = (appKey: string) =>
  NodeCrypto.createPrivateKey({
    key: Buffer.from(appKey, "base64url"),
    type: "pkcs8",
    format: "der",
  });

function pem(label: string, bytes: ArrayBuffer): string {
  const encoded = Buffer.from(bytes).toString("base64");
  const lines = encoded.match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`;
}

/** A short-lived, self-signed client certificate carrying the same key used by Hello. */
// oxlint-disable effecttsgo/global-date -- X.509 validity is a wall-clock Date field consumed by Node TLS.
async function clientCertificate(privateKey: NodeCrypto.KeyObject): Promise<string> {
  const privateKeyDer = privateKey.export({ type: "pkcs8", format: "der" });
  const publicKeyDer = NodeCrypto.createPublicKey(privateKey).export({
    type: "spki",
    format: "der",
  });
  const webCrypto = globalThis.crypto;
  // PKIjs and Node ship different WebCrypto type definitions for the same runtime API.
  const engine = new PkiJS.CryptoEngine({
    name: "node",
    crypto: webCrypto,
  }) as unknown as NonNullable<ReturnType<typeof PkiJS.getCrypto>>;
  const signingKey = await webCrypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(privateKeyDer).buffer,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const publicKey = await webCrypto.subtle.importKey(
    "spki",
    Uint8Array.from(publicKeyDer).buffer,
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"],
  );

  const name = new PkiJS.RelativeDistinguishedNames({
    typesAndValues: [
      new PkiJS.AttributeTypeAndValue({
        type: "2.5.4.3",
        value: new Asn1js.Utf8String({ value: "T3 Code sealed client" }),
      }),
    ],
  });
  const certificate = new PkiJS.Certificate();
  certificate.version = 2;
  certificate.serialNumber = new Asn1js.Integer({ value: NodeCrypto.randomInt(1, 2 ** 31) });
  certificate.issuer = name;
  certificate.subject = name;
  const now = new Date();
  certificate.notBefore.value = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  certificate.notAfter.value = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  certificate.extensions = [
    new PkiJS.Extension({
      extnID: "2.5.29.19",
      critical: true,
      extnValue: new PkiJS.BasicConstraints({ cA: false }).toSchema().toBER(false),
    }),
    new PkiJS.Extension({
      extnID: "2.5.29.37",
      extnValue: new PkiJS.ExtKeyUsage({ keyPurposes: [CLIENT_AUTH] }).toSchema().toBER(false),
    }),
  ];
  await certificate.subjectPublicKeyInfo.importKey(publicKey, engine);
  await certificate.sign(signingKey, "SHA-256", engine);
  return pem("CERTIFICATE", certificate.toSchema(true).toBER(false));
}

/** The app's public key as an uncompressed point. */
function publicPoint(privateKey: NodeCrypto.KeyObject): Buffer {
  const jwk = NodeCrypto.createPublicKey(privateKey).export({ format: "jwk" });
  return Buffer.concat([
    Buffer.of(4),
    Buffer.from(jwk.x!, "base64url"),
    Buffer.from(jwk.y!, "base64url"),
  ]);
}

/**
 * Tells the machine, and nobody between, that whoever begins this connection is an app or a link it
 * knows, so that a crowd of strangers does not push it out before its handshake is done. It lets
 * nobody in. `first` is how TLS begins, so each pass is good for one connection.
 */
export function passFor(options: SealedConnectionOptions, first: Buffer): string {
  const known = options.invite?.secret ?? publicPoint(readAppKey(options.appKey));
  const key = NodeCrypto.createHash("sha256").update(PASS_KEY_LABEL).update(known).digest();
  return NodeCrypto.createHmac("sha256", key).update(PASS_LABEL).update(first).digest("base64url");
}

function hello(
  options: SealedConnectionOptions,
  exported: Buffer,
  here: readonly string[] | undefined,
): Buffer {
  const privateKey = readAppKey(options.appKey);
  const point = publicPoint(privateKey);
  const signature = NodeCrypto.sign(
    "sha256",
    Buffer.concat([Buffer.from(`${EXPORTER}\0`), exported]),
    { key: privateKey, dsaEncoding: "ieee-p1363" },
  );
  const body = Buffer.from(
    JSON.stringify({
      key: point.toString("base64url"),
      signature: signature.toString("base64url"),
      zstd: true,
      ...(here === undefined ? {} : { here }),
      ...(options.invite === undefined
        ? {}
        : { invite: options.invite.secret, name: options.invite.name }),
    }),
  );
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length);
  return Buffer.concat([length, body]);
}

/** What the machine says to the app: that it lets it in and what it can do, or why it does not. */
function readAnswer(answer: Buffer): MachineAbilities | SealedFailure {
  let said: unknown;
  try {
    said = JSON.parse(answer.toString());
  } catch {
    return "unreachable";
  }
  if (typeof said !== "object" || said === null) return "unreachable";
  if ("answer" in said && said.answer === "welcome") {
    return {
      unpacks: "zstd" in said && said.zstd === true,
      tickets: readTickets("tickets" in said ? said.tickets : undefined),
      direct: readDirectAddresses("direct" in said ? said.direct : undefined) ?? undefined,
      passing: "passing" in said && said.passing === true,
    };
  }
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
  readonly #welcomed: (said: MachineAbilities | SealedConnectionError) => void;
  #answer: Buffer | null = Buffer.alloc(0);

  constructor(
    socket: NodeTls.TLSSocket,
    welcomed: (said: MachineAbilities | SealedConnectionError) => void,
  ) {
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
      const said = readAnswer(read.subarray(2, end));
      if (typeof said === "string") return this.#refuse(said);
      this.#welcomed(said);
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
export async function openTls(
  carrier: NodeStream.Duplex,
  machine: SealedMachine,
  appKey: string,
): Promise<NodeTls.TLSSocket> {
  const privateKey = readAppKey(appKey);
  const certificate = await clientCertificate(privateKey);
  if (carrier.destroyed) throw new SealedConnectionError("unreachable");
  return new Promise<NodeTls.TLSSocket>((resolve, reject) => {
    // TLS sends the client certificate before this endpoint can be pinned. A wrong-pin peer
    // that negotiates this ALPN can learn the app's public key, but no Hello, invite, or other
    // application data is sent before the server key is checked below.
    const socket = NodeTls.connect({
      socket: carrier,
      key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      cert: certificate,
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

/** What a machine says it can do, once it lets the app in. One from before says nothing. */
export interface MachineAbilities {
  /** It takes bodies that are packed with zstd. */
  readonly unpacks: boolean;
  /** For the next time that the server between has no place left. */
  readonly tickets: readonly string[];
  /** An older machine may say nothing about its addresses. */
  readonly direct: readonly string[] | undefined;
  /** It opened these because this app asked, and closes them again. They are not to be kept. */
  readonly passing: boolean;
}

export interface SealedConnection {
  readonly http: NodeHttp2.ClientHttp2Session;
  /** Settles with the machine's answer. Requests may be sent before. */
  readonly welcomed: Promise<MachineAbilities>;
  readonly relayHello?: RelayHello;
}

/**
 * Carries TLS over a WebSocket that opens only once TLS has something to say, because that then
 * goes along with the request and saves a round trip. A machine that did not read it there gets it
 * as its first message.
 */
class Carrier extends NodeStream.Duplex {
  readonly #open: (first: Buffer) => NodeWS.WebSocket;
  #webSocket: NodeWS.WebSocket | undefined;
  #messages: NodeStream.Duplex | undefined;
  /** Why no connection came about, if that was all. */
  noPlaceLeft = false;

  constructor(open: (first: Buffer) => NodeWS.WebSocket) {
    super();
    this.#open = open;
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    if (this.#messages !== undefined) {
      this.#messages.write(chunk, done);
      return;
    }
    let webSocket: NodeWS.WebSocket;
    try {
      webSocket = this.#open(chunk);
    } catch (error) {
      done(new SealedConnectionError("unreachable", error));
      return;
    }
    const messages = NodeWS.createWebSocketStream(webSocket);
    this.#webSocket = webSocket;
    this.#messages = messages;
    let read = false;
    webSocket.once("upgrade", (answer) => {
      read = answer.headers[FIRST_MESSAGE_HEADER] === "read";
    });
    webSocket.once("unexpected-response", (request, answer) => {
      this.noPlaceLeft = answer.headers[ERROR_HEADER] === NO_PLACE_LEFT;
      request.destroy();
      this.destroy(new Error(`The server between answered ${answer.statusCode}`));
    });
    webSocket.once("open", () => {
      if (!read) messages.write(chunk);
      done();
    });
    messages.on("data", (data: Buffer) => {
      if (!this.push(data)) messages.pause();
    });
    messages.on("end", () => this.push(null));
    messages.on("error", (error) => this.destroy(error));
    messages.on("close", () => this.destroy());
  }

  override _read() {
    this.#messages?.resume();
  }

  override _final(done: () => void) {
    if (this.#messages === undefined) done();
    else this.#messages.end(done);
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void) {
    this.#webSocket?.terminate();
    done(error);
  }
}

function openWebSocket(
  options: SealedConnectionOptions,
  first: Buffer,
  ticket: string | undefined,
  direct: string | undefined,
): NodeWS.WebSocket {
  // What goes out before the machine has proved its key says nothing about it or this app, so
  // whoever has its address on this network may have it.
  const address = direct === undefined ? `wss://${options.machine.hostname}` : `ws://${direct}`;
  const webSocket = new NodeWS.WebSocket(`${address}${PATH}`, {
    headers: {
      [FIRST_MESSAGE_HEADER]: first.toString("base64url"),
      [PASS_HEADER]: passFor(options, first),
      ...(ticket === undefined ? {} : { [TICKET_HEADER]: ticket }),
    },
    perMessageDeflate: false,
    handshakeTimeout: 65_000,
    followRedirects: false,
    maxPayload: MAX_MESSAGE_BYTES,
    autoPong: false,
  });
  // Whoever carries the connection can ask without end and read no answer. They would pile up here.
  webSocket.on("ping", (data) => {
    if (webSocket.bufferedAmount < MAX_WAITING_FOR_PONG_BYTES) webSocket.pong(data);
  });
  return webSocket;
}

/** The same at an address of the machine itself, with no server between. */
export const openDirectConnection = (
  options: SealedConnectionOptions,
  address: string,
  signal: AbortSignal,
  current?: () => boolean,
): Promise<SealedConnection> => openOnce(options, { direct: address, signal, current });

/** Resolves after proof of the machine's key, or after admission when racing a fallback. */
export async function openSealedConnection(
  options: SealedConnectionOptions,
): Promise<SealedConnection> {
  try {
    return await openOnce(options);
  } catch (error) {
    if (!(error instanceof NoPlaceLeftError) || options.signal?.aborted) throw error;
    // Only now: it tells the server that some app comes which the machine knows.
    const ticket =
      options.invite === undefined ? options.tickets?.take() : ticketOfLink(options.invite.secret);
    if (ticket === undefined) throw error;
    return openOnce(options, { ticket });
  }
}

class NoPlaceLeftError extends SealedConnectionError {
  constructor(cause: unknown) {
    super("unreachable", cause);
  }
}

async function openOnce(
  options: SealedConnectionOptions,
  way: {
    readonly ticket?: string;
    readonly direct?: string;
    readonly signal?: AbortSignal;
    readonly current?: (() => boolean) | undefined;
  } = {},
): Promise<SealedConnection> {
  const check = () => {
    if (options.signal?.aborted || way.signal?.aborted || way.current?.() === false)
      throw new SealedConnectionError("unreachable");
  };
  check();
  const carrier = new Carrier((first) => {
    check();
    return openWebSocket(options, first, way.ticket, way.direct);
  });
  // Whoever reads the stream hears of an error too; without a listener here one would end the app.
  carrier.on("error", () => undefined);
  let http: NodeHttp2.ClientHttp2Session | undefined;
  const giveUp = () => {
    http?.destroy();
    carrier.destroy();
  };
  const timer = setTimeout(giveUp, OPEN_TIMEOUT_MS);
  options.signal?.addEventListener("abort", giveUp, { once: true });
  carrier.once("close", () => options.signal?.removeEventListener("abort", giveUp));
  way.signal?.addEventListener("abort", giveUp, { once: true });
  try {
    const started = performance.now();
    const socket = await openTls(carrier, options.machine, options.appKey);
    // Until the first HTTP/2 PING, time to pinned TLS is a conservative RTT estimate.
    const handshakeMs = performance.now() - started;
    check();
    const relayHello = way.direct === undefined ? options.onRelayHello?.() : undefined;
    if (relayHello) check();
    const exported = socket.exportKeyingMaterial(32, EXPORTER, Buffer.alloc(0));
    let settle!: (said: MachineAbilities | SealedConnectionError) => void;
    const welcomed = new Promise<MachineAbilities>((resolve, reject) => {
      settle = (said) => (said instanceof SealedConnectionError ? reject(said) : resolve(said));
    });
    const clear = () => clearTimeout(timer);
    const waitForAdmission = way.direct !== undefined || options.waitForAdmission;
    if (!waitForAdmission) welcomed.then(clear, clear);
    socket.write(hello(options, exported, relayHello?.request?.here));
    http = openHttp(
      new AfterWelcome(socket, settle),
      carrier,
      way.direct === undefined ? undefined : options.onSilence,
      handshakeMs,
    );
    if (waitForAdmission) {
      await Promise.all([welcomed, admitted(http, options.needsWebSockets)]);
      check();
      clearTimeout(timer);
    }
    return { http, welcomed, ...(relayHello === undefined ? {} : { relayHello }) };
  } catch (error) {
    clearTimeout(timer);
    giveUp();
    if (carrier.noPlaceLeft && !options.signal?.aborted) throw new NoPlaceLeftError(error);
    throw error instanceof SealedConnectionError
      ? error
      : new SealedConnectionError("unreachable", error);
  } finally {
    way.signal?.removeEventListener("abort", giveUp);
  }
}

/** Welcome precedes the machine's capacity check. Only an admitted peer speaks HTTP/2. */
function admitted(http: NodeHttp2.ClientHttp2Session, needsWebSockets = false) {
  return new Promise<void>((resolve, reject) => {
    const fail = () => reject(new SealedConnectionError("unreachable"));
    const ready = () =>
      !http.closed &&
      !http.destroyed &&
      http.remoteSettings.maxConcurrentStreams !== 0 &&
      (!needsWebSockets || http.remoteSettings.enableConnectProtocol === true);
    http.once("close", fail);
    http.once("goaway", fail);
    http.once("remoteSettings", () => {
      if (!ready()) return fail();
      http.ping((error, duration) => {
        if (error || !ready()) return fail();
        liveness.get(http)?.sample(duration);
        http.off("close", fail);
        http.off("goaway", fail);
        resolve();
      });
    });
  });
}

const liveness = new WeakMap<
  NodeHttp2.ClientHttp2Session,
  {
    readonly setActive: (active: boolean) => void;
    readonly sample: (ms: number) => void;
    readonly networkChanged: () => void;
  }
>();

export function setSealedHttpActive(session: NodeHttp2.ClientHttp2Session, active: boolean): void {
  liveness.get(session)?.setActive(active);
}

export function probeSealedHttp(session: NodeHttp2.ClientHttp2Session): void {
  liveness.get(session)?.networkChanged();
}

export function openHttp(
  stream: NodeStream.Duplex,
  carrier: Pick<NodeStream.Duplex, "destroy">,
  onSilence?: () => void,
  handshakeMs?: number,
): NodeHttp2.ClientHttp2Session {
  const session = NodeHttp2.connect("https://machine.invalid", {
    createConnection: () => stream,
    settings: { enablePush: false, initialWindowSize: STREAM_WINDOW },
  });
  // Node says that a session is closed only once its stream is.
  session.on("error", () => carrier.destroy());
  // Both throw on a session that was put away first, and nothing is there to catch it.
  session.once("connect", () => {
    if (!session.destroyed) session.setLocalWindowSize(CONNECTION_WINDOW);
  });
  let active = false;
  let ready = false;
  let elapsed = handshakeMs;
  let measured = false;
  const sample = (duration: number) => {
    elapsed =
      measured && elapsed !== undefined
        ? Math.max(duration, elapsed * 0.75 + duration * 0.25)
        : duration;
    measured = true;
  };
  let nextPing: ReturnType<typeof setTimeout> | undefined;
  let nextPingAt = Infinity;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let pingStarted = 0;
  let expiresAt = Infinity;
  const pingTimeout = () => {
    if (elapsed === undefined) return UNMEASURED_PING_TIMEOUT_MS;
    const floor = active ? ACTIVE_PING_MIN_TIMEOUT_MS : PING_TIMEOUT_MS;
    return Math.max(floor, Math.min(MAX_PING_TIMEOUT_MS, elapsed * 4 + 250));
  };
  const schedule = () => {
    if (!ready || waiting || session.closed || session.destroyed) return;
    const interval = active ? ACTIVE_PING_INTERVAL_MS : PING_INTERVAL_MS;
    const at = Date.now() + interval;
    if (nextPingAt <= at) return;
    clearTimeout(nextPing);
    nextPingAt = at;
    nextPing = setTimeout(ping, interval);
    nextPing.unref();
  };
  const armPingTimeout = (timeout: number) => {
    const at = pingStarted + timeout;
    if (at === expiresAt) return;
    clearTimeout(waiting);
    expiresAt = at;
    waiting = setTimeout(
      () => {
        waiting = undefined;
        if (session.closed || session.destroyed) return;
        // Set the route preference before closing the session and waking callers.
        onSilence?.();
        session.destroy();
      },
      Math.max(0, at - Date.now()),
    );
    waiting.unref();
  };
  const ping = () => {
    nextPingAt = Infinity;
    if (session.closed || session.destroyed) return;
    pingStarted = Date.now();
    expiresAt = Infinity;
    armPingTimeout(pingTimeout());
    session.ping((error, duration) => {
      clearTimeout(waiting);
      waiting = undefined;
      if (!error) sample(duration);
      schedule();
    });
  };
  liveness.set(session, {
    sample,
    setActive(next) {
      if (active === next) return;
      active = next;
      if (active && waiting) armPingTimeout(pingTimeout());
      else if (active) schedule();
    },
    networkChanged() {
      elapsed = undefined;
      measured = false;
      if (!ready) return;
      if (waiting) {
        // This PING may have been queued on the old path. Give the new path its own window.
        pingStarted = Date.now();
        armPingTimeout(pingTimeout());
      } else {
        clearTimeout(nextPing);
        ping();
      }
    },
  });
  session.once("remoteSettings", () => {
    ready = true;
    schedule();
  });
  session.once("goaway", () => {
    clearTimeout(nextPing);
    clearTimeout(waiting);
  });
  session.once("close", () => {
    clearTimeout(nextPing);
    clearTimeout(waiting);
    liveness.delete(session);
    carrier.destroy();
  });
  return session;
}
