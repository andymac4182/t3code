// oxlint-disable effecttsgo/node-builtin-import -- Node's ECDH stands in for the phone, apart from the Web Crypto under test.
import * as NodeCrypto from "node:crypto";

const url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** The phone's side, written apart from the sealing code with Node's own primitives. */
export function openSealedPush(sealed: string, phone: NodeCrypto.ECDH, auth: Uint8Array): string {
  const message = Buffer.from(sealed, "base64url");
  const salt = message.subarray(0, 16);
  const senderKey = message.subarray(21, 21 + message.readUInt8(20));
  const body = message.subarray(21 + senderKey.length);
  const hkdf = (secret: Uint8Array, salted: Uint8Array, info: Uint8Array, length: number) =>
    new Uint8Array(NodeCrypto.hkdfSync("sha256", secret, salted, info, length));
  const input = hkdf(
    phone.computeSecret(senderKey),
    auth,
    Buffer.concat([Buffer.from("WebPush: info\0"), phone.getPublicKey(), senderKey]),
    32,
  );
  const decipher = NodeCrypto.createDecipheriv(
    "aes-128-gcm",
    hkdf(input, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
    hkdf(input, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
  );
  decipher.setAuthTag(body.subarray(-16));
  const padded = Buffer.concat([decipher.update(body.subarray(0, -16)), decipher.final()]);
  return padded.subarray(0, padded.lastIndexOf(2)).toString();
}

/** What a phone makes for itself, and the `keys` it gives a machine. */
export const makeSealedPushPhone = () => {
  const phone = NodeCrypto.createECDH("prime256v1");
  phone.generateKeys();
  const auth = new Uint8Array(NodeCrypto.randomBytes(16));
  return { phone, auth, keys: { p256dh: url(phone.getPublicKey()), auth: url(auth) } };
};
