import * as NodeServices from "@effect/platform-node/NodeServices";
import { beforeEach, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { MachineLists } from "./machineLists.ts";
import * as SealedMachines from "./SealedMachines.ts";
import { readKeptAddresses } from "./sealedAddresses.ts";
import { SealedConnectionError } from "./sealedConnection.ts";
import { openSealedGateway } from "./sealedGateway.ts";
import { readTickets } from "./sealedTickets.ts";

vi.mock("./sealedGateway.ts", () => ({ openSealedGateway: vi.fn() }));

const machine = { hostname: "desk.example.test", key: "k".repeat(43) };
const saved = { machine, appKey: "saved" };
const fresh = { ...saved, inviteSecret: "new" };
const accepted = (port: number, appKey = saved.appKey) => ({
  type: "open",
  appKey,
  httpBaseUrl: `http://127.0.0.1:${port}/`,
  wsBaseUrl: `ws://127.0.0.1:${port}/`,
});

const listen = vi.mocked(openSealedGateway);
beforeEach(() => {
  listen.mockReset().mockResolvedValue({ port: 49999, open: async () => {}, close: vi.fn() });
});

function delayed(port: number) {
  const started = Promise.withResolvers<Parameters<typeof openSealedGateway>[0]>();
  const welcome = Promise.withResolvers<void>();
  const close = vi.fn();
  listen.mockImplementationOnce(async (options) => ({
    port,
    close,
    open: () => {
      started.resolve(options);
      return welcome.promise;
    },
  }));
  return { started: Effect.promise(() => started.promise), welcome, close };
}

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const services = yield* Layer.buildWithScope(SealedMachines.layer, scope).pipe(
    Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
      path,
      stateDir,
    } as DesktopEnvironment.DesktopEnvironment["Service"]),
    Effect.provideService(HostProcess.Hostname, "Test"),
  );
  const id = `${machine.hostname}/${machine.key}`;
  return {
    shutdown: Scope.close(scope, Exit.void),
    machines: Context.get(services, SealedMachines.SealedMachines),
    stored: () => ({
      addresses: new MachineLists(
        path.join(stateDir, "sealed-addresses.json"),
        readKeptAddresses,
      ).get(id),
      tickets: new MachineLists(path.join(stateDir, "sealed-tickets.json"), readTickets).get(id),
    }),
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
    previous.welcome.resolve();
    expect(yield* Fiber.join(link)).toEqual(accepted(41002, relink.appKey));
    expect((yield* Fiber.join(retry)).type).toBe("failed");
    expect((yield* Fiber.join(savedOpen)).type).toBe("failed");
    expect(listen).toHaveBeenCalledTimes(2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
