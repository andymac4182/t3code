/**
 * Alerts only the phone can read. This is Web Push message encryption (RFC 8291, `aes128gcm`), so
 * everything between the machine and the phone carries bytes it cannot open.
 */
import * as Schema from "effect/Schema";

/** A phone's half: an uncompressed P-256 public key and a 16-byte secret, both base64url. */
export const SealedPushKeys = Schema.Struct({
  p256dh: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{87}$/)),
  auth: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}$/)),
});
export type SealedPushKeys = typeof SealedPushKeys.Type;

// Every alert is padded to one size, so its length says nothing about its text. Encoded, it is
// 2868 characters, which fits the 4 KB that Apple and Google allow with room for their envelope.
const PLAINTEXT_LENGTH = 2048;
const RECORD_SIZE = 4096;
const PUBLIC_KEY_LENGTH = 65;

type Bytes = Uint8Array<ArrayBuffer>;
const utf8 = (text: string): Bytes => new TextEncoder().encode(text);

const concat = (...parts: ReadonlyArray<Uint8Array>): Bytes => {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
};

export class SealedPushTooLongError extends Schema.TaggedError<SealedPushTooLongError>()(
  "SealedPushTooLongError",
  { length: Schema.Number },
) {
  override get message(): string {
    return `The alert is ${this.length} bytes; a sealed one holds ${PLAINTEXT_LENGTH}.`;
  }
}

/** Fixed only by the RFC's test vector. */
export interface SealingMaterial {
  readonly salt: Bytes;
  readonly keyPair: CryptoKeyPair;
  readonly paddedLength?: number;
}

export async function sealPush(
  text: string,
  keys: SealedPushKeys,
  material?: SealingMaterial,
): Promise<string> {
  const { subtle } = globalThis.crypto;
  const plaintext = utf8(text);
  const paddedLength = material?.paddedLength ?? PLAINTEXT_LENGTH;
  if (plaintext.length > paddedLength) {
    throw new SealedPushTooLongError({ length: plaintext.length });
  }
  const curve = { name: "ECDH", namedCurve: "P-256" } as const;
  const phoneKey: Bytes = Uint8Array.fromBase64(keys.p256dh, { alphabet: "base64url" });
  const auth: Bytes = Uint8Array.fromBase64(keys.auth, { alphabet: "base64url" });
  const salt = material?.salt ?? globalThis.crypto.getRandomValues(new Uint8Array(16));
  const pair = material?.keyPair ?? (await subtle.generateKey(curve, true, ["deriveBits"]));
  const senderKey = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
  const shared = await subtle.deriveBits(
    { name: "ECDH", public: await subtle.importKey("raw", phoneKey, curve, false, []) },
    pair.privateKey,
    256,
  );
  const expand = async (secret: BufferSource, salted: Bytes, info: Bytes, length: number) =>
    new Uint8Array(
      await subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: salted, info },
        await subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]),
        length * 8,
      ),
    );
  const input = await expand(
    shared,
    auth,
    concat(utf8("WebPush: info\0"), phoneKey, senderKey),
    32,
  );
  const key = await expand(input, salt, utf8("Content-Encoding: aes128gcm\0"), 16);
  const iv = await expand(input, salt, utf8("Content-Encoding: nonce\0"), 12);
  // 0x02 ends the text of the last record; zeroes after it are padding.
  const record = concat(
    plaintext,
    new Uint8Array([2]),
    new Uint8Array(paddedLength - plaintext.length),
  );
  const sealed = await subtle.encrypt(
    { name: "AES-GCM", iv },
    await subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]),
    record,
  );
  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, RECORD_SIZE);
  return concat(
    salt,
    recordSize,
    new Uint8Array([PUBLIC_KEY_LENGTH]),
    senderKey,
    new Uint8Array(sealed),
  ).toBase64({ alphabet: "base64url", omitPadding: true });
}
