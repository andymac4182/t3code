import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { RELAY_SEALED_PUSH_ADDRESSES_PER_PHONE } from "@t3tools/contracts/relay";
import type { SealedAlertsPhone } from "@t3tools/contracts/sealedAlerts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  makeSealedAlertsSetup,
  MAX_SEALED_ALERTS_MACHINES,
  type SealedAlertsAddresses,
  SealedAlertsError,
  type SealedAlertsRequest,
  type SealedAlertsStatus,
  whenLinksChange,
} from "./sealedAlertsSetup";

const GATEWAY = "https://push.example.test";
const HOME = EnvironmentId.make("home");
const WORK = EnvironmentId.make("work");
const STEPS = {
  discover: "read the server's settings",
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
    saved: null as SealedAlertsAddresses | null,
    addresses: [] as Array<string>,
    keys: new Set<EnvironmentId>(),
    connected: [HOME] as Array<EnvironmentId>,
    known: null as ReadonlySet<EnvironmentId> | null,
    linked: new Set([HOME, WORK]) as ReadonlySet<EnvironmentId> | null,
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
      loadKeys: (environmentId) =>
        Effect.sync(() => {
          state.keys.add(environmentId);
          return { p256dh: environmentId.padEnd(87, "p"), auth: environmentId.padEnd(22, "a") };
        }),
      deleteKeys: (environmentId) =>
        Effect.sync(() => {
          if (environmentId === null) state.keys.clear();
          else state.keys.delete(environmentId);
        }),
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
      loadAddresses: Effect.sync(() => state.saved),
      saveAddresses: (addresses) => Effect.sync(() => void (state.saved = addresses)),
      connected: () => state.connected,
      known: () => state.known,
      linked: () => state.linked,
      send: (environmentId, phone) =>
        step("send", () => void state.received.push([environmentId, phone])),
      setStatus: (status) => state.statuses.push(status),
      logFailure: () => {},
    });
  return { state, launch };
}

describe("sealed alerts setup", () => {
  it.effect("gives every connected machine an address and keys of its own, once", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      yield* setup.start(request());
      yield* setup.start(request());
      state.connected = [HOME, WORK];
      yield* setup.sync;
      expect(state.received.map(([id, phone]) => [id, phone.address])).toEqual([
        [HOME, addressNumber(1)],
        [WORK, addressNumber(2)],
      ]);
      expect(new Set(state.received.map(([, phone]) => phone.keys.p256dh)).size).toBe(2);
      expect(new Set(state.received.map(([, phone]) => phone.keys.auth)).size).toBe(2);
      expect(state.statuses).toEqual(["setting-up", "ready", "ready", "ready"]);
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
      expect(state.addresses).toEqual([addressNumber(2)]);
    }),
  );

  it.effect("asks for another address when the push token changes", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      yield* setup.start(request());
      yield* setup.start(request({ pushToken: "token-2" }));
      expect(state.saved?.machines).toMatchObject([
        { address: addressNumber(2), pushToken: "token-2", previous: null },
      ]);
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
      yield* setup.sync;
      expect(state.received).toHaveLength(1);
    }),
  );

  it.effect("cuts off a machine removed from this phone, and no other", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      state.connected = [HOME, WORK];
      state.known = new Set([HOME, WORK]);
      yield* setup.start(request());
      // Offline is not removed.
      state.connected = [HOME];
      yield* setup.sync;
      expect(state.addresses).toEqual([addressNumber(1), addressNumber(2)]);

      state.known = new Set([HOME]);
      state.failing.add("cancel");
      yield* setup.sync;
      expect([...state.keys]).toEqual([HOME]);
      // The gateway hears of it when it can be reached again, by this launch or a later one.
      state.failing.clear();
      yield* launch().start(request());
      expect(state.addresses).toEqual([addressNumber(1)]);
      expect(state.saved).toMatchObject({ machines: [{ environmentId: HOME }], cancel: [] });
    }),
  );

  it.effect("cuts off a machine that was unlinked elsewhere, even while it is connected", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      state.connected = [HOME, WORK];
      state.known = new Set([HOME, WORK]);
      yield* setup.start(request());
      state.linked = new Set([HOME]);
      yield* setup.sync;
      yield* setup.sync;
      expect([...state.keys]).toEqual([HOME]);
      expect(state.addresses).toEqual([addressNumber(1)]);
      expect(state.received).toHaveLength(2);

      // Linked again, it gets new ones.
      state.linked = new Set([HOME, WORK]);
      yield* setup.sync;
      expect(state.addresses).toEqual([addressNumber(1), addressNumber(3)]);
      expect(state.received.at(-1)).toMatchObject([WORK, { address: addressNumber(3) }]);
    }),
  );

  it.effect("cuts off an unlinked machine even when the server's settings cannot be read", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      yield* launch().start(request());
      state.failing.add("discover");
      state.linked = new Set();
      const setup = launch();
      yield* setup.start(request());
      yield* setup.sync;
      expect([state.keys.size, state.addresses]).toEqual([0, []]);
    }),
  );

  it.effect("waits for the account's list before it gives a new machine anything", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      state.linked = null;
      yield* setup.start(request());
      expect([state.received, state.statuses]).toEqual([[], ["setting-up"]]);
      state.linked = new Set([HOME]);
      yield* setup.sync;
      expect(state.received).toHaveLength(1);
      // A later launch that cannot list them yet keeps what the machine has.
      state.linked = null;
      yield* launch().start(request());
      expect(state.addresses).toEqual([addressNumber(1)]);
      expect(state.statuses.at(-1)).toBe("ready");
    }),
  );

  it.effect("removes nothing while the list of machines is still loading", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      yield* launch().start(request());
      state.connected = [];
      yield* launch().start(request());
      expect(state.addresses).toEqual([addressNumber(1)]);
    }),
  );

  it.effect("leaves a machine its old address until it has taken the new one", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      yield* launch().start(request());
      yield* TestClock.adjust(8 * DAY);
      state.failing.add("send");
      const setup = launch();
      yield* setup.start(request());
      expect(state.addresses).toEqual([addressNumber(1), addressNumber(2)]);
      yield* setup.start(request({ pushToken: "token-2" }));
      expect(state.addresses).toEqual([addressNumber(1), addressNumber(3)]);
      state.failing.clear();
      yield* setup.sync;
      expect(state.addresses).toEqual([addressNumber(3)]);
    }),
  );

  it.effect("never holds more addresses than its gateway keeps", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      state.connected = Array.from({ length: MAX_SEALED_ALERTS_MACHINES + 3 }, (_, index) =>
        EnvironmentId.make(`machine-${index}`),
      );
      state.linked = new Set(state.connected);
      yield* launch().start(request());
      expect(state.received).toHaveLength(MAX_SEALED_ALERTS_MACHINES);
      yield* TestClock.adjust(8 * DAY);
      state.failing.add("send");
      yield* launch().start(request());
      expect(state.addresses).toHaveLength(RELAY_SEALED_PUSH_ADDRESSES_PER_PHONE);
    }),
  );

  it.effect("signing out offline deletes the keys, and the next launch cancels the address", () =>
    Effect.gen(function* () {
      const { state, launch } = world();
      const setup = launch();
      yield* setup.start(request());
      state.failing.add("cancel");
      yield* setup.stop;
      expect([state.keys.size, state.addresses]).toEqual([0, [addressNumber(1)]]);
      state.failing.clear();
      yield* launch().stop;
      expect([state.saved, state.addresses]).toEqual([{ machines: [], cancel: [] }, []]);
      expect(state.statuses.at(-1)).toBe("off");
    }),
  );
});

describe("whenLinksChange", () => {
  it("notices the last machine being unlinked, and ignores a list that is loading or the same", () => {
    let linked: ReadonlySet<string> | null = null;
    let runs = 0;
    const check = whenLinksChange(
      () => linked,
      () => runs++,
    );
    const runsAfter = (next: ReadonlySet<string> | null) => {
      linked = next;
      check();
      return runs;
    };
    // A first list can already be empty.
    expect(runsAfter(null)).toBe(0);
    expect(runsAfter(new Set())).toBe(1);
    expect(runsAfter(new Set([HOME, WORK]))).toBe(2);
    expect(runsAfter(null)).toBe(2);
    expect(runsAfter(new Set([WORK, HOME]))).toBe(2);
    expect(runsAfter(new Set())).toBe(3);
  });
});
