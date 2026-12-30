// oxlint-disable effecttsgo/node-builtin-import -- Read the actual X.509 certificate as seen by Node TLS.
import * as NodeCrypto from "node:crypto";

import { expect, it } from "@effect/vitest";

import { makeSealedCertificate } from "./sealedCertificate.ts";

it("issues separate TLS identities for a persistent host and a short-lived client", async () => {
  const host = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const client = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const serverCertificate = new NodeCrypto.X509Certificate(
    await makeSealedCertificate(host.privateKey, "host"),
  );
  const clientCertificate = new NodeCrypto.X509Certificate(
    await makeSealedCertificate(client.privateKey, "client"),
  );

  expect(serverCertificate.verify(host.publicKey)).toBe(true);
  expect(serverCertificate.checkPrivateKey(host.privateKey)).toBe(true);
  expect(serverCertificate.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]);
  expect(clientCertificate.verify(client.publicKey)).toBe(true);
  expect(clientCertificate.checkPrivateKey(client.privateKey)).toBe(true);
  expect(clientCertificate.keyUsage).toEqual(["1.3.6.1.5.5.7.3.2"]);
  expect(clientCertificate.checkPrivateKey(host.privateKey)).toBe(false);
  expect(clientCertificate.validToDate.getTime()).toBeLessThan(
    serverCertificate.validToDate.getTime(),
  );
  expect(serverCertificate.ca).toBe(false);
  expect(clientCertificate.ca).toBe(false);
});
