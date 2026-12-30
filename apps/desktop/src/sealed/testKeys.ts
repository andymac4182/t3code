import * as NodeAssert from "node:assert/strict";
import type * as NodeTls from "node:tls";

import { makeTestSealedIdentity } from "@t3tools/shared/testing/sealedIdentity";

export function assertClientCertificateMatchesHello(
  socket: NodeTls.TLSSocket,
  hello: Record<string, unknown>,
): void {
  const certificate = socket.getPeerX509Certificate();
  NodeAssert.ok(certificate, "the sealed TLS server requested a client certificate");
  const publicKey = certificate.publicKey.export({ format: "jwk" });
  NodeAssert.equal(publicKey.kty, "EC");
  NodeAssert.equal(publicKey.crv, "P-256");
  const point = Buffer.concat([
    Buffer.of(4),
    Buffer.from(publicKey.x ?? "", "base64url"),
    Buffer.from(publicKey.y ?? "", "base64url"),
  ]);
  NodeAssert.equal(hello.key, point.toString("base64url"));
}

export const MACHINE = await makeTestSealedIdentity("host");
export const OTHER_MACHINE = await makeTestSealedIdentity("host");
export type TestKey = typeof MACHINE;
