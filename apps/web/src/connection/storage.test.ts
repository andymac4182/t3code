import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionTransientError,
  CredentialStore,
  DpopConnectionCredential,
  PrimaryConnectionTarget,
  RelayConnectionRegistration,
  RelayConnectionTarget,
  connectionRoutes,
  mergeLearnedRoutes,
  sealedConnectionId,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ConnectionCatalogDocument,
  Persistence,
  registerConnectionInCatalog,
  removeConnectionFromCatalog,
  setRoutesInCatalog,
} from "@t3tools/client-runtime/platform";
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

function sharedCatalog(initial: ConnectionCatalogDocument) {
  let stored = encodeCatalog(initial);
  return (beforeFirstCommit: Effect.Effect<void> = Effect.void) =>
    ConnectionStorage.makeCatalogStore({
      read: Effect.sync(() => stored),
      write: (next, previous) => {
        const before = beforeFirstCommit;
        beforeFirstCommit = Effect.void;
        return Effect.andThen(
          before,
          Effect.sync(() => {
            if (stored !== previous) return false;
            stored = next;
            return true;
          }),
        );
      },
    });
}

afterEach(() => {
  browserCatalogIssue.setState(null);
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

  const address = (connectionId: string) => {
    const target = new BearerConnectionTarget({ connectionId, environmentId, label: "Desk" });
    return new BearerConnectionRegistration({
      target,
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId,
        label: target.label,
        httpBaseUrl: `https://${connectionId}.example.test/`,
        wsBaseUrl: `wss://${connectionId}.example.test/`,
      }),
      credential: new DpopConnectionCredential({ ...refreshed, registrationId: connectionId }),
    });
  };

  it.effect("renames the current routes without losing a pairing or restoring a removal", () =>
    Effect.gen(function* () {
      const a = address("a");
      const b = address("b");
      const open = sharedCatalog(registerConnectionInCatalog(emptyCatalog, a));
      const first = yield* open();
      const second = yield* open();
      expect((yield* first.read).targets).toEqual([a.target]);
      yield* second.update((doc) => registerConnectionInCatalog(doc, b, [b.target, a.target]));
      yield* first.applyServerUpdate(environmentId, { label: "Renamed" });
      const reopened = yield* open();
      const saved = yield* reopened.read;
      expect(saved.targets).toEqual([
        new BearerConnectionTarget({ ...b.target, label: "Renamed" }),
        new BearerConnectionTarget({ ...a.target, label: "Renamed" }),
      ]);
      expect(saved.profiles).toEqual([a.profile, b.profile]);
      expect(saved.credentials.map(({ credential }) => credential.registrationId)).toEqual([
        "a",
        "b",
      ]);

      yield* second.update((doc) => setRoutesInCatalog(doc, environmentId, [b.target]));
      yield* first.applyServerUpdate(environmentId, { label: "Again" });
      const remaining = yield* reopened.readStored;
      expect(remaining.targets).toEqual([
        new BearerConnectionTarget({ ...b.target, label: "Again" }),
      ]);
      expect(remaining.profiles).toEqual([b.profile]);
      expect(remaining.credentials.map((item) => item.connectionId)).toEqual(["b"]);
      yield* second.update((doc) => removeConnectionFromCatalog(doc, environmentId));
      expect(yield* first.applyServerUpdate(environmentId, { label: "Late" })).toBe(false);
      expect((yield* reopened.readStored).targets).toEqual([]);
    }),
  );

  it.effect.each(["pair", "remove", "sign out"])(
    "cancels a pending relay adoption when another tab commits first (%s)",
    (action) =>
      Effect.gen(function* () {
        const target = new RelayConnectionTarget({ environmentId, label: "Desk" });
        const relay = new RelayConnectionRegistration({ target });
        const direct = address("direct");
        const open = sharedCatalog(emptyCatalog);
        const second = yield* open();
        const first = yield* open(
          Effect.gen(function* () {
            if (action === "sign out") {
              yield* second.registrations.shared.signOut(0);
            } else if (action === "remove") {
              yield* second.registrations.remove(environmentId, { expected: [] });
            } else {
              yield* second.registrations.register(direct, [direct.target], undefined, {
                expected: [],
              });
            }
          }).pipe(Effect.orDie),
        );
        const adopt = first.registrations.register(relay, [target], undefined, {
          expected: [],
          adopt: 0,
        });
        expect(yield* adopt).toBe(false);
        expect(yield* adopt).toBe(false);
        const reopened = yield* open();
        const saved = yield* reopened.read;
        expect(saved.targets).toEqual(action === "pair" ? [direct.target] : []);
        expect(saved.profiles).toEqual(action === "pair" ? [direct.profile] : []);
        expect(saved.credentials.map((value) => value.connectionId)).toEqual(
          action === "pair" ? ["direct"] : [],
        );
        expect(saved.removedEnvironmentIds ?? []).toEqual(
          action === "remove" ? [environmentId] : [],
        );
      }),
  );

  it.effect("fences a stale listing and allows re-adoption after one custom server signs out", () =>
    Effect.gen(function* () {
      const relayUrl = "https://one.example.test";
      const target = new RelayConnectionTarget({ environmentId, label: "Desk", relayUrl });
      const other = new RelayConnectionTarget({
        environmentId: EnvironmentId.make("laptop"),
        label: "Laptop",
        relayUrl: "https://two.example.test",
      });
      const via = address("via");
      const paired = new BearerConnectionRegistration({
        ...via,
        profile: new BearerConnectionProfile({
          ...via.profile,
          pairedOver: "t3-connect",
          pairedRelayUrl: relayUrl,
        }),
      });
      const open = sharedCatalog(
        registerConnectionInCatalog({ ...emptyCatalog, targets: [target, other] }, paired, [
          target,
          paired.target,
        ]),
      );
      const active = yield* open();
      const stale = yield* open();
      const registration = new RelayConnectionRegistration({ target });
      const { generation, affected } = yield* active.registrations.shared.signOut(0, relayUrl);
      expect(affected).toEqual([environmentId]);
      const persisted = yield* stale.readStored;
      expect(persisted.targets).toEqual([other]);
      expect(persisted.credentials).toEqual([]);
      expect(
        yield* stale.registrations.register(registration, [target], undefined, {
          expected: [],
          adopt: 0,
        }),
      ).toBe(false);
      expect(
        yield* active.registrations.register(registration, [target], undefined, {
          expected: [],
          adopt: generation,
        }),
      ).toBe(true);
      expect((yield* (yield* open()).read).targets).toEqual([other, target]);
    }),
  );

  it.effect("keeps independent routes when a concurrent pairing changes sign-out", () =>
    Effect.gen(function* () {
      const relay = new RelayConnectionTarget({ environmentId, label: "Desk" });
      const manual = address("manual");
      const via = address("via");
      const linked = new BearerConnectionRegistration({
        ...via,
        profile: new BearerConnectionProfile({ ...via.profile, pairedOver: "t3-connect" }),
      });
      const open = sharedCatalog({
        ...emptyCatalog,
        targets: [relay],
        disabledEnvironmentIds: [environmentId],
        pinnedEnvironmentIds: [environmentId],
      });
      const second = yield* open();
      const first = yield* open(
        second
          .update((doc) =>
            registerConnectionInCatalog(
              registerConnectionInCatalog(doc, linked, [linked.target, relay]),
              manual,
              [manual.target, linked.target, relay],
            ),
          )
          .pipe(Effect.orDie),
      );
      expect(yield* first.registrations.shared.signOut(0)).toEqual({
        generation: 1,
        affected: [environmentId],
      });
      const reopened = yield* open();
      const saved = yield* reopened.read;
      expect(saved.targets).toEqual([manual.target]);
      expect(saved.profiles).toEqual([manual.profile]);
      expect(saved.credentials.map((v) => v.credential.registrationId)).toEqual(["manual"]);
      expect(saved.pinnedEnvironmentIds).toEqual([environmentId]);
      expect(saved.disabledEnvironmentIds).toEqual([environmentId]);
      expect(saved.removedEnvironmentIds ?? []).toEqual([]);
    }),
  );

  it.effect("keeps the preferred route when stale edits and removal are rejected", () =>
    Effect.gen(function* () {
      const a = address("a");
      const b = address("b");
      const open = sharedCatalog({
        ...registerConnectionInCatalog(emptyCatalog, a),
        lastConnectedRoutes: [{ environmentId, routeId: "a" }],
      });
      const first = yield* open();
      const second = yield* open();
      const expected = connectionRoutes((yield* first.registrations.shared.entry(environmentId))!);
      yield* second.registrations.register(b, [b.target, a.target], undefined, { expected });
      const stale = first.registrations;
      expect(yield* stale.register(a, [a.target], undefined, { expected })).toBe(false);
      yield* Effect.flip(stale.setRoutes(environmentId, [a.target], { expected, reorder: true }));
      yield* Effect.flip(stale.remove(environmentId, { expected }));
      const reopened = yield* open();
      const saved = yield* reopened.read;
      expect(saved.targets).toEqual([b.target, a.target]);
      expect(saved.credentials.map((value) => value.connectionId)).toEqual(["a", "b"]);
      expect(saved.lastConnectedRoutes).toEqual([{ environmentId, routeId: "a" }]);
    }),
  );

  it.effect("accepts the same learned LAN route committed by a competing tab", () =>
    Effect.gen(function* () {
      const target = new RelayConnectionTarget({ environmentId, label: "Desk" });
      const relay = { target, profile: Option.none() };
      const report = () => ({
        expected: [relay],
        routes: mergeLearnedRoutes({
          entry: { ...relay, enabled: true },
          activeRoute: relay,
          reported: [{ kind: "lan", httpBaseUrl: "https://192.168.1.61:3773" }],
          allowInsecure: false,
        })!,
      });
      const open = sharedCatalog({ ...emptyCatalog, targets: [target] });
      const second = yield* open();
      const first = yield* open(
        second.applyServerUpdate(environmentId, report()).pipe(Effect.asVoid, Effect.orDie),
      );
      const proposed = report();
      expect(yield* first.applyServerUpdate(environmentId, proposed)).toBe(true);
      const winner = yield* first.read;
      expect(winner.targets).toEqual(proposed.routes.map((route) => route.target));
      expect(winner.profiles).toEqual([Option.getOrThrow(proposed.routes[0]!.profile)]);
      expect((yield* second.read).targets).toEqual(winner.targets);

      const edited = new BearerConnectionProfile({
        environmentId,
        connectionId: winner.profiles[0]!.connectionId,
        label: target.label,
        learned: true,
        authorization: "t3-connect",
        httpBaseUrl: "https://other.example.test/",
        wsBaseUrl: "wss://other.example.test/",
      });
      yield* second.update((doc) => ({ ...doc, profiles: [edited] }));
      expect(yield* first.applyServerUpdate(environmentId, report())).toBe(false);
      expect((yield* first.read).profiles).toEqual([edited]);
    }),
  );

  it.effect("checks route membership and profiles again before committing discovery", () =>
    Effect.gen(function* () {
      const a = address("a");
      const b = address("b");
      const initial = registerConnectionInCatalog(emptyCatalog, a);
      const learned = address("learned");
      const profile = new BearerConnectionProfile({ ...learned.profile, learned: true });
      const paired = { target: a.target, profile: Option.some(a.profile) };
      const report = {
        expected: [paired],
        routes: [{ target: learned.target, profile: Option.some(profile) }, paired],
      };
      const open = sharedCatalog(initial);
      const second = yield* open();
      const first = yield* open(
        second
          .update((doc) => registerConnectionInCatalog(doc, b, [a.target, b.target]))
          .pipe(Effect.orDie),
      );
      expect(yield* first.applyServerUpdate(environmentId, report)).toBe(false);
      const reopened = yield* open();
      const saved = yield* reopened.read;
      expect(saved.targets).toEqual([a.target, b.target]);
      expect(saved.profiles).toEqual([a.profile, b.profile]);
      expect(saved.credentials.map((item) => item.connectionId)).toEqual(["a", "b"]);

      const edited = new BearerConnectionProfile({ ...a.profile, network: "tailscale" });
      yield* second.update(() => ({ ...initial, profiles: [edited] }));
      expect(yield* first.applyServerUpdate(environmentId, report)).toBe(false);
      expect((yield* reopened.readStored).profiles).toEqual([edited]);
      yield* second.update(() => initial);
      expect(yield* first.applyServerUpdate(environmentId, report)).toBe(true);
      const updated = yield* reopened.readStored;
      expect(updated.profiles).toEqual([a.profile, profile]);
      expect(updated.targets).toEqual([learned.target, a.target]);
    }),
  );

  it.effect.each([
    { action: "expire", when: "before rejection" },
    { action: "expire", when: "between read and commit" },
    { action: "remove", when: "before rejection" },
    { action: "remove", when: "between read and commit" },
  ] as const)("does not $action another tab's relay renewal saved $when", ({ action, when }) =>
    Effect.gen(function* () {
      const target = new RelayConnectionTarget({ environmentId, label: "Desk" });
      const original = new TokenStore.RemoteDpopAccessToken({
        environmentId,
        label: target.label,
        endpoint: {
          httpBaseUrl: "https://desk.example.test",
          wsBaseUrl: "wss://desk.example.test",
          providerKind: "cloudflare_tunnel",
        },
        accessToken: expired.accessToken,
        expiresAtEpochMs: 100,
        dpopThumbprint: "fixture",
      });
      const replacement = new TokenStore.RemoteDpopAccessToken({
        ...original,
        accessToken: refreshed.accessToken,
        expiresAtEpochMs: 200,
      });
      const open = sharedCatalog({
        ...emptyCatalog,
        targets: [target],
        remoteDpopTokens: [original],
      });
      const second = yield* open();
      const renew = second.remoteTokens.put(replacement).pipe(Effect.orDie);
      const first = yield* open(when === "before rejection" ? Effect.void : renew);
      const read = first.remoteTokens.get(environmentId);
      expect(Option.getOrThrow(yield* read).expiresAtEpochMs).toBe(100);
      if (when === "before rejection") yield* renew;

      const reject = first.remoteTokens.rejectIfCurrent!;
      expect(yield* reject(environmentId, original.accessToken, action)).toBe(false);
      expect(Option.getOrThrow(yield* read).expiresAtEpochMs).toBe(200);
      const reopened = yield* open();
      const saved = yield* reopened.remoteTokens.get(environmentId);
      expect(Option.getOrThrow(saved).expiresAtEpochMs).toBe(200);
      expect(yield* reject(environmentId, replacement.accessToken, action)).toBe(true);
      const tokens = (yield* reopened.readStored).remoteDpopTokens;
      if (action === "expire") {
        expect(tokens).toEqual([{ ...replacement, expiresAtEpochMs: 0 }]);
        expect(yield* reject(environmentId, replacement.accessToken, action)).toBe(false);
      } else {
        expect(tokens).toHaveLength(0);
      }
    }),
  );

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
        expect(decodeCatalog(stored)).toEqual(withCredential(relinked));
        expect(yield* credentials.get(connectionId, machine.key)).toEqual(Option.some(relinked));

        // A different window replaces the machine while this renderer still has a warm catalog.
        stored = encodeCatalog(withCredential(relinked, "different"));
        expect(yield* credentials.get(connectionId, machine.key)).toEqual(Option.none());
        const stale = credentials.put(connectionId, refreshed, {
          credential: relinked,
          sealedMachineKey: machine.key,
        });
        expect((yield* Effect.flip(stale)).reason).toBe("authentication");
      });
      yield* overlap.pipe(Effect.provide(ConnectionStorage.layer));
      expect(writes.map((raw) => decodeCatalog(raw))).toEqual([
        withCredential(refreshed),
        withCredential(relinked),
      ]);
      expect(decodeCatalog(stored)).toEqual(withCredential(relinked, "different"));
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
        expect(browserCatalogIssue.getState()).toBe("outdated");
        expect(reload).not.toHaveBeenCalled();
      }),
  );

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
