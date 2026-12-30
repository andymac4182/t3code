// oxlint-disable effecttsgo/node-builtin-import -- Node's ECDH stands in for the phone, apart from the Web Crypto under test.
import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "node:crypto";

import { sealPush, SealedPushTooLongError } from "./sealedPush.ts";

const url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const bytes = (text: string) => new Uint8Array(Buffer.from(text, "base64url"));

/** The phone's side, written apart from the sealing code with Node's own primitives. */
function open(sealed: string, phone: NodeCrypto.ECDH, auth: Uint8Array): string {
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

const makePhone = () => {
  const phone = NodeCrypto.createECDH("prime256v1");
  phone.generateKeys();
  const auth = new Uint8Array(NodeCrypto.randomBytes(16));
  return { phone, auth, keys: { p256dh: url(phone.getPublicKey()), auth: url(auth) } };
};

describe("sealPush", () => {
  it("matches the worked example of RFC 8291, appendix A", async () => {
    const senderPublic = bytes(
      "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    );
    const jwk = {
      kty: "EC",
      crv: "P-256",
      x: url(senderPublic.slice(1, 33)),
      y: url(senderPublic.slice(33)),
    };
    const curve = { name: "ECDH", namedCurve: "P-256" };
    const keyPair = {
      publicKey: await crypto.subtle.importKey("jwk", jwk, curve, true, []),
      privateKey: await crypto.subtle.importKey(
        "jwk",
        { ...jwk, d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw" },
        curve,
        false,
        ["deriveBits"],
      ),
    };
    const sealed = await sealPush(
      "When I grow up, I want to be a watermelon",
      {
        p256dh:
          "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
      { salt: bytes("DGv6ra1nlYgDCS1FRnbzlw"), keyPair, paddedLength: 41 },
    );
    expect(sealed).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("is opened by the phone it is for, and by no other", async () => {
    const { phone, auth, keys } = makePhone();
    const text = JSON.stringify({ title: "Überprüfen 🍉", body: "Approve: demo" });
    const sealed = await sealPush(text, keys);
    expect(open(sealed, phone, auth)).toBe(text);
    const other = makePhone();
    expect(() => open(sealed, other.phone, other.auth)).toThrow();
    expect(() => open(sealed, phone, other.auth)).toThrow();
  });

  it("has one length whatever it says, and refuses what does not fit", async () => {
    const { keys } = makePhone();
    const lengths = await Promise.all(
      ["", "short", "x".repeat(2048)].map(async (text) => (await sealPush(text, keys)).length),
    );
    expect(new Set(lengths)).toEqual(new Set([2868]));
    await expect(sealPush("x".repeat(2049), keys)).rejects.toThrow(SealedPushTooLongError);
  });
});
