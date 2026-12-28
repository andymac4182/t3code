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
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Testing from "effect/testing";
import { createElement } from "react";
import { vi } from "vite-plus/test";

import { render, stubGlobal } from "../../test/render";
import { randomUUID } from "../lib/utils";
import { makeThreadProjectionFixture } from "../test-fixtures";
import { BrowserCatalogNotice } from "./BrowserCatalogNotice";
import { browserCatalogIssue } from "./browserCatalogIssue";
import * as ConnectionStorage from "./storage";

function requestResult<A>(request: IDBRequest<A>) {
  return new Promise<A>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.addEventListener("blocked", () => reject(new Error("Test database was left open")));
  });
}

// Isolate the catalog and let older builds request their original version. IndexedDB still
// controls the upgrade queue, transactions and version checks.
const isolateCatalog = Effect.gen(function* () {
  const handles = yield* Effect.acquireRelease(
    Effect.sync(() => new DisposableStack()),
    (stack) => Effect.sync(() => stack.dispose()),
  );
  const name = randomUUID();
  const open = indexedDB.open.bind(indexedDB);
  handles.defer(() => {
    browserCatalogIssue.setState(null);
    indexedDB.deleteDatabase(name);
  });
  let nextVersion: number | undefined;
  handles.use(
    vi.spyOn(indexedDB, "open").mockImplementation((key, version) => {
      if (key !== "t3code:connection-runtime") return open(key, version);
      const requested = nextVersion ?? version;
      nextVersion = undefined;
      return open(name, requested);
    }),
  );
  const blocked = Promise.withResolvers<void>();
  handles.defer(
    browserCatalogIssue.subscribe((issue) => {
      if (issue === "blocked") blocked.resolve();
    }),
  );
  return {
    open: (version?: number) => open(name, version),
    openNextAt: (version: number) => {
      nextVersion = version;
    },
    blocked: Effect.promise(() => blocked.promise),
    handles,
  };
});

const openLegacyCatalog = Effect.gen(function* () {
  const { handles, open, blocked } = yield* isolateCatalog;
  const seed = open(5);
  seed.onupgradeneeded = () => {
    seed.result.createObjectStore("catalog");
    seed.result.createObjectStore("thread").put("cached", "thread");
  };
  const old = yield* Effect.promise(() => requestResult(seed));
  handles.defer(() => old.close());
  const pair = { connectionId: "one", environmentId: "server", label: "Server" };
  const catalog = {
    schemaVersion: 1,
    targets: [{ _tag: "BearerConnectionTarget", ...pair }],
    profiles: [
      {
        _tag: "BearerConnectionProfile",
        ...pair,
        httpBaseUrl: "https://example.test",
        wsBaseUrl: "wss://example.test",
      },
    ],
    credentials: [
      {
        connectionId: pair.connectionId,
        credential: {
          _tag: "DpopConnectionCredential",
          accessToken: "fixture",
          expiresAtEpochMs: 100,
          sealedAppKey: "fixture-key",
          registrationId: "pairing-one",
        },
      },
      {
        connectionId: "second",
        credential: {
          _tag: "BearerConnectionCredential",
          token: "fixture",
          registrationId: "pairing-two",
        },
      },
      {
        connectionId: "legacy",
        credential: { _tag: "BearerConnectionCredential", token: "legacy" },
      },
    ],
    remoteDpopTokens: [],
    disabledEnvironmentIds: ["disabled"],
    pinnedEnvironmentIds: [],
  };

  const raw = JSON.stringify(catalog);
  // Start the upgrade while the last v5 write is still in flight.
  old.transaction("catalog", "readwrite").objectStore("catalog").put(raw, "document");
  return { handles, open, blocked, old, raw, catalog };
});

describe("IndexedDB catalog upgrade", () => {
  it.effect("drains v5, keeps pairings through the next save and rejects a stale writer", () =>
    Effect.gen(function* () {
      const { handles, open, blocked, old, raw, catalog } = yield* openLegacyCatalog;
      const targets = yield* Persistence.ConnectionTargetStore;
      const registration = yield* Persistence.ConnectionRegistrationStore;
      const loading = yield* Effect.forkChild(targets.list);
      yield* Effect.raceFirst(blocked, Fiber.join(loading));
      expect(browserCatalogIssue.getState()).toBe("blocked");
      yield* Effect.promise(async () => {
        await using screen = await render(createElement(BrowserCatalogNotice), { router: false });
        expect(screen.getByRole("status").element().textContent).toContain(
          "Close other T3 Code tabs",
        );
      });

      old.close();
      expect(yield* Fiber.join(loading)).toEqual(catalog.targets);
      expect(browserCatalogIssue.getState()).toBeNull();
      const updated = yield* Effect.promise(() => requestResult(open()));
      handles.defer(() => updated.close());
      expect(updated.version).toBe(7);
      const stored = Effect.promise(() =>
        requestResult(updated.transaction("catalog").objectStore("catalog").get("document")),
      );
      const revision = Effect.promise(() =>
        requestResult(updated.transaction("catalog").objectStore("catalog").get("revision")),
      );
      const initial = yield* revision;
      expect(initial).toBeTypeOf("string");
      expect(yield* stored).toBe(raw);
      yield* Effect.promise(async () => {
        expect(
          await requestResult(updated.transaction("thread").objectStore("thread").get("thread")),
        ).toBe("cached");
        await expect(requestResult(open(5))).rejects.toMatchObject({ name: "VersionError" });
      });
      yield* registration.setPinned(EnvironmentId.make("server"), true);
      expect(JSON.parse(yield* stored)).toEqual({ ...catalog, pinnedEnvironmentIds: ["server"] });
      expect(yield* revision).not.toBe(initial);

      // Another tab can replace a pairing under the same connection ID.
      const read = CredentialStore.ConnectionCredentialStore.use((store) => store.get("one"));
      expect(Option.getOrThrow(yield* read).registrationId).toBe("pairing-one");
      const replacement = new DpopConnectionCredential({
        accessToken: "replacement",
        expiresAtEpochMs: 200,
        registrationId: "new-pairing",
      });
      yield* CredentialStore.ConnectionCredentialStore.use((store) =>
        store.put("one", replacement),
      ).pipe(Effect.provide(Layer.fresh(ConnectionStorage.layer)));
      expect(yield* read).toEqual(Option.some(replacement));
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("fences a delayed v6 renewal after another tab replaces the pairing", () =>
    Effect.gen(function* () {
      const { openNextAt } = yield* isolateCatalog;
      const old = yield* CredentialStore.ConnectionCredentialStore;
      const original = new DpopConnectionCredential({
        accessToken: "old",
        expiresAtEpochMs: 100,
        sealedAppKey: "fixture-key",
        registrationId: "first",
      });
      openNextAt(6);
      yield* old.put("desk", original);
      expect(yield* old.get("desk")).toEqual(Option.some(original));
      // v6 saves a renewal without an expected credential, after the exchange finishes.
      const renewed = new DpopConnectionCredential({
        ...original,
        accessToken: "renewed",
        expiresAtEpochMs: 300,
      });
      const delayed = old.put("desk", renewed);
      const replacement = new DpopConnectionCredential({
        ...original,
        accessToken: "replacement",
        expiresAtEpochMs: 200,
        registrationId: "second",
      });
      yield* Effect.gen(function* () {
        const current = yield* CredentialStore.ConnectionCredentialStore;
        expect(yield* current.get("desk")).toEqual(Option.some(original));
        yield* current.put("desk", replacement);
      }).pipe(Effect.provide(Layer.fresh(ConnectionStorage.layer)));

      openNextAt(6);
      const failure = yield* Effect.flip(delayed);
      expect(failure._tag).toBe("ConnectionTransientError");
      expect(browserCatalogIssue.getState()).toBe("outdated");
      const saved = yield* CredentialStore.ConnectionCredentialStore.use((store) =>
        store.get("desk"),
      ).pipe(Effect.provide(Layer.fresh(ConnectionStorage.layer)));
      expect(saved).toEqual(Option.some(replacement));
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("a blocked upgrade times out visibly and a fresh startup still reads the pairing", () =>
    Effect.gen(function* () {
      const { old, blocked, catalog, raw, handles, open } = yield* openLegacyCatalog;
      const startup = Persistence.ConnectionTargetStore.pipe(
        Effect.flatMap((store) => store.list),
        Effect.provide(ConnectionStorage.layer),
      );
      const waiting = yield* Effect.forkChild(Effect.flip(startup));
      yield* Effect.raceFirst(blocked, Fiber.join(waiting));
      yield* Testing.TestClock.adjust("10 seconds");
      expect((yield* Fiber.join(waiting)).operation).toBe("list-targets");
      yield* Effect.promise(async () => {
        await using screen = await render(createElement(BrowserCatalogNotice), { router: false });
        expect(screen.getByRole("alert").element().textContent).toContain("reload this tab");
        expect(screen.getByRole("button", { name: "Reload" }).element()).toBeEnabled();
      });
      old.close();
      // The next open queues behind the timed-out upgrade. It must not inherit a leaked handle.
      expect(yield* startup).toEqual(catalog.targets);
      expect(browserCatalogIssue.getState()).toBeNull();
      const reopened = yield* Effect.promise(() => requestResult(open()));
      handles.defer(() => reopened.close());
      expect(
        yield* Effect.promise(() =>
          requestResult(reopened.transaction("catalog").objectStore("catalog").get("document")),
        ),
      ).toBe(raw);
    }),
  );

  it.effect("releases v7 for a newer tab and cannot overwrite its saved connections", () =>
    Effect.gen(function* () {
      const { handles, open } = yield* isolateCatalog;
      const targets = yield* Persistence.ConnectionTargetStore;
      const registration = yield* Persistence.ConnectionRegistrationStore;
      expect(yield* targets.list).toEqual([]);

      const next = open(8);
      next.onupgradeneeded = () =>
        next.transaction!.objectStore("catalog").put("newer format", "document");
      const newer = yield* Effect.promise(() => requestResult(next));
      handles.defer(() => newer.close());
      expect(browserCatalogIssue.getState()).toBe("outdated");
      const failure = yield* Effect.flip(
        registration.setPinned(EnvironmentId.make("server"), true),
      );
      expect(failure.operation).toBe("set-connection-pinned");
      yield* Effect.promise(async () => {
        const raw = await requestResult(
          newer.transaction("catalog").objectStore("catalog").get("document"),
        );
        expect(raw).toBe("newer format");
        await using screen = await render(createElement(BrowserCatalogNotice), { router: false });
        expect(screen.getByRole("alert").element().textContent).toContain("out of date");
        expect(screen.getByRole("button", { name: "Reload" }).element()).toBeEnabled();
      });
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

it.effect("keeps a new pairing when an older tab tries to pin the environment", () =>
  Effect.gen(function* () {
    const { handles, open } = yield* isolateCatalog;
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
    const seed = open(5);
    seed.onupgradeneeded = () => {
      seed.result.createObjectStore("catalog").put(
        JSON.stringify({
          ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
          credentials: [{ connectionId, credential: original }],
        }),
        "document",
      );
    };
    const oldTab = yield* Effect.promise(() => requestResult(seed));
    oldTab.onversionchange = () => oldTab.close();
    handles.defer(() => oldTab.close());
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
      const db = await requestResult(open(5));
      try {
        const raw: unknown = await requestResult(
          db.transaction("catalog").objectStore("catalog").get("document"),
        );
        const catalog = Schema.decodeUnknownSync(legacy)(raw);
        const pinned = Schema.encodeSync(legacy)({
          ...catalog,
          pinnedEnvironmentIds: [EnvironmentId.make("desk")],
        });
        await requestResult(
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
  }).pipe(Effect.scoped),
);

describe("IndexedDB query cache", () => {
  it.effect.each([5, 6])("reopens a desktop v%i cache in place", (version) =>
    Effect.gen(function* () {
      const { handles, open, openNextAt } = yield* isolateCatalog;
      const id = EnvironmentId.make("desk");
      openNextAt(version);
      yield* Effect.gen(function* () {
        const store = (yield* EnvironmentQueryStore)!;
        yield* store.save(id, "pr", "offline");
      }).pipe(Effect.provide(ConnectionStorage.layer));

      handles.use(stubGlobal("desktopBridge", {}));
      yield* Effect.gen(function* () {
        const store = (yield* EnvironmentQueryStore)!;
        expect(yield* store.load(id, "pr")).toEqual(Option.some("offline"));
        yield* store.save(id, "pr", "updated");
        expect(yield* store.load(id, "pr")).toEqual(Option.some("updated"));
      }).pipe(Effect.provide(Layer.fresh(ConnectionStorage.layer)));
      const reopened = yield* Effect.promise(() => requestResult(open()));
      handles.defer(() => reopened.close());
      expect(reopened.version).toBe(version);
      expect(browserCatalogIssue.getState()).toBeNull();
    }).pipe(Effect.scoped),
  );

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
