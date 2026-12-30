/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { expect, vi } from "vite-plus/test";
import { assert, describe, it } from "@effect/vitest";
import {
  decodeConnectServerRecords,
  encodeConnectServerRecords,
  ManagedRelay,
} from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as Dpop from "./dpop";
import * as ManagedRelayLayer from "./managedRelayLayer";

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  getRandomBytes: (byteCount: number) => new Uint8Array(NodeCrypto.randomBytes(byteCount)),
  getRandomBytesAsync: (byteCount: number) =>
    Promise.resolve(new Uint8Array(NodeCrypto.randomBytes(byteCount))),
  digest: (algorithm: string, data: Uint8Array) =>
    Promise.resolve(new Uint8Array(NodeCrypto.createHash(algorithm).update(data).digest()).buffer),
}));

const secureStore = new Map<string, string>();
let failNextRead = false;
vi.mock("expo", async () => {
  const { createNodeDpopKeysModule } = await import("./dpop.testing");
  const dpopKeys = createNodeDpopKeysModule();
  return { requireNativeModule: () => dpopKeys };
});

vi.mock("../../lib/managedAppConfig", () => ({
  readDeviceEnrollmentToken: () => null,
  managedConnectServerUrl: "https://work.example.test",
}));
vi.mock("../../lib/protectedData", () => ({ isProtectedDataAvailableSync: () => true }));
vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItem: (key: string) => secureStore.get(key) ?? null,
  getItemAsync: (key: string) => {
    if (failNextRead) {
      failNextRead = false;
      return Promise.reject(new Error("keychain locked"));
    }
    return Promise.resolve(secureStore.get(key) ?? null);
  },
  setItemAsync: (key: string, value: string) => {
    secureStore.set(key, value);
    return Promise.resolve();
  },
  deleteItemAsync: (key: string) => {
    secureStore.delete(key);
    return Promise.resolve();
  },
}));

describe("managed relay DPoP signer", () => {
  it.effect("loads the proof key again after a failed read", () =>
    Effect.gen(function* () {
      const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
      failNextRead = true;
      yield* Effect.flip(signer.thumbprint);

      const thumbprint = yield* signer.thumbprint;
      assert.equal(yield* signer.thumbprint, thumbprint);
    }).pipe(
      Effect.provide(
        ManagedRelayLayer.layer("https://relay.example.test").pipe(
          Layer.provide(Layer.mergeAll(FetchHttpClient.layer, Dpop.layer)),
        ),
      ),
    ),
  );
});

it("keeps other accounts saved but inactive while device management selects one server", async () => {
  const record = (url: string) => ({
    server: {
      name: "Connect",
      url,
      authorizationEndpoint: url + "/authorize",
      tokenEndpoint: url + "/token",
      revocationEndpoint: url + "/revoke",
      pushNotifications: false,
    },
    account: {
      subject: "same-user",
      email: null,
      grant: { accessToken: "test", refreshToken: "test", expiresAtMillis: 100 },
    },
  });
  const own = record("https://personal.example.test");
  const work = record("https://work.example.test");
  const key = "t3code.cloud.connect-server";
  const initial = encodeConnectServerRecords([work, own]);
  assert.isNotNull(initial);
  secureStore.set(key, initial);
  const saved = () => decodeConnectServerRecords(secureStore.get(key) ?? "");
  const { launchConnectServerRecords, saveConnectServerRecords } =
    await import("./connectServerRecord");
  assert.deepEqual(launchConnectServerRecords, [work]);
  const signedOut = { server: work.server, account: null };
  failNextRead = true;
  await expect(saveConnectServerRecords([signedOut])).rejects.toThrow("keychain locked");
  assert.deepEqual(saved(), [work, own]);
  await saveConnectServerRecords([signedOut]);
  assert.deepEqual(saved(), [signedOut, own]);
  await expect(saveConnectServerRecords([own])).rejects.toThrow("cannot save");
  assert.deepEqual(saved(), [signedOut, own]);
  await saveConnectServerRecords([]);
  assert.deepEqual(saved(), [own]);
});
