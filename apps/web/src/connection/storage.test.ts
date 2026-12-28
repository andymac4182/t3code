import {
  BearerConnectionProfile,
  ConnectionTransientError,
  CredentialStore,
  DpopConnectionCredential,
  PrimaryConnectionTarget,
  sealedConnectionId,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ConnectionCatalogDocument, Persistence } from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterEach, vi } from "vite-plus/test";

import * as ConnectionStorage from "./storage";

const emptyCatalog = {
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
  pinnedEnvironmentIds: [],
} as const;
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(ConnectionCatalogDocument));
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConnectionStorage.makeCatalogStore", () => {
  const environmentId = EnvironmentId.make("desk");
  const machine = { hostname: "desk.example.test", key: "original" };
  const connectionId = sealedConnectionId(environmentId, machine);
  const expired = new DpopConnectionCredential({
    accessToken: "expired",
    expiresAtEpochMs: 0,
    sealedAppKey: "app",
  });
  const refreshed = new DpopConnectionCredential({
    ...expired,
    accessToken: "refreshed",
    expiresAtEpochMs: 3_600_000,
  });
  const relinked = new DpopConnectionCredential({
    ...refreshed,
    accessToken: "relinked",
    sealedAppKey: "other",
  });
  const withCredential = (credential: DpopConnectionCredential, key = machine.key) => ({
    ...emptyCatalog,
    profiles: [
      new BearerConnectionProfile({
        connectionId,
        environmentId,
        label: "Desk",
        httpBaseUrl: "https://sealed.invalid",
        wsBaseUrl: "wss://sealed.invalid",
        sealed: { ...machine, key },
      }),
    ],
    credentials: [{ connectionId, credential }],
  });
  const renewal = { credential: expired, sealedMachineKey: machine.key };

  it.effect(
    "checks every warm credential against storage and reloads only a changed revision",
    () =>
      Effect.gen(function* () {
        let revision = "first";
        let raw = encodeCatalog(withCredential(refreshed));
        let reads = 0;
        let checks = 0;
        const unavailable = new ConnectionTransientError({
          reason: "remote-unavailable",
          detail: "Storage closed",
        });
        const store = yield* ConnectionStorage.makeCatalogStore({
          read: Effect.sync(() => {
            reads++;
            return { raw, revision };
          }),
          revision: Effect.suspend(() => {
            checks++;
            return revision === "closed" ? Effect.fail(unavailable) : Effect.succeed(revision);
          }),
          write: () => Effect.die("Read only"),
        });
        const read = store.credentials.get(connectionId, machine.key);
        expect(yield* read).toEqual(Option.some(refreshed));
        const batch = Effect.all(
          Array.from({ length: 12 }, () => read),
          { concurrency: 12 },
        );
        expect(yield* batch).toEqual(Array(12).fill(Option.some(refreshed)));
        expect([checks, reads]).toEqual([12, 1]);
        revision = "replacement";
        const replacement = new DpopConnectionCredential({ ...refreshed, registrationId: "new" });
        raw = encodeCatalog(withCredential(replacement));
        expect(yield* batch).toEqual(Array(12).fill(Option.some(replacement)));
        expect([checks, reads]).toEqual([24, 2]);
        revision = "closed";
        expect(yield* Effect.flip(read)).toBe(unavailable);
      }),
  );

  it.effect("keeps another tab's relink or removal between a renewal read and commit", () =>
    Effect.gen(function* () {
      const pairedAgain = new DpopConnectionCredential({
        ...refreshed,
        registrationId: "new-pairing",
      });
      for (const replacement of [
        withCredential(relinked),
        emptyCatalog,
        withCredential(pairedAgain),
      ]) {
        let stored = encodeCatalog(withCredential(expired));
        const read = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const backend = {
          read: Effect.sync(() => stored),
          write: (raw: string, previous: string | null) =>
            Effect.sync(() => {
              if (previous !== stored) return false;
              stored = raw;
              return true;
            }),
        };
        const first = yield* ConnectionStorage.makeCatalogStore({
          ...backend,
          read: backend.read.pipe(
            Effect.tap(() => Deferred.succeed(read, undefined)),
            Effect.tap(() => Deferred.await(resume)),
          ),
        });
        const second = yield* ConnectionStorage.makeCatalogStore(backend);
        const pending = yield* first.credentials
          .put(connectionId, refreshed, renewal)
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(read);
        yield* second.update(() => replacement);
        yield* Deferred.succeed(resume, undefined);
        expect((yield* Fiber.join(pending))._tag).toBe("Failure");
        const restarted = yield* ConnectionStorage.makeCatalogStore(backend);
        expect(yield* restarted.read).toEqual(replacement);
        expect(yield* first.read).toEqual(replacement);
      }
    }),
  );

  it.effect("holds the catalog lock until a canceled desktop save finishes", () =>
    Effect.gen(function* () {
      let stored = encodeCatalog(withCredential(expired));
      const renewalRaw = encodeCatalog(withCredential(refreshed));
      const dispatched = Promise.withResolvers<void>();
      const completed = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const writes: string[] = [];
      vi.stubGlobal("window", {
        desktopBridge: {
          getConnectionCatalog: async () => stored,
          setConnectionCatalog: async (raw: string) => {
            if (raw === renewalRaw) {
              dispatched.resolve();
              await finish.promise;
            }
            writes.push(raw);
            stored = raw;
            if (raw === renewalRaw) completed.resolve();
            return true;
          },
        },
      });
      const overlap = Effect.gen(function* () {
        const credentials = yield* CredentialStore.ConnectionCredentialStore;
        const pending = yield* credentials
          .put(connectionId, refreshed, renewal)
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => dispatched.promise);
        const cancel = yield* Fiber.interrupt(pending).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const replacement = yield* credentials
          .put(connectionId, relinked)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.yieldNow;
        finish.resolve();
        yield* Effect.promise(() => completed.promise);
        yield* Fiber.join(cancel);
        yield* Fiber.join(replacement);
        expect(yield* credentials.get(connectionId)).toEqual(Option.some(relinked));
      });
      yield* overlap.pipe(Effect.provide(ConnectionStorage.layer));
      expect(writes.map((raw) => decodeCatalog(raw))).toEqual([
        withCredential(refreshed),
        withCredential(relinked),
      ]);
      expect(decodeCatalog(stored)).toEqual(withCredential(relinked));
    }),
  );

  it.effect("checks a sealed renewal against the stored registration past a window's cache", () =>
    Effect.gen(function* () {
      const saved = encodeCatalog(withCredential(expired));
      let stored = saved;
      const writes: string[] = [];
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.sync(() => stored),
        write: (raw) =>
          Effect.sync(() => {
            writes.push(raw);
            stored = raw;
            return true;
          }),
      });
      const renew = store.credentials.put(connectionId, refreshed, renewal);
      for (const replacement of [
        withCredential(expired, "different"),
        withCredential(relinked),
        withCredential(new DpopConnectionCredential({ ...expired, registrationId: "new-pairing" })),
        emptyCatalog,
      ]) {
        stored = saved;
        yield* store.readStored;
        stored = encodeCatalog(replacement);
        expect((yield* Effect.flip(renew)).reason).toBe("authentication");
        expect(writes).toHaveLength(0);
        expect(yield* store.read).toEqual(replacement);
      }
      const winner = new DpopConnectionCredential({ ...refreshed, accessToken: "another-tab" });
      stored = encodeCatalog(withCredential(winner));
      expect(yield* store.credentials.get(connectionId, machine.key)).toEqual(Option.some(winner));
      expect(yield* renew).toEqual(winner);
      expect(writes).toHaveLength(0);
      stored = saved;
      yield* renew;
      expect(writes).toHaveLength(1);
      expect(yield* store.credentials.get(connectionId, machine.key)).toEqual(
        Option.some(refreshed),
      );
      expect(yield* store.credentials.get(connectionId, "different")).toEqual(Option.none());
    }),
  );

  it.effect("quarantines malformed catalogs and starts from an empty document", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const quarantined: string[] = [];
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed("{not-json"),
        write: (raw) =>
          Effect.sync(() => {
            writes.push(raw);
            return true;
          }),
        quarantine: (raw) => Effect.sync(() => quarantined.push(raw)),
      });

      expect(yield* store.read).toEqual(emptyCatalog);
      expect(quarantined).toEqual(["{not-json"]);
      expect(writes).toHaveLength(1);
      expect(decodeCatalog(writes[0]!)).toEqual(emptyCatalog);
    }),
  );

  it.effect("does not hide catalog read failures", () =>
    Effect.gen(function* () {
      const failure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "permission denied",
      });
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.fail(failure),
        write: () => Effect.succeed(true),
      });

      expect(yield* Effect.flip(store.read)).toBe(failure);
    }),
  );

  it.effect("a write keeps what another tab stored after this tab last read", () =>
    Effect.gen(function* () {
      let stored = encodeCatalog(emptyCatalog);
      const backend = {
        read: Effect.sync(() => stored),
        write: (raw: string) =>
          Effect.sync(() => {
            stored = raw;
            return true;
          }),
      };
      const first = yield* ConnectionStorage.makeCatalogStore(backend);
      const second = yield* ConnectionStorage.makeCatalogStore(backend);
      yield* second.read;
      const removed = EnvironmentId.make("removed");

      yield* first.update((document) => ({ ...document, removedEnvironmentIds: [removed] }));
      yield* second.update((document) => ({ ...document, disabledEnvironmentIds: [removed] }));

      expect(decodeCatalog(stored)).toMatchObject({
        disabledEnvironmentIds: [removed],
        removedEnvironmentIds: [removed],
      });
      expect((yield* first.read).disabledEnvironmentIds).toEqual([]);
      expect((yield* first.readStored).disabledEnvironmentIds).toEqual([removed]);
    }),
  );
});

describe("IndexedDB connection recovery", () => {
  it.effect(
    "requests a reload without restarting the tab when a newer writer owns the database",
    () =>
      Effect.gen(function* () {
        const reload = vi.fn();
        vi.stubGlobal("window", { location: { reload } });
        const open = vi.fn(() => {
          const request = Object.assign(new EventTarget(), {
            error: new DOMException("Newer database", "VersionError"),
          });
          queueMicrotask(() => request.dispatchEvent(new Event("error")));
          return request;
        });
        vi.stubGlobal("indexedDB", { open });
        const failure = yield* CredentialStore.ConnectionCredentialStore.use((credentials) =>
          credentials.get("desk"),
        ).pipe(Effect.provide(ConnectionStorage.layer), Effect.flip);
        expect(failure).toMatchObject({
          _tag: "ConnectionTransientError",
          detail: expect.stringContaining("Reload or restart"),
        });
        expect(open).toHaveBeenCalledTimes(1);
        expect(reload).not.toHaveBeenCalled();
      }),
  );

  it.effect("reopens after a forced close and finalizes the current connection", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const makeDatabase = () =>
        Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: () => ({
            objectStore: () => ({
              get: () => {
                const request = Object.assign(new EventTarget(), {
                  result: undefined,
                  error: null,
                });
                queueMicrotask(() => request.dispatchEvent(new Event("success")));
                return request;
              },
            }),
          }),
        }) as unknown as IDBDatabase;
      const first = makeDatabase();
      const second = makeDatabase();
      const databases = [first, second];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const environmentId = EnvironmentId.make("env");
        const threadId = ThreadId.make("thread");
        expect(Option.isNone(yield* cache.loadThread(environmentId, threadId))).toBe(true);
        expect(open).toHaveBeenCalledTimes(1);

        first.dispatchEvent(new Event("close"));
        const recovered = yield* Effect.all(
          [cache.loadThread(environmentId, threadId), cache.loadThread(environmentId, threadId)],
          { concurrency: 2 },
        );
        expect(recovered.every(Option.isNone)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).toHaveBeenCalledOnce();
    }),
  );
});

describe("browser GitHub routing permissions", () => {
  it.effect("revokes across runtimes before storage events and resists stale catalog writes", () =>
    Effect.gen(function* () {
      const values = new Map<string, string>();
      const localStorage: Storage = {
        get length() {
          return values.size;
        },
        key: (index) => [...values.keys()][index] ?? null,
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
        removeItem: (key) => {
          values.delete(key);
        },
        clear: () => {
          values.clear();
        },
      };
      const firstBrowser = Object.assign(new EventTarget(), { localStorage });
      const secondBrowser = Object.assign(new EventTarget(), { localStorage });
      const first = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser);
      const second = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(secondBrowser);
      const entry = {
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("first"),
          label: "First",
          httpBaseUrl: "http://localhost:3000",
          wsBaseUrl: "ws://localhost:3000",
        }),
        profile: Option.none(),
        enabled: true,
      };
      const other = {
        ...entry,
        target: new PrimaryConnectionTarget({
          ...entry.target,
          environmentId: EnvironmentId.make("second"),
        }),
      };
      expect(yield* first.get(entry)).toBe("off");
      yield* first.set(entry, "read-write");
      expect(yield* second.get(entry)).toBe("read-write");
      const oldPermissions = Option.getOrThrow(yield* Stream.runHead(first.changes));
      const staleCatalog = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed(
          encodeCatalog({ ...emptyCatalog, githubRoutingPermissions: oldPermissions }),
        ),
        write: () => Effect.succeed(true),
      });
      yield* staleCatalog.read;
      const listening = yield* Deferred.make<void>();
      const revoked = yield* Deferred.make<void>();
      yield* second.changes.pipe(
        Stream.runForEach((permissions) =>
          Deferred.succeed(permissions.length > 0 ? listening : revoked, undefined),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(listening);

      yield* first.set(entry, "off");
      expect(yield* second.get(entry)).toBe("off");
      secondBrowser.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      yield* Deferred.await(revoked);
      yield* second.set(other, "read");
      yield* staleCatalog.update((document) => ({ ...document, accountId: "updated" }));
      expect(yield* second.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      expect(
        yield* ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser).get(entry),
      ).toBe("off");

      yield* first.set(entry, "read-write");
      yield* second.forget(entry.target.environmentId);
      expect(yield* first.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      vi.spyOn(localStorage, "setItem").mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
      expect(yield* first.set(entry, "read-write").pipe(Effect.flip)).toBeInstanceOf(
        ConnectionTransientError,
      );
      expect(yield* second.get(entry)).toBe("off");
    }),
  );
});
