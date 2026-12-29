// oxlint-disable effecttsgo/node-builtin-import -- the digest an app knows a machine by.
// Made for the tests here and used nowhere else.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import type * as NodeTls from "node:tls";

export interface TestKey {
  readonly key: string;
  readonly certificate: string;
  readonly digest: string;
}

const testKey = (key: string, certificate: string): TestKey => ({
  key,
  certificate,
  digest: NodeCrypto.createHash("sha256")
    .update(NodeCrypto.createPublicKey(key).export({ type: "spki", format: "der" }))
    .digest("base64url"),
});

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

export const MACHINE = testKey(
  `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgDVbfQ9g1RkHVQEUs
x1jw/XM/K6d7t0BU43xWpypWznKhRANCAAQAUWeag7gMCNrTU9tGsdOknnPYf66k
2szqf2Hhx3Aja7UNKb9avuNSvjtpAb4YiL3nmHNLBQ/C8yQVr23S3dqB
-----END PRIVATE KEY-----`,
  `-----BEGIN CERTIFICATE-----
MIIBizCCATGgAwIBAgIUYyWZP0YgiKZFA0k7o6XZxzYMPDYwCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPbWFjaGluZS5pbnZhbGlkMCAXDTI2MTIyNjA4NDAzMloYDzIx
MjYxMjAyMDg0MDMyWjAaMRgwFgYDVQQDDA9tYWNoaW5lLmludmFsaWQwWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAAQAUWeag7gMCNrTU9tGsdOknnPYf66k2szqf2Hh
x3Aja7UNKb9avuNSvjtpAb4YiL3nmHNLBQ/C8yQVr23S3dqBo1MwUTAdBgNVHQ4E
FgQUa20PSx7K7Spz7AWWPdiK8mUa4iMwHwYDVR0jBBgwFoAUa20PSx7K7Spz7AWW
PdiK8mUa4iMwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiBgJrYR
AjnNBHMuSgoPxSK6NCyY/gmR5/Wem+f+Q/NxeQIhALaDvqut/ayaCP+m1gYRoMix
Z7Uyzfd3mt3ojM8Y4zUr
-----END CERTIFICATE-----`,
);

export const OTHER_MACHINE = testKey(
  `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg70aQU/m5ku93oeJI
1ksNuccRULR5faHZUFEhE4AJPtShRANCAAR4fS4W5rBrjgr0DZR2pYJ8h+Sg0nV8
2TerqIgpFD9pCOw5lrQBBaj5fKLiVdjOWje7jmayleKR220O6pmFzI+0
-----END PRIVATE KEY-----`,
  `-----BEGIN CERTIFICATE-----
MIIBizCCATGgAwIBAgIUHWe547ycwmQQbc+pX8q30kJjBU4wCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPbWFjaGluZS5pbnZhbGlkMCAXDTI2MTIyNjIwMzk0NFoYDzIx
MjYxMjAyMjAzOTQ0WjAaMRgwFgYDVQQDDA9tYWNoaW5lLmludmFsaWQwWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAAR4fS4W5rBrjgr0DZR2pYJ8h+Sg0nV82TerqIgp
FD9pCOw5lrQBBaj5fKLiVdjOWje7jmayleKR220O6pmFzI+0o1MwUTAdBgNVHQ4E
FgQUvNFhdDLNEpx8Isv1vmt3T8dIlEQwHwYDVR0jBBgwFoAUvNFhdDLNEpx8Isv1
vmt3T8dIlEQwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiEAxRxm
aN/T853DqRjjBlTT1lDVF6uz1+pYjAIXTcxrWgoCIG9gHX9dwcZtP900Wwaq0jhh
LD3D8J045EKjvDHx97mP
-----END CERTIFICATE-----`,
);
