// oxlint-disable effecttsgo/node-builtin-import -- These tests exercise Node's real TLS stack.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import { expect, it } from "@effect/vitest";
import { makeTestSealedIdentity } from "@t3tools/shared/testing/sealedIdentity";

import {
  acceptSealedHostTls,
  sealedHostPreflightPass,
  type SealedHostAdmission,
} from "./SealedHostTls.ts";

const ALPN = "agentuplink-sealed-mtls/0";
const EXPORTER = "EXPORTER-agentuplink-sealed-app-0";
const MACHINE = await makeTestSealedIdentity("host");
const APP = await makeTestSealedIdentity("client");
const APP_KEY = NodeCrypto.createPrivateKey(APP.key);

function publicPoint(key: NodeCrypto.KeyObject): Buffer {
  const jwk = NodeCrypto.createPublicKey(key).export({ format: "jwk" });
  return Buffer.concat([
    Buffer.of(4),
    Buffer.from(jwk.x!, "base64url"),
    Buffer.from(jwk.y!, "base64url"),
  ]);
}

function hello(
  socket: NodeTls.TLSSocket,
  options: {
    readonly identity?: NodeCrypto.KeyObject;
    readonly signer?: NodeCrypto.KeyObject;
    readonly zstd?: boolean;
    readonly invite?: string;
    readonly name?: string;
    readonly here?: readonly string[];
  } = {},
): Buffer {
  const identity = options.identity ?? APP_KEY;
  const signer = options.signer ?? identity;
  const point = publicPoint(identity);
  const exported = socket.exportKeyingMaterial(32, EXPORTER, Buffer.alloc(0));
  const signature = NodeCrypto.sign(
    "sha256",
    Buffer.concat([Buffer.from(`${EXPORTER}\0`), exported]),
    { key: signer, dsaEncoding: "ieee-p1363" },
  );
  const body = Buffer.from(
    JSON.stringify({
      key: point.toString("base64url"),
      signature: signature.toString("base64url"),
      ...(options.zstd === undefined ? {} : { zstd: options.zstd }),
      ...(options.invite === undefined ? {} : { invite: options.invite }),
      ...(options.name === undefined ? {} : { name: options.name }),
      ...(options.here === undefined ? {} : { here: options.here }),
    }),
  );
  const framed = Buffer.allocUnsafe(body.length + 2);
  framed.writeUInt16BE(body.length, 0);
  body.copy(framed, 2);
  return framed;
}

function readFrame(socket: NodeTls.TLSSocket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0);
    const clean = () => {
      socket.off("data", data);
      socket.off("close", closed);
      socket.off("end", closed);
      socket.off("error", failed);
    };
    const data = (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length < 2) return;
      const length = bytes.readUInt16BE(0);
      if (bytes.length < length + 2) return;
      clean();
      resolve(bytes.subarray(2, length + 2));
    };
    const closed = () => {
      clean();
      reject(new Error("TLS socket closed before receiving an answer"));
    };
    const failed = (error: Error) => {
      clean();
      reject(error);
    };
    socket.on("data", data);
    socket.once("close", closed);
    socket.once("end", closed);
    socket.once("error", failed);
  });
}

function waitForSecureConnect(socket: NodeTls.TLSSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const clean = () => {
      socket.off("secureConnect", connected);
      socket.off("close", closed);
      socket.off("error", failed);
    };
    const connected = () => {
      clean();
      resolve();
    };
    const closed = () => {
      clean();
      reject(new Error("TLS client closed before connecting"));
    };
    const failed = (error: Error) => {
      clean();
      reject(error);
    };
    socket.once("secureConnect", connected);
    socket.once("close", closed);
    socket.once("error", failed);
  });
}

async function openPair(options: {
  readonly authorize: NonNullable<Parameters<typeof acceptSealedHostTls>[1]["authorize"]>;
  readonly clientCertificate?: boolean;
  readonly clientAlpn?: readonly string[];
}): Promise<{
  readonly client: NodeTls.TLSSocket;
  readonly ready: Promise<void>;
  readonly accepted: Promise<SealedHostAdmission | undefined>;
  readonly close: () => Promise<void>;
}> {
  let finishAcceptance!: (accepted: SealedHostAdmission | undefined) => void;
  const accepted = new Promise<SealedHostAdmission | undefined>((resolve) => {
    finishAcceptance = resolve;
  });
  const server = NodeNet.createServer((carrier) => {
    void acceptSealedHostTls(carrier, {
      privateKey: MACHINE.key,
      certificate: MACHINE.certificate,
      authorize: options.authorize,
    }).then(finishAcceptance);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as NodeNet.AddressInfo;
  const client = NodeTls.connect({
    host: "127.0.0.1",
    port: address.port,
    ...(options.clientCertificate === false ? {} : { key: APP.key, cert: APP.certificate }),
    rejectUnauthorized: false,
    ALPNProtocols: options.clientAlpn ?? [ALPN],
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    ecdhCurve: "X25519MLKEM768",
  });
  const ready = waitForSecureConnect(client);

  return {
    client,
    ready,
    accepted,
    async close() {
      client.destroy();
      await ready.catch(() => undefined);
      const admitted = await accepted;
      admitted?.socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

it("accepts the desktop mutual-TLS Hello, bounds here, and returns negotiated identity", async () => {
  let authorized: Parameters<Parameters<typeof acceptSealedHostTls>[1]["authorize"]>[0] | undefined;
  const addresses = Array.from({ length: 33 }, (_, index) => `192.0.2.${index}`);
  const pair = await openPair({
    authorize: async (input) => {
      authorized = input;
      return { allowed: true, direct: ["192.168.1.4:7443"], passing: true };
    },
  });
  try {
    await pair.ready;
    pair.client.write(hello(pair.client, { here: ["not-an-ip", ...addresses] }));
    const accepted = await pair.accepted;
    expect(accepted).toBeDefined();
    expect(authorized?.publicPoint).toEqual(publicPoint(APP_KEY));
    expect(authorized?.invite).toBeUndefined();
    expect(authorized?.name).toBeUndefined();
    expect(authorized?.here).toEqual(addresses.slice(0, 32));
    expect(accepted?.deviceId).toBe(
      NodeCrypto.createHash("sha256").update(publicPoint(APP_KEY)).digest("base64url"),
    );
    const welcome = JSON.parse((await readFrame(pair.client)).toString("utf8"));
    expect(welcome).toEqual({
      answer: "welcome",
      tickets: [],
      direct: ["192.168.1.4:7443"],
      passing: true,
    });
  } finally {
    await pair.close();
  }
});

it("sends a typed refusal for an authorization result", async () => {
  let authorized: Parameters<Parameters<typeof acceptSealedHostTls>[1]["authorize"]>[0] | undefined;
  const pair = await openPair({
    authorize: async (input) => {
      authorized = input;
      return { allowed: false, why: "invite_invalid" };
    },
  });
  try {
    await pair.ready;
    pair.client.write(hello(pair.client, { invite: "one-time-secret", name: "Laptop" }));
    expect(await pair.accepted).toBeUndefined();
    expect(authorized?.invite).toBe("one-time-secret");
    expect(authorized?.name).toBe("Laptop");
    expect(JSON.parse((await readFrame(pair.client)).toString("utf8"))).toEqual({
      answer: "refused",
      why: "invite_invalid",
    });
  } finally {
    await pair.close();
  }
});

it("admits an older client offering body compression without negotiating it", async () => {
  const pair = await openPair({ authorize: async () => ({ allowed: true, direct: [] }) });
  try {
    await pair.ready;
    pair.client.write(hello(pair.client, { zstd: true }));
    const accepted = await pair.accepted;
    expect(accepted).toBeDefined();
    expect(JSON.parse((await readFrame(pair.client)).toString("utf8"))).toEqual({
      answer: "welcome",
      tickets: [],
      direct: [],
      passing: false,
    });
  } finally {
    await pair.close();
  }
});

it("does not authorize a Hello whose point differs from the TLS client certificate", async () => {
  const { privateKey: other } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  let calls = 0;
  const pair = await openPair({
    authorize: async () => ((calls += 1), { allowed: true, direct: [] }),
  });
  try {
    await pair.ready;
    pair.client.write(hello(pair.client, { identity: other }));
    expect(await pair.accepted).toBeUndefined();
    expect(calls).toBe(0);
  } finally {
    await pair.close();
  }
});

it("does not authorize a Hello with an invalid exporter signature", async () => {
  const { privateKey: other } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  let calls = 0;
  const pair = await openPair({
    authorize: async () => ((calls += 1), { allowed: true, direct: [] }),
  });
  try {
    await pair.ready;
    pair.client.write(hello(pair.client, { signer: other }));
    expect(await pair.accepted).toBeUndefined();
    expect(calls).toBe(0);
  } finally {
    await pair.close();
  }
});

it("requires a presented client certificate before reading Hello", async () => {
  let calls = 0;
  const pair = await openPair({
    clientCertificate: false,
    authorize: async () => ((calls += 1), { allowed: true, direct: [] }),
  });
  try {
    await pair.ready;
    expect(await pair.accepted).toBeUndefined();
    expect(calls).toBe(0);
  } finally {
    await pair.close();
  }
});

it("rejects an unsupported ALPN before reading Hello", async () => {
  let calls = 0;
  const pair = await openPair({
    clientAlpn: ["agentuplink-sealed/0"],
    authorize: async () => ((calls += 1), { allowed: true, direct: [] }),
  });
  try {
    await expect(pair.ready).rejects.toThrow();
    expect(await pair.accepted).toBeUndefined();
    expect(calls).toBe(0);
  } finally {
    await pair.close();
  }
});

it("rejects an oversized Hello frame before authorization", async () => {
  let calls = 0;
  const pair = await openPair({
    authorize: async () => ((calls += 1), { allowed: true, direct: [] }),
  });
  try {
    await pair.ready;
    pair.client.write(Buffer.from([0x10, 0x01]));
    expect(await pair.accepted).toBeUndefined();
    expect(calls).toBe(0);
  } finally {
    await pair.close();
  }
});

it("turns an authorization error into an unavailable refusal", async () => {
  const pair = await openPair({
    authorize: async () => Promise.reject(new Error("store offline")),
  });
  try {
    await pair.ready;
    pair.client.write(hello(pair.client));
    expect(await pair.accepted).toBeUndefined();
    expect(JSON.parse((await readFrame(pair.client)).toString("utf8"))).toEqual({
      answer: "refused",
      why: "unavailable",
    });
  } finally {
    await pair.close();
  }
});

it("matches the desktop direct preflight pass format", () => {
  expect(sealedHostPreflightPass(Buffer.from("hello"), { invite: "a link" })).toBe(
    "ge4UpCYHF0eHbYJTi9nOi-aKwfv4wOSC0gHY3T0PAmY",
  );
});
