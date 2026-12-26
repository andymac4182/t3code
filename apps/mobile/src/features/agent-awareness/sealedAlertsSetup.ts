import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  RELAY_SEALED_PUSH_ADDRESSES_PER_PHONE,
  type RelayAgentAwarenessPreferences,
  type RelaySealedPushAddressRequest,
  type RelaySealedPushAddressResponse,
} from "@t3tools/contracts/relay";
import { SealedAlertsPhone, type SealedPushKeys } from "@t3tools/contracts/sealedAlerts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * - `off`: signed out, or the server alerts this phone itself
 * - `available`: they will work once the user allows notifications
 * - `unavailable`: the server names no push server, or not the one that reaches this app
 */
export type SealedAlertsStatus =
  | "off"
  | "available"
  | "setting-up"
  | "ready"
  | "unavailable"
  | "failed";

export const SealedAlertsStep = Schema.Literals([
  "read the server's settings",
  "make keys",
  "delete keys",
  "get an address",
  "cancel an address",
  "load the addresses",
  "save the addresses",
  "tell a machine",
]);
export type SealedAlertsStep = typeof SealedAlertsStep.Type;

export class SealedAlertsError extends Schema.TaggedError<SealedAlertsError>()(
  "SealedAlertsError",
  { step: SealedAlertsStep, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not ${this.step} for sealed alerts.`;
  }
}

export interface SealedAlertsRequest {
  readonly phone: RelaySealedPushAddressRequest;
  readonly preferences: RelayAgentAwarenessPreferences;
}

const Address = Schema.Struct({ gateway: Schema.String, address: Schema.String });
type Address = typeof Address.Type;

const Machine = Schema.Struct({
  environmentId: EnvironmentId,
  ...Address.fields,
  server: Schema.String,
  pushToken: Schema.String,
  expiresAt: Schema.String,
  /** What this address replaces. It works until the machine has taken the new one. */
  previous: Schema.NullOr(Address),
});
type Machine = typeof Machine.Type;

/** Every address this phone holds, each known to one machine. */
export const SealedAlertsAddresses = Schema.Struct({
  machines: Schema.Array(Machine),
  /** No machine should use these any more. Kept until the gateway confirms it. */
  cancel: Schema.Array(Address),
});
export type SealedAlertsAddresses = typeof SealedAlertsAddresses.Type;

export interface SealedAlertsPorts<R> {
  /** The user's own T3 Connect server. */
  readonly server: string;
  /** The server that this build registers with, the only one that can reach it. */
  readonly appGateway: string | null;
  /** What the user's server says its gateway is now. */
  readonly serverGateway: Effect.Effect<string | null, SealedAlertsError, R>;
  /** The keys only this machine gets, made the first time. */
  readonly loadKeys: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<SealedPushKeys, SealedAlertsError, R>;
  /** One machine's, or all of them. */
  readonly deleteKeys: (
    environmentId: EnvironmentId | null,
  ) => Effect.Effect<void, SealedAlertsError, R>;
  readonly createAddress: (
    gateway: string,
    phone: RelaySealedPushAddressRequest,
  ) => Effect.Effect<RelaySealedPushAddressResponse, SealedAlertsError, R>;
  readonly cancelAddress: (
    gateway: string,
    address: string,
  ) => Effect.Effect<void, SealedAlertsError, R>;
  readonly loadAddresses: Effect.Effect<SealedAlertsAddresses | null, SealedAlertsError, R>;
  readonly saveAddresses: (
    addresses: SealedAlertsAddresses,
  ) => Effect.Effect<void, SealedAlertsError, R>;
  /** Connected environments that can send sealed alerts. */
  readonly connected: () => ReadonlyArray<EnvironmentId>;
  /** Every environment on this phone, connected or not. Null until they have loaded. */
  readonly known: () => ReadonlySet<EnvironmentId> | null;
  /**
   * Every environment linked to the signed-in account. Null until the server has listed them. This
   * phone keeps an environment that was unlinked elsewhere, so `known` does not tell.
   */
  readonly linked: () => ReadonlySet<string> | null;
  readonly send: (
    environmentId: EnvironmentId,
    phone: SealedAlertsPhone,
  ) => Effect.Effect<void, SealedAlertsError, R>;
  readonly setStatus: (status: SealedAlertsStatus) => void;
  readonly logFailure: (error: SealedAlertsError) => void;
}

// An address lasts 90 days. The phone is not told when its gateway drops one early, so replacing it
// after a week limits how long alerts can go missing.
const RENEW_BEFORE_MILLIS = 83 * 24 * 60 * 60 * 1_000;
/** All of them can be replacing an address at once. Machines past this one do not alert the phone. */
export const MAX_SEALED_ALERTS_MACHINES = RELAY_SEALED_PUSH_ADDRESSES_PER_PHONE / 2;

const signatureOf = Schema.encodeSync(Schema.fromJsonString(SealedAlertsPhone));
const addressesOf = (machine: Machine): ReadonlyArray<Address> => [
  { gateway: machine.gateway, address: machine.address },
  ...(machine.previous === null ? [] : [machine.previous]),
];

/** Runs `run` when the account's machines differ from last time, not on each check of their status. */
export function whenLinksChange(linked: SealedAlertsPorts<never>["linked"], run: () => void) {
  let last: string | null = null;
  return () => {
    const now = linked();
    if (now === null) return;
    const key = [...now].sort().join("\n");
    if (key === last) return;
    last = key;
    run();
  };
}

/**
 * Lets the user's machines alert this phone through a server that cannot read the alerts. Each
 * machine gets an address and keys of its own, so removing one cuts off that one alone. Run one
 * effect at a time: each reads what the one before it saved.
 */
export function makeSealedAlertsSetup<R>(ports: SealedAlertsPorts<R>) {
  let current: { readonly request: SealedAlertsRequest; readonly gateway: string } | null = null;
  let working = false;
  const sent = new Map<EnvironmentId, string>();

  const optional = <A>(effect: Effect.Effect<A, SealedAlertsError, R>) =>
    effect.pipe(
      Effect.tapError((error) => Effect.sync(() => ports.logFailure(error))),
      Effect.option,
    );
  const load = ports.loadAddresses.pipe(
    Effect.map((saved): SealedAlertsAddresses => saved ?? { machines: [], cancel: [] }),
  );

  /** Keeps each address that the gateway could not be told about, to try again later. */
  const cancelUnused = Effect.fn("mobile.sealedAlerts.cancelUnused")(function* (
    saved: SealedAlertsAddresses,
  ) {
    if (saved.cancel.length === 0) return;
    const results = yield* Effect.forEach(
      saved.cancel,
      ({ gateway, address }) => optional(ports.cancelAddress(gateway, address)),
      { concurrency: 4 },
    );
    const cancel = saved.cancel.filter((_, index) => Option.isNone(results[index]!));
    if (cancel.length < saved.cancel.length) {
      yield* optional(ports.saveAddresses({ ...saved, cancel }));
    }
  });

  /** Cuts off machines that left this phone or the account, or were on another server. */
  const dropRemoved = Effect.fn("mobile.sealedAlerts.dropRemoved")(function* (
    saved: SealedAlertsAddresses,
  ) {
    const lists = [ports.known(), ports.linked()];
    const removed = saved.machines.filter(
      ({ server, environmentId }) =>
        server !== ports.server || lists.some((list) => list !== null && !list.has(environmentId)),
    );
    if (removed.length === 0) return saved;
    const next = {
      machines: saved.machines.filter((machine) => !removed.includes(machine)),
      cancel: [...saved.cancel, ...removed.flatMap(addressesOf)],
    };
    yield* ports.saveAddresses(next);
    // From here on nothing they send can be read, even if the gateway cannot be told yet.
    for (const { environmentId } of removed) {
      sent.delete(environmentId);
      yield* optional(ports.deleteKeys(environmentId));
    }
    return next;
  });

  /** Gives each connected machine what it lacks, and takes back what a removed one had. */
  const sync = Effect.fn("mobile.sealedAlerts.sync")(function* () {
    let saved = yield* dropRemoved(yield* load);
    if (current === null) return yield* cancelUnused(saved);
    const { request, gateway } = current;
    const linked = ports.linked();
    const now = yield* Clock.currentTimeMillis;
    const waiting: Array<{ readonly machine: Machine; readonly value: SealedAlertsPhone }> = [];
    let missing = false;
    for (const environmentId of ports.connected()) {
      const held = saved.machines.find((machine) => machine.environmentId === environmentId);
      let machine = held;
      // One that was unlinked can still be connected, over the local network for example.
      if (held === undefined && linked?.has(environmentId) !== true) continue;
      if (
        held === undefined ||
        held.gateway !== gateway ||
        held.pushToken !== request.phone.pushToken ||
        !(Date.parse(held.expiresAt) - now > RENEW_BEFORE_MILLIS)
      ) {
        if (held === undefined && saved.machines.length >= MAX_SEALED_ALERTS_MACHINES) continue;
        const created = yield* optional(ports.createAddress(gateway, request.phone));
        if (Option.isSome(created)) {
          machine = {
            ...created.value,
            environmentId,
            gateway,
            server: ports.server,
            pushToken: request.phone.pushToken,
            // A machine that never took the last one still has the one before it.
            previous: held === undefined ? null : (held.previous ?? addressesOf(held)[0]!),
          };
          saved = {
            machines: [
              ...saved.machines.filter((other) => other.environmentId !== environmentId),
              machine,
            ],
            cancel:
              held === undefined || held.previous === null
                ? saved.cancel
                : [...saved.cancel, addressesOf(held)[0]!],
          };
          yield* ports.saveAddresses(saved);
        }
      }
      if (machine === undefined) {
        missing = true;
        continue;
      }
      const value: SealedAlertsPhone = {
        keys: yield* ports.loadKeys(environmentId),
        address: machine.address,
        preferences: request.preferences,
      };
      if (sent.get(environmentId) !== signatureOf(value)) waiting.push({ machine, value });
    }

    const taken = new Set<EnvironmentId>();
    yield* Effect.forEach(
      waiting,
      ({ machine: { environmentId }, value }) =>
        optional(ports.send(environmentId, value)).pipe(
          Effect.map((result) => {
            if (Option.isNone(result)) return;
            sent.set(environmentId, signatureOf(value));
            taken.add(environmentId);
          }),
        ),
      { concurrency: 4, discard: true },
    );
    const replaced = saved.machines.flatMap(({ environmentId, previous }) =>
      previous !== null && taken.has(environmentId) ? [previous] : [],
    );
    if (replaced.length > 0) {
      saved = {
        machines: saved.machines.map((machine) =>
          taken.has(machine.environmentId) ? { ...machine, previous: null } : machine,
        ),
        cancel: [...saved.cancel, ...replaced],
      };
      yield* ports.saveAddresses(saved);
    }
    yield* cancelUnused(saved);
    working = !missing;
    // Until the server has listed the machines, a new one still waits for its address.
    if (missing || linked !== null || saved.machines.length > 0) {
      ports.setStatus(missing ? "failed" : "ready");
    }
  });

  const revokeAll = Effect.fn("mobile.sealedAlerts.revokeAll")(function* () {
    current = null;
    working = false;
    sent.clear();
    const saved = yield* load;
    const next = {
      machines: [],
      cancel: [...saved.cancel, ...saved.machines.flatMap(addressesOf)],
    };
    if (saved.machines.length > 0) yield* optional(ports.saveAddresses(next));
    // Nothing sent from now on can be read, even if the gateway cannot be told yet.
    yield* optional(ports.deleteKeys(null));
    yield* cancelUnused(next);
  });

  const start = Effect.fn("mobile.sealedAlerts.start")(
    function* (request: SealedAlertsRequest) {
      if (!working) ports.setStatus("setting-up");
      const gateway = yield* ports.serverGateway;
      if (gateway === null || gateway !== ports.appGateway) {
        yield* revokeAll();
        return ports.setStatus("unavailable");
      }
      current = { request, gateway };
      yield* sync();
    },
    Effect.catch((error) =>
      Effect.sync(() => {
        ports.logFailure(error);
        // What the machines already hold keeps working when only a later check failed.
        ports.setStatus(working ? "ready" : "failed");
      }),
    ),
  );

  return {
    /** Repeat it whenever a machine connects, or leaves this phone or the account. */
    sync: optional(sync()).pipe(Effect.asVoid),
    /** Signed in, but not allowed to notify yet. */
    check: optional(ports.serverGateway).pipe(
      Effect.map((gateway) => {
        if (Option.isNone(gateway)) return;
        const available = gateway.value !== null && gateway.value === ports.appGateway;
        ports.setStatus(available ? "available" : "unavailable");
      }),
    ),
    /** Signed in and allowed to notify. Repeat it whenever the push token or a choice changes. */
    start,
    /** Signed out. */
    stop: Effect.suspend(() => {
      ports.setStatus("off");
      return optional(revokeAll()).pipe(Effect.asVoid);
    }).pipe(Effect.withSpan("mobile.sealedAlerts.stop")),
  };
}
