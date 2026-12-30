// oxlint-disable effecttsgo/node-builtin-import -- the other end of Node's own TLS.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import { expect, it, vi } from "@effect/vitest";

import {
  generateAppKey,
  openHttp,
  openTls,
  passFor,
  probeSealedHttp,
  setSealedHttpActivity,
} from "./sealedConnection.ts";
import { MACHINE } from "./testKeys.ts";

/** Lets `use` connect to the machine, and says what reached it inside the encryption. */
async function heardBy(
  use: (carrier: NodeNet.Socket) => Promise<unknown>,
  between?: (carrier: NodeNet.Socket) => void,
  alpn: readonly string[] | null = ["agentuplink-sealed-mtls/0"],
): Promise<{ readonly data: string; readonly clientKeyDigest: string | undefined }> {
  const heard: Buffer[] = [];
  let clientKeyDigest: string | undefined;
  const server = NodeNet.createServer();
  const ended = new Promise<void>((resolve) => {
    server.once("connection", (carrier) => {
      const socket = new NodeTls.TLSSocket(carrier, {
        isServer: true,
        key: MACHINE.key,
        cert: MACHINE.certificate,
        requestCert: true,
        rejectUnauthorized: false,
        ...(alpn === null ? {} : { ALPNProtocols: [...alpn] }),
        ecdhCurve: "X25519MLKEM768",
      });
      socket.on("data", (chunk: Buffer) => heard.push(chunk));
      socket.on("error", () => undefined);
      socket.once("secure", () => {
        const publicKey = socket.getPeerX509Certificate()?.publicKey.export({
          type: "spki",
          format: "der",
        });
        if (publicKey !== undefined) {
          clientKeyDigest = NodeCrypto.createHash("sha256").update(publicKey).digest("base64url");
        }
      });
      if (between !== undefined) socket.once("secure", () => between(carrier));
      carrier.once("close", () => resolve());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  await use(NodeNet.connect(port, "127.0.0.1"));
  await ended;
  await new Promise((resolve) => server.close(resolve));
  return { data: Buffer.concat(heard).toString(), clientKeyDigest };
}

function appKeyDigest(appKey: string): string {
  const privateKey = NodeCrypto.createPrivateKey({
    key: Buffer.from(appKey, "base64url"),
    type: "pkcs8",
    format: "der",
  });
  const publicKey = NodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" });
  return NodeCrypto.createHash("sha256").update(publicKey).digest("base64url");
}

it("sends no application data to a machine whose key differs from the link", async () => {
  const appKey = generateAppKey();
  const toOther = await heardBy((carrier) =>
    expect(
      openTls(carrier, { hostname: "machine.invalid", key: "k".repeat(43) }, appKey),
    ).rejects.toMatchObject({ failure: "wrong-key" }),
  );
  expect(toOther.data).toBe("");

  const trustedAppKey = generateAppKey();
  const toKnown = await heardBy(async (carrier) =>
    (
      await openTls(carrier, { hostname: "machine.invalid", key: MACHINE.digest }, trustedAppKey)
    ).end("hello"),
  );
  expect(toKnown.data).toBe("hello");
  expect(toKnown.clientKeyDigest).toBe(appKeyDigest(trustedAppKey));
});

it.each([
  { server: "without ALPN", protocols: null },
  { server: "legacy ALPN", protocols: ["agentuplink-sealed/0"] },
])("rejects a $server before sending application data", async ({ protocols }) => {
  const appKey = generateAppKey();
  const result = await heardBy(
    (carrier) =>
      expect(
        openTls(carrier, { hostname: "machine.invalid", key: MACHINE.digest }, appKey),
      ).rejects.toMatchObject({ failure: "unreachable" }),
    undefined,
    protocols,
  );
  expect(result.data).toBe("");
});

it("survives a broken connection that nobody reads yet", async () => {
  let closed: Promise<unknown> | undefined;
  const appKey = generateAppKey();
  await heardBy(
    async (carrier) => {
      const socket = await openTls(
        carrier,
        { hostname: "machine.invalid", key: MACHINE.digest },
        appKey,
      );
      // An error without a listener would end the app, and this test.
      closed = new Promise((resolve) => socket.once("close", resolve));
    },
    (carrier) => carrier.write(Buffer.from("17030300020000", "hex")),
  );
  await closed;
});

it("can be put away while it opens", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const stream = new NodeStream.Duplex({ read() {}, write: (_chunk, _encoding, done) => done() });
    const session = openHttp(stream, stream);
    const closed = new Promise((resolve) => session.once("close", resolve));
    // As when a machine is removed. Whatever throws after this shows an error to the person.
    session.destroy();
    vi.advanceTimersByTime(60_000);
    await closed;
  } finally {
    vi.useRealTimers();
  }
});

it.each([5_000, 10_000])("keeps a %ims link alive and detects a later silent peer", async (rtt) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const stream = new NodeStream.Duplex({ read() {}, write: (_chunk, _encoding, done) => done() });
  const onSilence = vi.fn();
  const session = openHttp(stream, stream, onSilence, 20);
  const closed = new Promise((resolve) => session.once("close", resolve));
  let acknowledge: ((error: null, duration: number) => void) | undefined;
  const ping = vi.spyOn(session, "ping").mockImplementation((...args: unknown[]) => {
    acknowledge = args.at(-1) as typeof acknowledge;
    return true;
  });
  try {
    const request = session.request({ ":path": "/read" });
    request.on("error", () => undefined);
    setSealedHttpActivity(session, request);
    // A cold connection may still be waiting for the server to speak HTTP/2.
    vi.advanceTimersByTime(25_000);
    expect(ping).not.toHaveBeenCalled();
    session.emit("remoteSettings");

    // Moving from a fast path needs time to measure the new RTT.
    probeSealedHttp(session);
    vi.advanceTimersByTime(rtt);
    expect(session.destroyed).toBe(false);
    acknowledge?.(null, rtt);

    vi.advanceTimersByTime(4_000 + rtt);
    expect(ping).toHaveBeenCalledTimes(2);
    expect(session.destroyed).toBe(false);
    acknowledge?.(null, rtt);

    vi.advanceTimersByTime(4_000 + 4 * rtt + 250);
    expect(onSilence).toHaveBeenCalledOnce();
    expect(session.destroyed).toBe(true);
  } finally {
    session.destroy();
    await closed;
    vi.useRealTimers();
  }
});

// Keep this interoperability vector fixed across client and relay implementations.
it("tells the machine that a connection comes from a link it made", () => {
  const options = {
    machine: { hostname: "machine.invalid", key: MACHINE.digest },
    appKey: generateAppKey(),
    invite: { secret: "a link", name: "Test" },
  };
  expect(passFor(options, Buffer.from("hello"))).toBe(
    "ge4UpCYHF0eHbYJTi9nOi-aKwfv4wOSC0gHY3T0PAmY",
  );
});
