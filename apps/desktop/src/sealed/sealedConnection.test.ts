// oxlint-disable effecttsgo/node-builtin-import -- the other end of Node's own TLS.
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import { expect, it, vi } from "@effect/vitest";

import { generateAppKey, openHttp, openTls, passFor } from "./sealedConnection.ts";
import { MACHINE } from "./testKeys.ts";

/** Lets `use` connect to the machine, and says what reached it inside the encryption. */
async function heardBy(
  use: (carrier: NodeNet.Socket) => Promise<unknown>,
  between?: (carrier: NodeNet.Socket) => void,
): Promise<string> {
  const heard: Buffer[] = [];
  const server = NodeNet.createServer();
  const ended = new Promise<void>((resolve) => {
    server.once("connection", (carrier) => {
      const socket = new NodeTls.TLSSocket(carrier, {
        isServer: true,
        key: MACHINE.key,
        cert: MACHINE.certificate,
        ALPNProtocols: ["agentuplink-sealed/0"],
        ecdhCurve: "X25519MLKEM768",
      });
      socket.on("data", (chunk: Buffer) => heard.push(chunk));
      socket.on("error", () => undefined);
      if (between !== undefined) socket.once("secure", () => between(carrier));
      carrier.once("close", () => resolve());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  await use(NodeNet.connect(port, "127.0.0.1"));
  await ended;
  await new Promise((resolve) => server.close(resolve));
  return Buffer.concat(heard).toString();
}

it("sends nothing to a machine whose key is another one than the link said", async () => {
  const toOther = await heardBy((carrier) =>
    expect(
      openTls(carrier, { hostname: "machine.invalid", key: "k".repeat(43) }),
    ).rejects.toMatchObject({ failure: "wrong-key" }),
  );
  expect(toOther).toBe("");

  const toKnown = await heardBy(async (carrier) =>
    (await openTls(carrier, { hostname: "machine.invalid", key: MACHINE.digest })).end("hello"),
  );
  expect(toKnown).toBe("hello");
});

it("survives a broken connection that nobody reads yet", async () => {
  let closed: Promise<unknown> | undefined;
  await heardBy(
    async (carrier) => {
      const socket = await openTls(carrier, { hostname: "machine.invalid", key: MACHINE.digest });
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

// agentuplink has the same line in its tests (`tunnel-sealed`, `pass.rs`).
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
