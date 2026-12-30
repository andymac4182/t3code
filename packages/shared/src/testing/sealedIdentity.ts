// oxlint-disable effecttsgo/node-builtin-import -- Ephemeral TLS endpoints in Node integration tests.
import * as NodeCrypto from "node:crypto";

import { makeSealedCertificate } from "../sealedCertificate.ts";

export async function makeTestSealedIdentity(role: "host" | "client", commonName?: string) {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    certificate: await makeSealedCertificate(privateKey, role, commonName),
    digest: NodeCrypto.createHash("sha256")
      .update(publicKey.export({ type: "spki", format: "der" }))
      .digest("base64url"),
  };
}
