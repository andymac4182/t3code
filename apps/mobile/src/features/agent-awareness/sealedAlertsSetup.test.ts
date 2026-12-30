import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SealedAlertsPhone } from "@t3tools/contracts/sealedAlerts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  makeSealedAlertsSetup,
  type SealedAlertsAddress,
  SealedAlertsError,
  type SealedAlertsRequest,
  type SealedAlertsStatus,
} from "./sealedAlertsSetup";

const GATEWAY = "https://push.example.test";
const HOME = EnvironmentId.make("home");
const WORK = EnvironmentId.make("work");
const STEPS = {
  discover: "read the server's settings",
  load: "load the address",
  create: "get an address",
  cancel: "cancel an address",
  send: "tell a machine",
} as const;
const addressNumber = (count: number) => `address-${count}`.padEnd(43, "_");
const DAY = 24 * 60 * 60 * 1_000;

const request = (changes: Partial<SealedAlertsRequest["phone"]> = {}): SealedAlertsRequest => ({
  phone: { platform: "ios", pushToken: "token-1", ...changes },
  preferences: {
    liveActivitiesEnabled: false,
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
});

/** A phone, its gateway and its machines, in memory. */
function world() {
  const state = {
    server: "https://home.example.test",
    gateway: GATEWAY as string | null,
    saved: null as SealedAlertsAddress | null,
    addresses: [] as Array<string>,
    keysDeleted: 0,
    connected: [HOME] as Array<EnvironmentId>,
    received: [] as Array<readonly [EnvironmentId, SealedAlertsPhone]>,
    statuses: [] as Array<SealedAlertsStatus>,
    failing: new Set<keyof typeof STEPS>(),
    created: 0,
  };
  const step = <A>(name: keyof typeof STEPS, run: () => A) =>
    Effect.suspend(() =>
      state.failing.has(name)
        ? Effect.fail(new SealedAlertsError({ step: STEPS[name], cause: "test" }))
        : Effect.sync(run),
    );
  const launch = () =>
    makeSealedAlertsSetup<never>({
      server: state.server,
      appGateway: GATEWAY,
      serverGateway: step("discover", () => state.gateway),
      loadKeys: Effect.succeed({ p256dh: "p".repeat(87), auth: "a".repeat(22) }),
      deleteKeys: Effect.sync(() => void state.keysDeleted++),
      createAddress: () =>
        Effect.clockWith((clock) =>
          step("create", () => {
            const address = addressNumber(++state.created);
            state.addresses.push(address);
            const expiresAt = new Date(clock.currentTimeMillisUnsafe() + 90 * DAY).toISOString();
            return { address, expiresAt };
          }),
        ),
      cancelAddress: (_gateway, address) =>
        step("cancel", () => {
          state.addresses = state.addresses.filter((held) => held !== address);
        }),
      loadAddress: step("load", () => state.saved),
      saveAddress: (address) => Effect.sync(() => void (state.saved = address)),
      environments: () => state.connected,
      send: (environmentId, phone) =>
        step("send", () => void state.received.push([environmentId, phone])),
      setStatus: (status) => state.statuses.push(status),
      logFailure: () => {},
    });
  return { state, launch };
}

describe("sealed alerts setup", () => {
  it.effect("gives every connected machine the same address, once", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      yield* setup.start(request());
      yield* setup.start(request());
      state.connected = [HOME, WORK];
      yield* setup.shareWithEnvironments;
      expect(state.received.map(([id, phone]) => [id, phone.address])).toEqual([
        [HOME, addressNumber(1)],
        [WORK, addressNumber(1)],
      ]);
      expect(state.statuses).toEqual(["setting-up", "ready", "ready"]);
    }),
  );

  it.effect("says whether alerts would work before the user allows them, without setting up", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      yield* setup.check;
      state.gateway = "https://other.example.test";
      yield* setup.check;
      state.failing.add("discover");
      yield* setup.check;
      expect(state.statuses).toEqual(["available", "unavailable"]);
      expect(state.created).toBe(0);
    }),
  );

  it.effect("tells machines again when a choice changes", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      yield* setup.start(request());
      const quiet = request();
      yield* setup.start({
        ...quiet,
        preferences: { ...quiet.preferences, notifyOnCompletion: false },
      });
      expect(state.received.map(([, phone]) => phone.preferences.notifyOnCompletion)).toEqual([
        true,
        false,
      ]);
      expect(state.created).toBe(1);
    }),
  );

  it.effect("keeps its address between launches and replaces it after a week", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      yield* launch().start(request());
      yield* TestClock.adjust(6 * DAY);
      yield* launch().start(request());
      expect(state.created).toBe(1);
      yield* TestClock.adjust(2 * DAY);
      yield* launch().start(request());
      expect(state.received.at(-1)?.[1].address).toBe(addressNumber(2));
      // The first still works for a machine that is offline now.
      expect(state.addresses).toEqual([addressNumber(1), addressNumber(2)]);
    }),
  );

  it.effect("asks for another address when the push token changes", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      yield* setup.start(request());
      yield* setup.start(request({ pushToken: "token-2" }));
      expect(state.saved).toMatchObject({ address: addressNumber(2), pushToken: "token-2" });
    }),
  );

  it.effect("cancels the address of a server the user has left", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      yield* launch().start(request());
      state.server = "https://other.example.test";
      yield* launch().start(request());
      expect(state.addresses).toEqual([addressNumber(2)]);
    }),
  );

  it.effect("stays off when the gateway is missing or cannot reach this app", () =>
    Effect.gen(function* () {
      for (const gateway of [null, "https://elsewhere.example.test"]) {
        const { state, launch } = world();
        state.gateway = gateway;
        yield* launch().start(request());
        expect(state.statuses.at(-1)).toBe("unavailable");
        expect([state.created, state.received]).toEqual([0, []]);
      }
    }),
  );

  it.effect("says a first setup failed, and works on the next try", () =>
    Effect.gen(function* () {
      for (const failure of ["discover", "create"] as const) {
        const { state, launch } = world();
        const setup = launch();
        state.failing.add(failure);
        yield* setup.start(request());
        expect(state.statuses.at(-1)).toBe("failed");
        state.failing.clear();
        yield* setup.start(request());
        expect(state.statuses.at(-1)).toBe("ready");
        expect(state.received).toHaveLength(1);
      }
    }),
  );

  it.effect("stays on when only a later check fails", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      yield* setup.start(request());
      state.failing.add("discover");
      yield* setup.start(request());
      expect(state.statuses.at(-1)).toBe("ready");
    }),
  );

  it.effect("tells a machine later when it did not take the address", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      state.failing.add("send");
      yield* setup.start(request());
      state.failing.clear();
      yield* setup.shareWithEnvironments;
      expect(state.received).toHaveLength(1);
    }),
  );

  it.effect("signing out deletes the native keys even if address storage cannot be read", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      yield* setup.start(request());
      state.failing.add("load");
      yield* setup.stop;
      expect(state.keysDeleted).toBe(1);
      state.failing.clear();
      yield* launch().stop;
      expect(state.addresses).toEqual([]);
    }),
  );

  it.effect("signing out offline deletes the keys, and the next launch cancels the address", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      yield* setup.start(request());
      state.failing.add("cancel");
      yield* setup.stop;
      expect([state.keysDeleted, state.addresses]).toEqual([1, [addressNumber(1)]]);
      state.failing.clear();
      yield* launch().stop;
      expect([state.saved, state.addresses]).toEqual([null, []]);
      expect(state.statuses.at(-1)).toBe("off");
    }),
  );
});
