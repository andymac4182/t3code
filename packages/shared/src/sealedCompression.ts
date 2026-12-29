// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- a bounded probe on Node's HTTP streams.
import type * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";

const SAMPLE_BYTES = 8 * 1024;
const SAMPLE_WAIT_MS = 10;
const MIN_SAVINGS = 0.05;

/** Peek at a known-size body. A slow or unbounded stream keeps its normal streaming policy. */
export function sampleSealedCompression(
  body: NodeStream.Readable,
  length: string | number | readonly string[] | undefined,
): Promise<boolean> | undefined {
  if (typeof length !== "string" && typeof length !== "number") return;
  const bytes = Number(length);
  if (!Number.isSafeInteger(bytes) || bytes < 512 || body.readableObjectMode) return;

  return new Promise((resolve) => {
    const fallback = () => finish(true);
    const timer = setTimeout(fallback, SAMPLE_WAIT_MS);
    const finish = (pack: boolean) => {
      clearTimeout(timer);
      body.off("readable", sample);
      body.off("end", fallback);
      body.off("close", fallback);
      body.off("error", fallback);
      resolve(pack);
    };
    const sample = () => {
      let prefix: Buffer | null;
      try {
        prefix = body.read(Math.min(bytes, SAMPLE_BYTES)) as Buffer | null;
      } catch {
        fallback();
        return;
      }
      if (prefix === null) return;
      body.unshift(prefix);
      try {
        const packed = NodeZlib.zstdCompressSync(prefix, {
          params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: 1 },
        });
        finish(packed.length <= prefix.length * (1 - MIN_SAVINGS));
      } catch {
        fallback();
      }
    };
    body.on("readable", sample);
    body.once("end", fallback);
    body.once("close", fallback);
    body.once("error", fallback);
    sample();
  });
}
