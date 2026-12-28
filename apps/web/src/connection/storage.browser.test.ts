import { CredentialStore, DpopConnectionCredential } from "@t3tools/client-runtime/connection";
import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  Persistence,
} from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { vi } from "vite-plus/test";

import { makeThreadProjectionFixture } from "../test-fixtures";
import * as ConnectionStorage from "./storage";

const resultOf = <A>(request: IDBRequest<A>) =>
  new Promise<A>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

it.effect("keeps a new pairing when an older tab tries to pin the environment", () =>
  Effect.gen(function* () {
    const name = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
      Effect.provide(SecureRandom.layerWebCrypto),
    );
    const open = indexedDB.open.bind(indexedDB);
    using redirect = vi
      .spyOn(indexedDB, "open")
      .mockImplementation((database, version) =>
        open(database === "t3code:connection-runtime" ? name : database, version),
      );
    const connectionId = "desk";
    const original = new DpopConnectionCredential({
      accessToken: "first",
      expiresAtEpochMs: 3_600_000,
    });
    const paired = new DpopConnectionCredential({
      ...original,
      accessToken: "second",
      registrationId: "replacement",
    });
    const seed = open(name, 5);
    seed.onupgradeneeded = () => {
      seed.result.createObjectStore("catalog").put(
        JSON.stringify({
          ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
          credentials: [{ connectionId, credential: original }],
        }),
        "document",
      );
    };
    const oldTab = yield* Effect.promise(() => resultOf(seed));
    oldTab.onversionchange = () => oldTab.close();
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => {
        oldTab.close();
        return resultOf(indexedDB.deleteDatabase(name));
      }),
    );
    // The previous writer re-encoded the whole document, omitting fields it didn't recognize.
    const { registrationId: _id, ...fields } = DpopConnectionCredential.fields;
    const legacy = Schema.fromJsonString(
      Schema.Struct({
        ...ConnectionCatalogDocument.fields,
        credentials: Schema.Array(
          Schema.Struct({ connectionId: Schema.String, credential: Schema.Struct(fields) }),
        ),
      }),
    );
    const pin = async () => {
      const db = await resultOf(open(name, 5));
      try {
        const raw: unknown = await resultOf(
          db.transaction("catalog").objectStore("catalog").get("document"),
        );
        const catalog = Schema.decodeUnknownSync(legacy)(raw);
        const pinned = Schema.encodeSync(legacy)({
          ...catalog,
          pinnedEnvironmentIds: [EnvironmentId.make("desk")],
        });
        await resultOf(
          db.transaction("catalog", "readwrite").objectStore("catalog").put(pinned, "document"),
        );
      } finally {
        db.close();
      }
    };
    const read = CredentialStore.ConnectionCredentialStore.use((store) => store.get(connectionId));
    const next = new DpopConnectionCredential({ ...paired, registrationId: "next" });
    yield* Effect.gen(function* () {
      expect(yield* read).toEqual(Option.some(original));
      yield* (yield* CredentialStore.ConnectionCredentialStore).put(connectionId, paired);
      const failure = yield* Effect.promise(() => pin().catch((error: unknown) => error));
      expect(yield* read).toEqual(Option.some(paired));
      expect(failure).toMatchObject({ name: "VersionError" });
      expect(() => oldTab.transaction("catalog")).toThrow();
      yield* CredentialStore.ConnectionCredentialStore.use((store) =>
        store.put(connectionId, next),
      ).pipe(Effect.provide(Layer.fresh(ConnectionStorage.layer)));
      expect(yield* read).toEqual(Option.some(next));
    }).pipe(Effect.provide(ConnectionStorage.layer));
    yield* Persistence.ConnectionRegistrationStore.use((store) =>
      store.setPinned(EnvironmentId.make("desk"), true),
    ).pipe(Effect.provide(ConnectionStorage.layer));
    expect(yield* read.pipe(Effect.provide(ConnectionStorage.layer))).toEqual(Option.some(next));
    expect(redirect).toHaveBeenCalled();
  }).pipe(Effect.scoped),
);

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("IndexedDB thread cache", () => {
  it.effect("a background save fills a missing copy and replaces only an older one", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-background-save");
      const projection = makeThreadProjectionFixture();
      const sequenceAfter = (snapshotSequence: number, wanted = true) =>
        cache
          .saveThreadIfNewer(environmentId, { snapshotSequence, projection }, () => wanted)
          .pipe(
            Effect.andThen(cache.loadThread(environmentId, projection.thread.id)),
            Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
          );
      expect(yield* sequenceAfter(11, false)).toEqual(Option.none());
      expect(yield* sequenceAfter(11)).toEqual(Option.some(11));
      yield* cache.saveThread(environmentId, { snapshotSequence: 12, projection });
      expect(yield* sequenceAfter(11)).toEqual(Option.some(12));
      expect(yield* sequenceAfter(13)).toEqual(Option.some(13));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("a background save replaces a copy from before the server's backup was restored", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-restored-backup");
      const projection = makeThreadProjectionFixture();
      yield* cache.saveThread(environmentId, {
        snapshotSequence: 500,
        eventLogId: "log-before-restore",
        projection,
      });
      const restored = { snapshotSequence: 100, eventLogId: "log-restored", projection };
      yield* cache.saveThreadIfNewer(environmentId, restored, () => true);
      const saved = yield* cache.loadThread(environmentId, projection.thread.id);
      expect(Option.map(saved, (snapshot) => snapshot.snapshotSequence)).toEqual(Option.some(100));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
