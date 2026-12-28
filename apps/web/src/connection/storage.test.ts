import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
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
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as ConnectionStorage from "./storage";
import { browserCatalogIssue } from "./browserCatalogIssue";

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
  browserCatalogIssue.setState(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConnectionStorage.makeCatalogStore", () => {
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

  it.effect("a pin retries the change against a new pairing, never the encoded document", () =>
    Effect.gen(function* () {
      const paired = JSON.stringify({
        ...emptyCatalog,
        credentials: [
          {
            connectionId: "desk",
            credential: {
              _tag: "BearerConnectionCredential",
              token: "fixture",
              registrationId: "replacement",
            },
          },
        ],
      });
      const environmentId = EnvironmentId.make("desk");
      let raw = encodeCatalog(emptyCatalog);
      let attempts = 0;
      let contended = false;
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.sync(() => raw),
        write: (next, previous) =>
          Effect.sync(() => {
            attempts++;
            // The other tab commits after this tab reads but before it starts its transaction.
            if (attempts === 1) raw = paired;
            if (contended || previous !== raw) return false;
            raw = next;
            return true;
          }),
      });
      yield* store.update((document) => ({ ...document, pinnedEnvironmentIds: [environmentId] }));
      expect(attempts).toBe(2);
      const saved = raw;
      expect(decodeCatalog(saved)).toEqual({
        ...decodeCatalog(paired),
        pinnedEnvironmentIds: [environmentId],
      });

      contended = true;
      const failure = yield* Effect.flip(store.update(() => emptyCatalog));
      expect(failure.detail).toContain("Concurrent catalog updates");
      expect(attempts).toBe(7);
      expect(raw).toBe(saved);
      expect(yield* store.read).toEqual(decodeCatalog(saved));
    }),
  );

  it.effect("a warm read verifies the revision and propagates failed checks", () =>
    Effect.gen(function* () {
      let revision = "first";
      let reads = 0;
      const unavailable = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "Storage closed",
      });
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.sync(() => {
          reads++;
          return {
            raw: encodeCatalog({
              ...emptyCatalog,
              pinnedEnvironmentIds: [EnvironmentId.make(revision)],
            }),
            revision,
          };
        }),
        revision: Effect.suspend(() =>
          revision === "closed" ? Effect.fail(unavailable) : Effect.succeed(revision),
        ),
        write: () => Effect.die("Read only"),
      });
      yield* store.read;
      expect((yield* store.readStored).pinnedEnvironmentIds).toEqual(["first"]);
      expect(reads).toBe(1);
      revision = "replacement";
      expect((yield* store.readStored).pinnedEnvironmentIds).toEqual(["replacement"]);
      expect(reads).toBe(2);
      revision = "closed";
      expect(yield* Effect.flip(store.readStored)).toBe(unavailable);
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
  it.effect("reports unavailable storage without treating it as an empty catalog", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      vi.stubGlobal("indexedDB", {
        open: () => {
          throw new DOMException("Storage disabled", "SecurityError");
        },
      });
      const failure = yield* Persistence.ConnectionTargetStore.use((store) => store.list).pipe(
        Effect.provide(ConnectionStorage.layer),
        Effect.flip,
      );
      expect(failure.operation).toBe("list-targets");
      expect(browserCatalogIssue.getState()).toBe("unavailable");
    }),
  );

  it.effect("keeps bridge-backed catalog saves independent of browser storage", () =>
    Effect.gen(function* () {
      const setConnectionCatalog = vi.fn(async (_raw: string, _claim?: string) => true);
      vi.stubGlobal("window", {
        desktopBridge: {
          getConnectionCatalog: async () => encodeCatalog(emptyCatalog),
          setConnectionCatalog,
        },
      });
      const open = vi.fn();
      vi.stubGlobal("indexedDB", { open });
      const id = EnvironmentId.make("desk");
      yield* Persistence.ConnectionRegistrationStore.use((store) => store.setPinned(id, true)).pipe(
        Effect.provide(ConnectionStorage.layer),
      );
      expect(setConnectionCatalog).toHaveBeenCalledWith(
        encodeCatalog({ ...emptyCatalog, pinnedEnvironmentIds: [id] }),
        undefined,
      );
      expect(open).not.toHaveBeenCalled();
      expect(browserCatalogIssue.getState()).toBeNull();
    }),
  );

  it.effect("bounds a silent upgrade, fails queued reads and closes a late connection", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const close = vi.fn();
      const request = Object.assign(new EventTarget(), { result: { close } });
      const started = Promise.withResolvers<void>();
      const open = vi.fn(() => {
        started.resolve();
        return request;
      });
      vi.stubGlobal("indexedDB", { open });
      yield* Effect.gen(function* () {
        const targets = yield* Persistence.ConnectionTargetStore;
        const pending = yield* Effect.forkChild(
          Effect.all([Effect.flip(targets.list), Effect.flip(targets.listRemoved)], {
            concurrency: 2,
          }),
        );
        yield* Effect.promise(() => started.promise);
        // A frozen tab may not deliver versionchange, so blocked need not have fired.
        yield* TestClock.adjust("10 seconds");
        expect(browserCatalogIssue.getState()).toBe("timeout");
        expect((yield* Fiber.join(pending)).map((error) => error.operation)).toEqual([
          "list-targets",
          "list-targets",
        ]);
        expect(open).toHaveBeenCalledTimes(1);
      }).pipe(Effect.provide(ConnectionStorage.layer));
      request.dispatchEvent(new Event("blocked"));
      request.dispatchEvent(new Event("success"));
      expect(close).toHaveBeenCalledOnce();
      expect(browserCatalogIssue.getState()).toBe("timeout");
    }),
  );

  it.effect("interrupting a blocked open clears the notice and cancels a late upgrade", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const abort = vi.fn();
      const request = Object.assign(new EventTarget(), { transaction: { abort } });
      const started = Promise.withResolvers<void>();
      vi.stubGlobal("indexedDB", {
        open: () => {
          started.resolve();
          return request;
        },
      });
      const pending = yield* Effect.forkChild(
        Effect.gen(function* () {
          return yield* (yield* Persistence.ConnectionTargetStore).list;
        }).pipe(Effect.provide(ConnectionStorage.layer)),
      );
      yield* Effect.promise(() => started.promise);
      request.dispatchEvent(new Event("blocked"));
      expect(browserCatalogIssue.getState()).toBe("blocked");
      yield* Fiber.interrupt(pending);
      expect(browserCatalogIssue.getState()).toBeNull();
      request.dispatchEvent(new Event("upgradeneeded"));
      expect(abort).toHaveBeenCalledOnce();
      request.dispatchEvent(new Event("error"));
      yield* TestClock.adjust("10 seconds");
      expect(browserCatalogIssue.getState()).toBeNull();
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
