import * as NodeServices from "@effect/platform-node/NodeServices";
import { beforeEach, expect, it } from "@effect/vitest";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  DpopConnectionCredential,
} from "@t3tools/client-runtime/connection";
import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SealedMachine } from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";

import { DesktopConnectionCatalogStore } from "../app/DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { getConnectionCatalog, setConnectionCatalog } from "../ipc/methods/connectionCatalog.ts";
import { openSealedMachine } from "../ipc/methods/sealedMachine.ts";
import { MachineLists } from "./machineLists.ts";
import * as SealedMachines from "./SealedMachines.ts";
import { readKeptAddresses } from "./sealedAddresses.ts";
import { SealedConnectionError } from "./sealedConnection.ts";
import type { openSealedGateway } from "./sealedGateway.ts";
import { readTickets } from "./sealedTickets.ts";

const machine = { hostname: "desk.example.test", key: "k".repeat(43) };
const saved = { machine, appKey: "saved" };
const fresh = { ...saved, inviteSecret: "new" };
const accepted = (port: number, appKey = saved.appKey) => ({
  type: "open",
  appKey,
  httpBaseUrl: `http://127.0.0.1:${port}/`,
  wsBaseUrl: `ws://127.0.0.1:${port}/`,
});

const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument));

function catalog(appKey: string, target: SealedMachine = machine, enabled = true) {
  const connectionId = "sealed:desk";
  const environmentId = EnvironmentId.make("desk");
  return {
    ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
    profiles: [
      new BearerConnectionProfile({
        connectionId,
        environmentId,
        label: "Desk",
        httpBaseUrl: "https://sealed.invalid/",
        wsBaseUrl: "wss://sealed.invalid/",
        sealed: target,
      }),
    ],
    credentials: [
      {
        connectionId,
        credential: new BearerConnectionCredential({ token: "session", sealedAppKey: appKey }),
      },
    ],
    disabledEnvironmentIds: enabled ? [] : [environmentId],
  };
}

function signed(accessToken: string, registrationId?: string, target: SealedMachine = machine) {
  const document = catalog(saved.appKey, target);
  return {
    ...document,
    credentials: document.credentials.map(({ connectionId }) => ({
      connectionId,
      credential: new DpopConnectionCredential({
        sealedAppKey: saved.appKey,
        accessToken,
        expiresAtEpochMs: accessToken === "original" ? 0 : 3_600_000,
        ...(registrationId === undefined ? {} : { registrationId }),
      }),
    })),
  };
}

const listen = vi.fn<typeof openSealedGateway>();
beforeEach(() => {
  listen.mockReset().mockResolvedValue({ port: 49999, open: async () => {}, close: vi.fn() });
});

function delayed(port: number) {
  const started = Promise.withResolvers<Parameters<typeof openSealedGateway>[0]>();
  const welcome = Promise.withResolvers<void>();
  const close = vi.fn();
  const open = vi.fn(() => welcome.promise);
  listen.mockImplementationOnce(async (options) => ({
    port,
    close,
    open: () => {
      started.resolve(options);
      return open();
    },
  }));
  return { started: Effect.promise(() => started.promise), welcome, open, close };
}

function renderer() {
  const events = new EventTarget();
  const sender = {
    id: 1,
    isDestroyed: () => false,
    on: events.addEventListener.bind(events),
    removeListener: events.removeEventListener.bind(events),
  };
  return {
    event: { sender },
    emit: (name: string) => events.dispatchEvent(new Event(name)),
  };
}

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const start = Effect.gen(function* () {
    const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    const services = yield* Layer.buildWithScope(SealedMachines.layerWith(listen), scope).pipe(
      Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
        path,
        stateDir,
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
      Effect.provideService(HostProcess.Hostname, "Test"),
    );
    return {
      shutdown: Scope.close(scope, Exit.void),
      machines: Context.get(services, SealedMachines.SealedMachines),
    };
  });
  const active = yield* start;
  return {
    ...active,
    keepLegacy: (target: SealedMachine, hints: string[]) =>
      new MachineLists(path.join(stateDir, "sealed-addresses.json"), readKeptAddresses).set(
        `${target.hostname}/${target.key}`,
        hints,
      ),
    restart: active.shutdown.pipe(
      Effect.andThen(start),
      Effect.map((next) => next.machines),
    ),
    stored: (target: SealedMachine = machine) => {
      const id = `${target.hostname}/${target.key}`;
      const addresses = new MachineLists(
        path.join(stateDir, "sealed-addresses.json"),
        readKeptAddresses,
      ).get(id);
      return {
        addresses: addresses && "fromLink" in addresses ? addresses.direct : addresses,
        tickets: new MachineLists(path.join(stateDir, "sealed-tickets.json"), readTickets).get(id),
      };
    },
  };
});

it.effect("shares an invitation while its first welcome is pending", () =>
  Effect.gen(function* () {
    const { machines } = yield* setup;
    const first = delayed(41001);
    const link = { machine, inviteSecret: "same" };
    const a = yield* machines.open(link).pipe(Effect.forkChild({ startImmediately: true }));
    yield* first.started;
    const b = yield* machines.open(link).pipe(Effect.forkChild({ startImmediately: true }));
    first.welcome.resolve();
    const one = yield* Fiber.join(a);
    const two = yield* Fiber.join(b);
    expect(listen).toHaveBeenCalledTimes(1);
    expect(one.type).toBe("open");
    expect(two).toEqual(one);
    expect(first.close).not.toHaveBeenCalled();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a superseded welcome cannot replace the working gateway or its saved state", () =>
  Effect.gen(function* () {
    const { machines, stored } = yield* setup;
    const old = delayed(41001);
    const next = delayed(41002);
    const earlier = yield* machines
      .open({ ...saved, inviteSecret: "old" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    const stale = yield* old.started;
    const latest = yield* machines.open(fresh).pipe(Effect.forkChild({ startImmediately: true }));
    const current = yield* next.started;
    const addresses = ["192.168.1.10:7443"];
    const tickets = ["n".repeat(22)];
    current.addresses.put(addresses);
    current.tickets?.put(tickets);
    next.welcome.resolve();
    expect(yield* Fiber.join(latest)).toEqual(accepted(41002));
    yield* machines.reconcile(catalog(saved.appKey));
    stale.addresses.put(["192.168.1.11:7443"]);
    stale.tickets?.put(["o".repeat(22)]);
    old.welcome.resolve();
    expect((yield* Fiber.join(earlier)).type).toBe("failed");
    expect(yield* machines.open(saved)).toEqual(accepted(41002));
    expect(stored()).toEqual({ addresses, tickets });
    expect(stale.tickets?.take()).toBeUndefined();
    expect(old.close).toHaveBeenCalledTimes(1);
    expect(next.close).not.toHaveBeenCalled();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("close forgets saved state even when an open completes after reopening", () =>
  Effect.gen(function* () {
    const { machines, stored } = yield* setup;
    const old = delayed(41001);
    const earlier = yield* machines.open(fresh).pipe(Effect.forkChild({ startImmediately: true }));
    const stale = yield* old.started;
    yield* machines.close(machine);
    expect(yield* machines.open(saved)).toEqual(accepted(49999));
    stale.addresses.put(["192.168.1.11:7443"]);
    stale.tickets?.put(["o".repeat(22)]);
    old.welcome.resolve();
    expect((yield* Fiber.join(earlier)).type).toBe("failed");
    expect(stored()).toEqual({ addresses: undefined, tickets: undefined });
    expect(yield* machines.open(saved)).toEqual(accepted(49999));
    expect(old.close).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "a rejected saved-key replacement cannot evict the current gateway or publish its hints",
  () =>
    Effect.gen(function* () {
      const { machines, stored } = yield* setup;
      expect(yield* machines.open(saved)).toEqual(accepted(49999));
      const bad = delayed(41001);
      const rejected = yield* machines
        .open({ machine, appKey: "other" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const options = yield* bad.started;
      options.addresses.put(["192.168.1.11:7443"]);
      options.tickets?.put(["o".repeat(22)]);
      bad.welcome.reject(new SealedConnectionError("not-approved"));
      expect(yield* Fiber.join(rejected)).toEqual({ type: "failed", failure: "not-approved" });
      expect(yield* machines.open(saved)).toEqual(accepted(49999));
      expect(listen).toHaveBeenCalledTimes(2);
      expect(stored()).toEqual({ addresses: undefined, tickets: undefined });
      expect(bad.close).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a late listener is closed without starting a handshake after shutdown", () =>
  Effect.gen(function* () {
    const { machines, shutdown } = yield* setup;
    const started = Promise.withResolvers<void>();
    const listenNow = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const open = vi.fn(async () => {});
    listen.mockImplementationOnce(async () => {
      started.resolve();
      await listenNow.promise;
      return { port: 41001, open, close: () => closed.resolve() };
    });
    const pending = yield* machines.open(fresh).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Effect.promise(() => started.promise);
    yield* shutdown;
    listenNow.resolve();
    expect((yield* Fiber.join(pending)).type).toBe("failed");
    yield* Effect.promise(() => closed.promise);
    expect(open).not.toHaveBeenCalled();
    expect((yield* machines.open(saved)).type).toBe("failed");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("an old saved key cannot interrupt an invitation already replacing it", () =>
  Effect.gen(function* () {
    const { machines } = yield* setup;
    const previous = delayed(41001);
    const next = delayed(41002);
    const savedOpen = yield* machines
      .open(saved)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* previous.started;
    const relink = { ...fresh, appKey: "replacement" };
    const link = yield* machines.open(relink).pipe(Effect.forkChild({ startImmediately: true }));
    yield* next.started;
    const retry = yield* machines.open(saved).pipe(Effect.forkChild({ startImmediately: true }));
    next.welcome.resolve();
    expect(yield* Fiber.join(link)).toEqual(accepted(41002, relink.appKey));
    yield* machines.reconcile(catalog(relink.appKey));
    previous.welcome.resolve();
    expect((yield* Fiber.join(retry)).type).toBe("failed");
    expect((yield* Fiber.join(savedOpen)).type).toBe("failed");
    expect(listen).toHaveBeenCalledTimes(2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps the incumbent through the pairing exchange and rejects its key after the save",
  () =>
    Effect.gen(function* () {
      const { machines, stored } = yield* setup;
      const original = encodeCatalog(catalog(saved.appKey));
      let allowSave = false;
      const ipc = Layer.merge(
        Layer.succeed(SealedMachines.SealedMachines, machines),
        Layer.succeed(DesktopConnectionCatalogStore, {
          get: Effect.succeedSome(original),
          set: () => Effect.sync(() => allowSave),
        }),
      );
      const read = getConnectionCatalog.handler(undefined).pipe(Effect.provide(ipc));
      yield* read;
      const current = delayed(41001);
      current.welcome.resolve();
      expect(yield* machines.open(saved)).toEqual(accepted(41001));
      const candidate = delayed(41002);
      const relink = { ...fresh, appKey: "replacement" };
      const pending = yield* machines.open(relink).pipe(Effect.forkChild);
      const options = yield* candidate.started;
      const direct = ["192.168.1.11:7443"];
      options.addresses.put(direct);
      candidate.welcome.resolve();
      expect(yield* Fiber.join(pending)).toEqual(accepted(41002, relink.appKey));
      const write = setConnectionCatalog
        .handler(encodeCatalog(catalog(relink.appKey)))
        .pipe(Effect.provide(ipc));
      expect(yield* write).toBe(false);
      allowSave = true;
      expect(yield* setConnectionCatalog.handler(original).pipe(Effect.provide(ipc))).toBe(true);
      expect(current.close).not.toHaveBeenCalled();
      expect(stored().addresses).toBeUndefined();
      expect(yield* machines.open(saved)).toEqual(accepted(41001));
      expect(candidate.close).not.toHaveBeenCalled();
      expect(yield* write).toBe(true);
      expect(current.close).toHaveBeenCalledTimes(1);
      yield* read;
      expect(stored().addresses).toEqual(direct);
      expect((yield* machines.open(saved)).type).toBe("failed");
      expect(yield* machines.open({ machine, appKey: relink.appKey })).toEqual(
        accepted(41002, relink.appKey),
      );
      expect(listen).toHaveBeenCalledTimes(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["did-navigate", "render-process-gone", "destroyed"])(
  "retires only the document's provisional gateway on %s",
  (eventName) =>
    Effect.gen(function* () {
      const { machines, stored } = yield* setup;
      const window = renderer();
      yield* machines.reconcile(catalog(saved.appKey), true);
      const current = delayed(41001);
      current.welcome.resolve();
      yield* machines.open(saved);
      const candidate = delayed(41002);
      const relink = { ...fresh, appKey: "replacement" };
      const pending = yield* openSealedMachine
        .handler(relink, window.event)
        .pipe(Effect.provideService(SealedMachines.SealedMachines, machines), Effect.forkChild);
      const options = yield* candidate.started;
      if (eventName === "render-process-gone") window.emit(eventName);
      candidate.welcome.resolve();
      const result = yield* Fiber.join(pending);
      if (eventName !== "render-process-gone") {
        expect(result).toEqual(accepted(41002, relink.appKey));
        window.emit("did-navigate-in-page");
        expect(candidate.close).not.toHaveBeenCalled();
        window.emit(eventName);
      }
      expect(candidate.close).toHaveBeenCalledTimes(1);
      expect(current.close).not.toHaveBeenCalled();
      expect(yield* machines.open(saved)).toEqual(accepted(41001));
      expect(options.addresses.put(["192.168.1.12:7443"])).toBe(false);
      expect(stored().addresses).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([true, false])(
  "settles a provisional gateway after a reload during persistence, stored=%s",
  (success) =>
    Effect.gen(function* () {
      const { machines } = yield* setup;
      const window = renderer();
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<boolean>();
      const ipc = Layer.merge(
        Layer.succeed(SealedMachines.SealedMachines, machines),
        Layer.succeed(DesktopConnectionCatalogStore, {
          get: Effect.succeedSome(encodeCatalog(catalog(saved.appKey))),
          set: () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
        }),
      );
      yield* getConnectionCatalog.handler(undefined, window.event).pipe(Effect.provide(ipc));
      const current = delayed(41001);
      current.welcome.resolve();
      yield* machines.open(saved);
      const candidate = delayed(41002);
      candidate.welcome.resolve();
      const relink = { ...fresh, appKey: "replacement" };
      yield* openSealedMachine.handler(relink, window.event).pipe(Effect.provide(ipc));
      const saving = yield* setConnectionCatalog
        .handler(encodeCatalog(catalog(relink.appKey)), window.event)
        .pipe(Effect.provide(ipc), Effect.forkChild);
      yield* Deferred.await(started);
      window.emit("did-navigate");
      expect(candidate.close).not.toHaveBeenCalled();
      yield* Deferred.succeed(finish, success);
      expect(yield* Fiber.join(saving)).toBe(success);
      expect(candidate.close).toHaveBeenCalledTimes(success ? 0 : 1);
      expect(current.close).toHaveBeenCalledTimes(success ? 1 : 0);
      const appKey = success ? relink.appKey : saved.appKey;
      expect(yield* machines.open({ machine, appKey })).toEqual(
        accepted(success ? 41002 : 41001, appKey),
      );
      expect(listen).toHaveBeenCalledTimes(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "checks the saved file on every warm read and drops a renderer's snapshot on reload",
  () =>
    Effect.gen(function* () {
      const { machines } = yield* setup;
      const window = renderer();
      let stored = encodeCatalog(signed("original", "first"));
      let file: string | undefined = "first-file";
      let reads = 0;
      let checks = 0;
      const ipc = Layer.merge(
        Layer.succeed(SealedMachines.SealedMachines, machines),
        Layer.succeed(DesktopConnectionCatalogStore, {
          fileRevision: Effect.sync(() => {
            checks++;
            return file;
          }),
          get: Effect.sync(() => {
            reads++;
            return file === undefined ? Option.none() : Option.some(stored);
          }),
          set: (raw) =>
            Effect.sync(() => {
              stored = raw;
              return true;
            }),
        }),
      );
      const load = getConnectionCatalog.handler(undefined, window.event).pipe(Effect.provide(ipc));
      const batch = Effect.all(
        Array.from({ length: 12 }, () => load),
        { concurrency: 12 },
      );
      expect(yield* batch).toEqual(Array(12).fill(stored));
      expect([checks, reads]).toEqual([12, 1]);
      window.emit("did-navigate");
      expect(yield* load).toBe(stored);
      expect(reads).toBe(2);
      const original = stored;
      file = "replacement-file";
      stored = encodeCatalog(signed("original", "second"));
      expect(
        yield* setConnectionCatalog.handler(original, window.event).pipe(Effect.provide(ipc)),
      ).toBe(false);
      expect(yield* load).toBe(stored);
      expect(stored).not.toBe(original);
      expect(reads).toBe(3);
      file = undefined;
      expect(yield* load).toBeNull();
      file = "replacement-file";
      expect(yield* load).toBe(stored);
      expect(reads).toBe(5);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["read", "save"])(
  "drops a pending catalog %s when the renderer leaves during its file check",
  (operation) =>
    Effect.gen(function* () {
      const { machines } = yield* setup;
      const window = renderer();
      const stored = encodeCatalog(signed("original", "first"));
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let checking = false;
      const ipc = Layer.merge(
        Layer.succeed(SealedMachines.SealedMachines, machines),
        Layer.succeed(DesktopConnectionCatalogStore, {
          fileRevision: Effect.gen(function* () {
            if (checking) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(resume);
            }
            return "still-current";
          }),
          get: Effect.succeedSome(stored),
          set: () => Effect.die("Detached writer"),
        }),
      );
      const read = getConnectionCatalog.handler(undefined, window.event).pipe(Effect.provide(ipc));
      expect(yield* read).toBe(stored);
      checking = true;
      const pending = yield* Effect.gen(function* () {
        if (operation === "read") return yield* read;
        return yield* setConnectionCatalog.handler(stored, window.event).pipe(Effect.provide(ipc));
      }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      window.emit("did-navigate");
      yield* Deferred.succeed(resume, undefined);
      expect(yield* Fiber.join(pending)).toBe(operation === "read" ? null : false);
      expect(yield* read).toBe(stored);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("rejects a catalog save from a renderer that read before a replacement", () =>
  Effect.gen(function* () {
    const { machines } = yield* setup;
    const old = renderer();
    const next = renderer();
    const original = encodeCatalog(catalog(saved.appKey));
    const replacement = encodeCatalog(catalog("new"));
    let stored = original;
    const ipc = Layer.merge(
      Layer.succeed(SealedMachines.SealedMachines, machines),
      Layer.succeed(DesktopConnectionCatalogStore, {
        fileRevision: Effect.succeed("same-file"),
        get: Effect.sync(() => Option.some(stored)),
        set: (raw) =>
          Effect.sync(() => {
            stored = raw;
            return true;
          }),
      }),
    );
    for (const { event } of [old, next]) {
      expect(yield* getConnectionCatalog.handler(undefined, event).pipe(Effect.provide(ipc))).toBe(
        original,
      );
    }
    expect(
      yield* setConnectionCatalog.handler(replacement, next.event).pipe(Effect.provide(ipc)),
    ).toBe(true);
    expect(yield* setConnectionCatalog.handler(original, old.event).pipe(Effect.provide(ipc))).toBe(
      false,
    );
    expect(stored).toBe(replacement);
    expect(
      yield* getConnectionCatalog.handler(undefined, old.event).pipe(Effect.provide(ipc)),
    ).toBe(replacement);
    expect((yield* machines.open(saved)).type).toBe("failed");
    expect((yield* machines.open({ machine, appKey: "new" })).type).toBe("open");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["disable", "relink"])(
  "orders a dispatched save before a reloaded renderer can %s the route",
  (change) =>
    Effect.gen(function* () {
      const { machines } = yield* setup;
      const window = renderer();
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const original = encodeCatalog(catalog(saved.appKey));
      const first = encodeCatalog({
        ...catalog(saved.appKey),
        pinnedEnvironmentIds: [EnvironmentId.make("desk")],
      });
      const last = encodeCatalog(
        change === "disable" ? catalog(saved.appKey, machine, false) : catalog("new"),
      );
      const writes: string[] = [];
      let stored = original;
      const ipc = Layer.merge(
        Layer.succeed(SealedMachines.SealedMachines, machines),
        Layer.succeed(DesktopConnectionCatalogStore, {
          get: Effect.sync(() => Option.some(stored)),
          set: (raw) =>
            Effect.gen(function* () {
              if (raw === first) {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(finish);
              }
              writes.push(raw);
              stored = raw;
              return true;
            }),
        }),
      );
      const load = getConnectionCatalog.handler(undefined, window.event).pipe(Effect.provide(ipc));
      const write = (raw: string) =>
        setConnectionCatalog.handler(raw, window.event).pipe(Effect.provide(ipc));
      expect(yield* load).toBe(original);
      const saving = yield* write(first).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      window.emit("did-navigate");
      const after = yield* Effect.gen(function* () {
        const seen = yield* load;
        expect(yield* write(last)).toBe(true);
        return seen;
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(finish, undefined);
      expect(yield* Fiber.join(saving)).toBe(true);
      expect(yield* Fiber.join(after)).toBe(first);
      expect(writes).toEqual([first, last]);
      expect(stored).toBe(last);
      expect((yield* machines.open(saved)).type).toBe("failed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([true, false])(
  "only pairing commits a same-key invitation, same address=%s",
  (sameAddress) =>
    Effect.gen(function* () {
      const { machines, stored } = yield* setup;
      const first = sameAddress ? "first" : undefined;
      yield* machines.reconcile(signed("original", first), true);
      const current = delayed(41001);
      current.welcome.resolve();
      expect(yield* machines.open(saved)).toEqual(accepted(41001));
      const direct = ["192.168.1.12:7443"];
      const link = sameAddress
        ? fresh
        : { ...fresh, machine: { ...machine, direct: ["192.168.1.11:7443"] } };
      const candidate = delayed(41002);
      candidate.welcome.resolve();
      expect(yield* machines.open(link)).toEqual(accepted(41002));
      (yield* candidate.started).addresses.put(direct);
      yield* machines.reconcile(signed("renewed", first));
      expect(yield* machines.open(saved)).toEqual(accepted(41001));
      expect(current.close).not.toHaveBeenCalled();
      expect(stored().addresses).toBeUndefined();
      yield* machines.reconcile(signed("paired", sameAddress ? "next" : undefined, link.machine));
      expect(yield* machines.open(saved)).toEqual(accepted(41002));
      expect(current.close).toHaveBeenCalledTimes(1);
      expect(stored().addresses).toEqual(direct);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("abandons an unregistered welcome without losing the incumbent or retry key", () =>
  Effect.gen(function* () {
    const { machines, stored } = yield* setup;
    const current = delayed(41001);
    current.welcome.resolve();
    yield* machines.open(saved);
    const candidate = delayed(41002);
    candidate.welcome.resolve();
    const link = { machine, inviteSecret: "retry" };
    const opened = yield* machines.open(link);
    const options = yield* candidate.started;
    expect(opened.type).toBe("open");
    yield* machines.close(machine);
    expect(candidate.close).toHaveBeenCalledTimes(1);
    expect(current.close).not.toHaveBeenCalled();
    expect(yield* machines.open(saved)).toEqual(accepted(41001));
    options.addresses.put(["192.168.1.15:7443"]);
    expect(stored().addresses).toBeUndefined();
    expect(yield* machines.open(link)).toEqual(accepted(49999, options.appKey));
    expect(listen).toHaveBeenCalledTimes(3);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "a successful direct-only invite replaces stale cached addresses even without new hints",
  () =>
    Effect.gen(function* () {
      const { machines, stored, restart } = yield* setup;
      const old = { ...machine, hostname: "", direct: ["192.168.1.10:7443"] };
      const next = { ...old, direct: ["192.168.1.12:7443"] };
      const existing = delayed(41001);
      existing.welcome.resolve();
      yield* machines.open({ machine: old, appKey: "old" });
      const cached = ["192.168.1.11:7443"];
      (yield* existing.started).addresses.put(cached);
      const link = { machine: next, appKey: "new", inviteSecret: "invite" };
      const rejected = delayed(41002);
      rejected.welcome.resolve();
      yield* machines.open(link);
      (yield* rejected.started).addresses.put(["192.168.1.13:7443"]);
      yield* machines.close(next);
      expect(stored(old).addresses).toEqual(cached);
      const candidate = delayed(41002);
      candidate.welcome.resolve();
      yield* machines.open(link);
      expect((yield* candidate.started).addresses.get()).toEqual(next.direct);
      expect(stored(old).addresses).toEqual(cached);
      yield* machines.reconcile(catalog("new", next));
      expect(stored(next).addresses).toEqual(next.direct);
      const after = yield* restart;
      const resumed = delayed(41003);
      resumed.welcome.resolve();
      yield* after.open({ machine: next, appKey: "new" });
      const options = yield* resumed.started;
      expect(options.addresses.get()).toEqual(next.direct);
      const moved = ["192.168.1.14:7443"];
      options.addresses.put(moved);
      expect(stored(next).addresses).toEqual(moved);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("resumes matching learned addresses from scoped and legacy files", () =>
  Effect.gen(function* () {
    const direct = ["192.168.1.10:7443"];
    const learned = ["192.168.1.11:7443"];
    const old = { ...machine, hostname: "", direct };
    for (const legacy of [false, true]) {
      const { machines, restart, keepLegacy } = yield* setup;
      if (legacy) {
        keepLegacy(old, learned);
      } else {
        const current = delayed(41001);
        current.welcome.resolve();
        yield* machines.open({ machine: old, appKey: "old" });
        (yield* current.started).addresses.put(learned);
      }
      const after = yield* restart;
      yield* after.reconcile(catalog("old", old), true);
      const reopened = delayed(41002);
      reopened.welcome.resolve();
      yield* after.open({ machine: old, appKey: "old" });
      expect((yield* reopened.started).addresses.get()).toEqual(learned);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("shares one legacy fallback on reopen and keeps the saved listener on failure", () =>
  Effect.gen(function* () {
    const { restart, keepLegacy, stored } = yield* setup;
    const learned = ["192.168.1.11:7443"];
    const other = "192.168.1.12:7443";
    const target = { ...machine, hostname: "", direct: [...learned, other, other] };
    keepLegacy(target, [...learned, ...learned]);
    const machines = yield* restart;
    yield* machines.reconcile(catalog(saved.appKey, target), true);
    const attempts: Array<readonly string[]> = [];
    const close = vi.fn();
    const waiting = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    listen.mockImplementationOnce(async ({ addresses }) => ({
      port: 41001,
      close,
      open: async () => {
        attempts.push(addresses.get());
        if (attempts.length === 2) {
          started.resolve();
          await waiting.promise;
        }
        if (attempts.length === 3) throw new SealedConnectionError("unreachable");
      },
    }));
    const open = machines.open({ machine: target, appKey: saved.appKey });
    expect(yield* open).toEqual(accepted(41001));
    const a = yield* open.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Effect.promise(() => started.promise);
    const b = yield* open.pipe(Effect.forkChild({ startImmediately: true }));
    waiting.reject(new SealedConnectionError("unreachable"));
    for (const caller of [a, b]) {
      expect(yield* Fiber.join(caller)).toEqual({ type: "failed", failure: "unreachable" });
    }
    expect(attempts).toEqual([learned, learned, [other]]);
    expect(stored(target).addresses).toEqual([...learned, ...learned]);
    expect(yield* open).toEqual(accepted(41001));
    expect(attempts.at(-1)).toEqual(learned);
    expect(listen).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["refused", "disabled", "invite", "paired", "invalid"] as const)(
  "does not try a second legacy list when %s",
  (reason) =>
    Effect.gen(function* () {
      const { restart, keepLegacy } = yield* setup;
      const direct = ["192.168.1.10:7443"];
      const learned = ["192.168.1.11:7443"];
      const target = { ...machine, hostname: "", direct };
      keepLegacy(
        target,
        reason === "invalid" ? Array<string>(9).fill("192.168.1.11:7443") : learned,
      );
      const machines = yield* restart;
      yield* machines.reconcile(
        reason === "paired" ? signed("original", "new", target) : catalog(saved.appKey, target),
        true,
      );
      const current = delayed(41001);
      const opening = yield* machines
        .open({
          machine: target,
          appKey: saved.appKey,
          ...(reason === "invite" ? { inviteSecret: "new" } : {}),
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const { addresses } = yield* current.started;
      const usesLegacy = reason === "refused" || reason === "disabled";
      expect(addresses.get()).toEqual(usesLegacy ? learned : direct);
      if (reason === "disabled") yield* machines.reconcile(catalog(saved.appKey, target, false));
      const failure = reason === "refused" ? "not-approved" : "unreachable";
      current.welcome.reject(new SealedConnectionError(failure));
      expect(yield* Fiber.join(opening)).toEqual({ type: "failed", failure });
      expect(listen).toHaveBeenCalledTimes(1);
      expect(current.open).toHaveBeenCalledTimes(1);
      expect(current.close).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([true, false])(
  "restores direct hints only for their pairing, paired again=%s",
  (pairedAgain) =>
    Effect.gen(function* () {
      const { machines, restart } = yield* setup;
      const target = { ...machine, hostname: "", direct: ["192.168.1.10:7443"] };
      const learned = ["192.168.1.11:7443"];
      const open = { machine: target, appKey: saved.appKey };
      const current = delayed(41001);
      current.welcome.resolve();
      yield* machines.open({ ...open, inviteSecret: "first" });
      (yield* current.started).addresses.put(learned);
      yield* machines.reconcile(signed("original", "first", target));
      const after = yield* restart;
      yield* after.reconcile(signed("renewed", pairedAgain ? "next" : "first", target), true);
      const reopened = delayed(41002);
      reopened.welcome.resolve();
      yield* after.open(open);
      expect((yield* reopened.started).addresses.get()).toEqual(
        pairedAgain ? target.direct : learned,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "uses the committed direct link after an interrupted hint write, stale caller=%s",
  (stale) =>
    Effect.gen(function* () {
      const { machines, stored, restart } = yield* setup;
      const old = { ...machine, hostname: "", direct: ["192.168.1.10:7443"] };
      const moved = { ...old, direct: ["192.168.1.12:7443"] };
      const learned = ["192.168.1.11:7443"];
      yield* machines.reconcile(catalog("old", old), true);
      const current = delayed(41001);
      current.welcome.resolve();
      yield* machines.open({ machine: old, appKey: "old" });
      (yield* current.started).addresses.put(learned);
      const appKey = stale ? "old" : "new";
      const candidate = delayed(41002);
      candidate.welcome.resolve();
      yield* machines.open({ machine: moved, appKey, inviteSecret: "replace" });
      expect((yield* candidate.started).addresses.get()).toEqual(moved.direct);
      expect(stored(old).addresses).toEqual(learned);

      // The new catalog reached disk, but the process stopped before updating the hint file.
      const after = yield* restart;
      yield* after.reconcile(catalog(appKey, moved), true);
      const reopened = delayed(41003);
      reopened.welcome.resolve();
      yield* after.open({ machine: stale ? old : moved, appKey });
      const options = yield* reopened.started;
      expect(options.addresses.get()).toEqual(moved.direct);
      expect(options.machine).toEqual(moved);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "suspends discovery on disable, reopens from saved hints and forgets them on removal",
  () =>
    Effect.gen(function* () {
      const { machines, stored } = yield* setup;
      const watchers = new Set<() => void>();
      let discoveries = 0;
      const changeNetwork = () => {
        for (const discover of watchers) discover();
      };
      const direct = ["192.168.1.12:7443"];
      listen.mockImplementation(async (options) => {
        const discover = () => {
          discoveries++;
        };
        watchers.add(discover);
        return {
          port: 41001,
          open: async () => {
            options.addresses.put(direct);
          },
          close: () => {
            watchers.delete(discover);
          },
        };
      });
      yield* machines.reconcile(catalog(saved.appKey), true);
      expect(yield* machines.open(saved)).toEqual(accepted(41001));
      changeNetwork();
      expect(discoveries).toBe(1);
      yield* machines.reconcile(catalog(saved.appKey, machine, false));
      yield* machines.close(machine);
      changeNetwork();
      expect(discoveries).toBe(1);
      expect(watchers.size).toBe(0);
      expect((yield* machines.open(saved)).type).toBe("failed");
      expect(stored().addresses).toEqual(direct);
      yield* machines.reconcile(catalog(saved.appKey));
      expect(yield* machines.open(saved)).toEqual(accepted(41001));
      changeNetwork();
      expect(discoveries).toBe(2);
      yield* machines.reconcile(EMPTY_CONNECTION_CATALOG_DOCUMENT);
      yield* machines.close(machine);
      expect(stored().addresses).toBeUndefined();
      expect(watchers.size).toBe(0);
      expect((yield* machines.open(saved)).type).toBe("failed");
      expect(listen).toHaveBeenCalledTimes(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("abandons a first link without leaving a watcher and keeps its retry identity", () =>
  Effect.gen(function* () {
    const { machines } = yield* setup;
    yield* machines.reconcile(EMPTY_CONNECTION_CATALOG_DOCUMENT, true);
    const candidate = delayed(41001);
    candidate.welcome.resolve();
    const input = { machine, inviteSecret: "fresh" };
    expect((yield* machines.open(input)).type).toBe("open");
    const options = yield* candidate.started;
    yield* machines.close(machine);
    expect(candidate.close).toHaveBeenCalledTimes(1);
    expect(options.addresses.put(["192.168.1.12:7443"])).toBe(false);
    expect(yield* machines.open(input)).toEqual(accepted(49999, options.appKey));
    yield* machines.reconcile(catalog(options.appKey));
    expect(yield* machines.open({ machine, appKey: options.appKey })).toEqual(
      accepted(49999, options.appKey),
    );
    expect(listen).toHaveBeenCalledTimes(2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
