import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  RelayAgentAwarenessPreferences,
  RelaySealedPushAddressRequest,
  RelaySealedPushAddressResponse,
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
  "load the address",
  "save the address",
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

/** The address this phone holds. Kept until the gateway confirms it is cancelled. */
export const SealedAlertsAddress = Schema.Struct({
  gateway: Schema.String,
  server: Schema.String,
  pushToken: Schema.String,
  address: Schema.String,
  expiresAt: Schema.String,
});
export type SealedAlertsAddress = typeof SealedAlertsAddress.Type;

export interface SealedAlertsPorts<R> {
  /** The user's own T3 Connect server. */
  readonly server: string;
  /** The server that this build registers with, the only one that can reach it. */
  readonly appGateway: string | null;
  /** What the user's server says its gateway is now. */
  readonly serverGateway: Effect.Effect<string | null, SealedAlertsError, R>;
  readonly loadKeys: Effect.Effect<SealedPushKeys, SealedAlertsError, R>;
  readonly deleteKeys: Effect.Effect<void, SealedAlertsError, R>;
  readonly createAddress: (
    gateway: string,
    phone: RelaySealedPushAddressRequest,
  ) => Effect.Effect<RelaySealedPushAddressResponse, SealedAlertsError, R>;
  readonly cancelAddress: (
    gateway: string,
    address: string,
  ) => Effect.Effect<void, SealedAlertsError, R>;
  readonly loadAddress: Effect.Effect<SealedAlertsAddress | null, SealedAlertsError, R>;
  readonly saveAddress: (
    address: SealedAlertsAddress | null,
  ) => Effect.Effect<void, SealedAlertsError, R>;
  /** Connected environments that can send sealed alerts. */
  readonly environments: () => ReadonlyArray<EnvironmentId>;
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

const signatureOf = Schema.encodeSync(Schema.fromJsonString(SealedAlertsPhone));

/**
 * Lets the user's machines alert this phone through a server that cannot read the alerts. Run one
 * effect at a time: each reads what the one before it saved.
 */
export function makeSealedAlertsSetup<R>(ports: SealedAlertsPorts<R>) {
  let phone: { readonly value: SealedAlertsPhone; readonly signature: string } | null = null;
  const sent = new Map<EnvironmentId, string>();

  const optional = <A>(effect: Effect.Effect<A, SealedAlertsError, R>) =>
    effect.pipe(
      Effect.tapError((error) => Effect.sync(() => ports.logFailure(error))),
      Effect.option,
    );

  /** False when the gateway could not be told, so the address is kept to try again later. */
  const cancelSaved = Effect.fn("mobile.sealedAlerts.cancelSaved")(function* (
    saved: SealedAlertsAddress,
  ) {
    const cancelled = yield* optional(ports.cancelAddress(saved.gateway, saved.address));
    if (Option.isSome(cancelled)) yield* optional(ports.saveAddress(null));
    return Option.isSome(cancelled);
  });

  /** Gives the phone's half to each connected environment that does not have it. */
  const shareWithEnvironments = Effect.suspend(() => {
    const current = phone;
    if (current === null) return Effect.void;
    const waiting = ports
      .environments()
      .filter((environmentId) => sent.get(environmentId) !== current.signature);
    return Effect.forEach(
      waiting,
      (environmentId) =>
        optional(ports.send(environmentId, current.value)).pipe(
          Effect.map((result) => {
            if (Option.isSome(result)) sent.set(environmentId, current.signature);
          }),
        ),
      { concurrency: 4, discard: true },
    );
  });

  const turnOn = Effect.fn("mobile.sealedAlerts.turnOn")(function* (request: SealedAlertsRequest) {
    const gateway = yield* ports.serverGateway;
    const saved = yield* ports.loadAddress;
    if (gateway === null || gateway !== ports.appGateway) {
      phone = null;
      if (saved !== null) yield* cancelSaved(saved);
      return "unavailable" as const;
    }
    const now = yield* Clock.currentTimeMillis;
    let current = saved;
    if (
      current === null ||
      current.gateway !== gateway ||
      current.server !== ports.server ||
      current.pushToken !== request.phone.pushToken ||
      !(Date.parse(current.expiresAt) - now > RENEW_BEFORE_MILLIS)
    ) {
      const created = yield* ports.createAddress(gateway, request.phone);
      current = { ...created, gateway, server: ports.server, pushToken: request.phone.pushToken };
      yield* ports.saveAddress(current);
      // Machines that have not heard the new address yet must still reach the phone, so the old one
      // is left to expire unless it was for another server.
      if (saved !== null && saved.server !== ports.server) {
        yield* optional(ports.cancelAddress(saved.gateway, saved.address));
      }
    }
    const value: SealedAlertsPhone = {
      keys: yield* ports.loadKeys,
      address: current.address,
      preferences: request.preferences,
    };
    phone = { value, signature: signatureOf(value) };
    yield* shareWithEnvironments;
    return "ready" as const;
  });

  return {
    shareWithEnvironments,
    /** Signed in, but not allowed to notify yet. */
    check: optional(ports.serverGateway).pipe(
      Effect.map((gateway) => {
        if (Option.isNone(gateway)) return;
        const available = gateway.value !== null && gateway.value === ports.appGateway;
        ports.setStatus(available ? "available" : "unavailable");
      }),
    ),
    /** Signed in and allowed to notify. Repeat it whenever the push token or a choice changes. */
    start: (request: SealedAlertsRequest): Effect.Effect<void, never, R> =>
      Effect.sync(() => {
        if (phone === null) ports.setStatus("setting-up");
      }).pipe(
        Effect.andThen(turnOn(request)),
        Effect.catch((error) =>
          Effect.sync(() => {
            ports.logFailure(error);
            // What the machines already hold keeps working when only a renewal failed.
            return phone === null ? ("failed" as const) : ("ready" as const);
          }),
        ),
        Effect.map(ports.setStatus),
      ),
    /** Signed out. Nothing sent from now on can be read, even if the gateway cannot be told yet. */
    stop: Effect.gen(function* () {
      phone = null;
      sent.clear();
      ports.setStatus("off");
      // Address storage and the native keychain are independent. Losing the record must
      // not leave the old account's key available on a shared device.
      yield* optional(ports.deleteKeys);
      const saved = yield* optional(ports.loadAddress);
      if (Option.isSome(saved) && saved.value !== null) yield* cancelSaved(saved.value);
    }).pipe(Effect.withSpan("mobile.sealedAlerts.stop")),
  };
}
