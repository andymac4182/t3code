// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Node TLS identities and X.509 validity dates.
import * as NodeCrypto from "node:crypto";

import * as Asn1js from "asn1js";
import * as PkiJS from "pkijs";

const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";
const CLIENT_AUTH = "1.3.6.1.5.5.7.3.2";
const DAY_MS = 24 * 60 * 60 * 1_000;

function pem(label: string, bytes: ArrayBuffer): string {
  const encoded = Buffer.from(bytes).toString("base64");
  const lines = encoded.match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`;
}

/**
 * The host persists its certificate with the machine identity. A client presents a
 * short-lived certificate with the same public key it proves in the session hello.
 */
export async function makeSealedCertificate(
  privateKey: NodeCrypto.KeyObject,
  role: "host" | "client",
  commonName = `T3 Code sealed ${role}`,
): Promise<string> {
  const privateKeyDer = privateKey.export({ type: "pkcs8", format: "der" });
  const publicKeyDer = NodeCrypto.createPublicKey(privateKey).export({
    type: "spki",
    format: "der",
  });
  const webCrypto = globalThis.crypto;
  // PKIjs and Node ship different WebCrypto type definitions for the same runtime API.
  const engine = new PkiJS.CryptoEngine({
    name: "node",
    crypto: webCrypto,
  }) as unknown as NonNullable<ReturnType<typeof PkiJS.getCrypto>>;
  const signingKey = await webCrypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(privateKeyDer).buffer,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const publicKey = await webCrypto.subtle.importKey(
    "spki",
    Uint8Array.from(publicKeyDer).buffer,
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"],
  );

  const name = new PkiJS.RelativeDistinguishedNames({
    typesAndValues: [
      new PkiJS.AttributeTypeAndValue({
        type: "2.5.4.3",
        value: new Asn1js.Utf8String({ value: commonName }),
      }),
    ],
  });
  const certificate = new PkiJS.Certificate();
  certificate.version = 2;
  certificate.serialNumber = new Asn1js.Integer({ value: NodeCrypto.randomInt(1, 2 ** 31) });
  certificate.issuer = name;
  certificate.subject = name;
  const now = new Date();
  if (role === "host") {
    certificate.notBefore.value = new Date(now.getTime() - 5 * 60_000);
    const expires = new Date(now);
    expires.setUTCFullYear(expires.getUTCFullYear() + 10);
    certificate.notAfter.value = expires;
  } else {
    certificate.notBefore.value = new Date(now.getTime() - DAY_MS);
    certificate.notAfter.value = new Date(now.getTime() + DAY_MS);
  }
  certificate.extensions = [
    new PkiJS.Extension({
      extnID: "2.5.29.19",
      critical: true,
      extnValue: new PkiJS.BasicConstraints({ cA: false }).toSchema().toBER(false),
    }),
    new PkiJS.Extension({
      extnID: "2.5.29.37",
      extnValue: new PkiJS.ExtKeyUsage({
        keyPurposes: [role === "host" ? SERVER_AUTH : CLIENT_AUTH],
      })
        .toSchema()
        .toBER(false),
    }),
  ];
  await certificate.subjectPublicKeyInfo.importKey(publicKey, engine);
  await certificate.sign(signingKey, "SHA-256", engine);
  return pem("CERTIFICATE", certificate.toSchema(true).toBER(false));
}
