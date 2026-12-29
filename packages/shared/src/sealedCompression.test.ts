// oxlint-disable effecttsgo/node-builtin-import -- exercise Node's actual streams.
import * as NodeCrypto from "node:crypto";
import * as NodeStream from "node:stream";
import { expect, it } from "@effect/vitest";
import { sampleSealedCompression } from "./sealedCompression.ts";

it.each([true, false])(
  "chooses whether to pack and preserves the body (compressible=%s)",
  async (compressible) => {
    const bytes = compressible ? Buffer.alloc(32_768, 97) : NodeCrypto.randomBytes(32_768);
    const stream = new NodeStream.PassThrough();
    const sampled = sampleSealedCompression(stream, bytes.length);
    stream.end(bytes);
    expect(await sampled).toBe(compressible);
    const restored: Buffer[] = [];
    for await (const chunk of stream) restored.push(chunk as Buffer);
    expect(Buffer.concat(restored)).toEqual(bytes);
  },
);

it("keeps the normal streaming policy if a full prefix is slow or the length is unknown", async () => {
  const stream = new NodeStream.PassThrough();
  expect(sampleSealedCompression(stream, undefined)).toBeUndefined();
  const sample = sampleSealedCompression(stream, 12_000);
  stream.write("partial");
  expect(await sample).toBe(true);
  expect(stream.read().toString()).toBe("partial");
  stream.destroy();
});
