// oxlint-disable effecttsgo/node-builtin-import -- Node's own zstd between two of its own streams.
// zstd for the bodies inside a sealed connection, as agentuplink's `crates/tunnel-sealed` has it.
// Whoever carries the connection cannot shrink what it cannot read, so the two ends do that before
// they encrypt. Each body is a frame of its own. The windows and the machine's service get it as it
// was. WebSockets are left alone: the window and T3 Code's server compress those themselves.
import type * as NodeHttp from "node:http";
import * as NodeZlib from "node:zlib";

const PACKED = "x-agent-uplink-packed";
const LENGTH = "x-agent-uplink-length";
const SHORTEST_BYTES = 512;
const { constants } = NodeZlib;

type Headers = Record<string, string | string[]>;

/**
 * What can sign someone in, by its address: agentuplink's own rule for what it never packs. The size
 * of a packed body says a little about what is in it.
 */
const PRIVATE_ANYWHERE =
  /token|passw|secret|credential|oauth|signin|signup|login|logon|apikey|authent|authori[sz]/;
const PRIVATE_WORD =
  /(^|[^a-z0-9])(auth|sign|sso|saml|oidc|otp|totp|mfa|keys?|jwt|callback|connect|pair|redeem|approve)([^a-z0-9]|$)/;

/** In lower case and without escapes, as the service may read it. */
function isPrivatePath(url: string): boolean {
  const path = url
    .split("?", 1)[0]!
    .replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .toLowerCase();
  return PRIVATE_ANYWHERE.test(path) || PRIVATE_WORD.test(path);
}

const PACKED_TYPE =
  /^(image\/(?!svg\+xml)|video\/|audio\/|font\/woff|application\/(zip|gzip|zstd|x-7z-compressed|x-xz|x-bzip2|pdf)(;|\s|$))/i;

/** Whether what a window sends is better packed. */
export function packsRequest(path: string, headers: NodeHttp.IncomingHttpHeaders): boolean {
  const length = headers["content-length"];
  return (
    (length === undefined || Number(length) >= SHORTEST_BYTES) &&
    headers["content-encoding"] === undefined &&
    !/(?:^|,)\s*(?:no-store|no-transform)\s*(?:,|=|$)/i.test(headers["cache-control"] ?? "") &&
    !PACKED_TYPE.test(headers["content-type"] ?? "") &&
    !isPrivatePath(path)
  );
}

/** The headers of a request whose body goes out packed. */
export function withPackedBody(headers: Headers): Headers {
  const { "content-length": length, ...rest } = headers;
  return { ...rest, [PACKED]: "zstd", ...(length === undefined ? {} : { [LENGTH]: length }) };
}

/** What comes in goes out at once, so that nothing waits for more. */
export const packer = () =>
  NodeZlib.createZstdCompress({
    flush: constants.ZSTD_e_flush,
    params: {
      [constants.ZSTD_c_compressionLevel]: 1,
      [constants.ZSTD_c_windowLog]: 18,
    },
  });

/** Holds no more of a body than its window and a piece, however much the body grows. */
export const unpacker = () =>
  NodeZlib.createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: 20 } });

/** The headers of an answer as the service gave them, and whether its body has to be unpacked. */
export function unpackedAnswer(headers: Headers): {
  readonly headers: Headers;
  readonly packed: boolean;
} {
  const { [PACKED]: way, [LENGTH]: length, ...rest } = headers;
  if (way === undefined) return { headers: rest, packed: false };
  if (way !== "zstd") throw new Error("An answer is packed in a way that this app does not know");
  if (length !== undefined && !/^\d+$/.test(String(length)))
    throw new Error("An answer says a length that is none");
  return {
    headers: length === undefined ? rest : { ...rest, "content-length": length },
    packed: true,
  };
}
