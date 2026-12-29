import { expect, it } from "@effect/vitest";

import { packer, packsRequest, unpackedAnswer, unpacker, withPackedBody } from "./packedBodies.ts";

it("leaves sign-in, small and already packed bodies as they are", () => {
  expect(packsRequest("/api/files/author.ts?token=1", {})).toBe(true);
  for (const path of [
    "/api/auth/session",
    "/oauth/token",
    "/v1/api-keys",
    "/%61uth/x",
    "/api/connect/link-state",
  ]) {
    expect(packsRequest(path, {})).toBe(false);
  }
  expect(packsRequest("/", { "content-length": "511" })).toBe(false);
  expect(packsRequest("/", { "content-encoding": "gzip" })).toBe(false);
  expect(packsRequest("/", { "cache-control": "private, no-transform" })).toBe(false);
  expect(packsRequest("/", { "content-type": "image/png" })).toBe(false);
  expect(packsRequest("/", { "content-type": "image/svg+xml" })).toBe(true);
});

it("gives an answer its own headers back and refuses an unknown packing", () => {
  const headers = { "content-length": "2000", "content-type": "text/plain" };
  expect(unpackedAnswer(withPackedBody(headers))).toEqual({ headers, packed: true });
  expect(unpackedAnswer(headers)).toEqual({ headers, packed: false });
  expect(() => unpackedAnswer({ "x-agent-uplink-packed": "br" })).toThrow();
  const said = { "x-agent-uplink-packed": "zstd", "x-agent-uplink-length": "5, 5" };
  expect(() => unpackedAnswer(said)).toThrow();
});

it("passes each piece on at once and does not take a cut body for whole", async () => {
  const packed = packer();
  const plain = unpacker();
  const failure = new Promise<Error>((resolve) => plain.once("error", resolve));
  packed.on("data", (chunk: Buffer) => plain.write(chunk));
  for (const word of ["one", " word", " after another"]) {
    const arrived = new Promise<Buffer>((resolve) => plain.once("data", resolve));
    packed.write(word);
    expect((await arrived).toString()).toBe(word);
  }
  plain.end();
  expect((await failure).message).toMatch(/unexpected end/i);
});
