import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import type {
  RelayClientEnvironmentRecord,
  RelayEnvironmentStatusResponse,
} from "@t3tools/contracts/relay";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import {
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
} from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ManagedRelay from "./managedRelay.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { mapManagedRelayError } from "../connection/errors.ts";
import { ConnectionBlockedError, type ConnectionAttemptError } from "../connection/model.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";

export type RelayEnvironmentAvailability = "checking" | "online" | "offline" | "error";

export interface RelayDiscoveredEnvironment {
  readonly environment: RelayClientEnvironmentRecord;
  /** Origin of the custom T3 Connect server, or undefined for the default hosted relay. */
  readonly relayUrl?: string;
  /** Account ID of the session that owns this environment. */
  readonly accountId?: string;
  readonly availability: RelayEnvironmentAvailability;
  readonly status: Option.Option<RelayEnvironmentStatusResponse>;
  readonly error: Option.Option<ConnectionAttemptError>;
}

export interface CloudMachineTarget {
  readonly accountId: string;
  readonly machineId: string;
}

export interface RelayEnvironmentDiscoveryState {
  /** Without the cloud machines that this client has not opened. */
  readonly environments: ReadonlyMap<string, RelayDiscoveredEnvironment>;
  /** The cloud machine of each environment that runs on one, opened here or not. */
  readonly cloudMachines: ReadonlyMap<string, CloudMachineTarget>;
  // Only a loaded account list distinguishes a missing registration from an unknown one.
  readonly listed: boolean;
  /** A missing or failed account cannot withdraw another server's routes. */
  readonly listings?: ReadonlyMap<string | null, ReadonlySet<string>>;
  readonly refreshing: boolean;
  readonly offline: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
  // Captured when the refresh starts, before reading credentials or listing.
  readonly relayGeneration?: number;
}

export class RelayEnvironmentDiscovery extends Context.Service<
  RelayEnvironmentDiscovery,
  {
    readonly state: SubscriptionRef.SubscriptionRef<RelayEnvironmentDiscoveryState>;
    readonly refresh: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/relay/discovery/RelayEnvironmentDiscovery") {}

export const EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE: RelayEnvironmentDiscoveryState = {
  environments: new Map(),
  cloudMachines: new Map(),
  listed: false,
  refreshing: false,
  offline: false,
  error: Option.none(),
};

export type RelayEnvironmentRegistration = "registered" | "unregistered" | "unknown";

export function relayEnvironmentRegistration(
  state: RelayEnvironmentDiscoveryState,
  environmentId: string,
): RelayEnvironmentRegistration {
  if (state.environments.has(environmentId) || state.cloudMachines.has(environmentId)) {
    return "registered";
  }
  return state.listed && Option.isNone(state.error) ? "unregistered" : "unknown";
}

/** The relay keeps the name a machine had when it was linked; a renamed machine reports its new one. */
export function currentEnvironmentLabel(
  state: RelayEnvironmentDiscoveryState,
  environment: RelayClientEnvironmentRecord,
): string {
  const status = Option.getOrUndefined(
    state.environments.get(environment.environmentId)?.status ?? Option.none(),
  );
  return status?.descriptor?.label ?? environment.label;
}

function validateStatus(
  environment: RelayClientEnvironmentRecord,
  status: RelayEnvironmentStatusResponse,
): Effect.Effect<RelayEnvironmentStatusResponse, ConnectionAttemptError> {
  if (status.environmentId !== environment.environmentId) {
    return Effect.fail(
      new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("Relay returned status for a different environment.")),
      }),
    );
  }
  if (
    status.endpoint.httpBaseUrl !== environment.endpoint.httpBaseUrl ||
    status.endpoint.wsBaseUrl !== environment.endpoint.wsBaseUrl ||
    status.endpoint.providerKind !== environment.endpoint.providerKind
  ) {
    return Effect.fail(
      new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("Relay returned status for a different environment endpoint.")),
      }),
    );
  }
  if (
    status.descriptor !== undefined &&
    status.descriptor.environmentId !== environment.environmentId
  ) {
    return Effect.fail(
      new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("Relay returned a descriptor for a different environment.")),
      }),
    );
  }
  return Effect.succeed(status);
}

const relayAccountId = Effect.fn("clientRuntime.discovery.relayAccountId")(function* (
  clerkToken: string,
) {
  const claims = yield* decodeRelayJwt(clerkToken).pipe(Effect.option);
  const sub = Option.isSome(claims) ? claims.value.sub : undefined;
  return typeof sub === "string" && sub.length > 0 ? Option.some(sub) : Option.none<string>();
});

const FOCUS_CHECK_COOLDOWN_MS = 30_000;

export interface RelayEnvironmentDiscoveryOptions {
  readonly readRelayGeneration?: Effect.Effect<number>;
  /** Keep an existing server association when two servers list the same environment. */
  readonly savedRelays?: Effect.Effect<ReadonlyMap<string, string | null>>;
  /** An account can have hundreds of cloud machines, so only those opened here are looked at. */
  readonly isSaved?: (
    environmentId: RelayClientEnvironmentRecord["environmentId"],
  ) => Effect.Effect<boolean>;
}

/** @public */
export const make = Effect.fn("RelayEnvironmentDiscovery.make")(function* (
  options?: RelayEnvironmentDiscoveryOptions,
) {
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const session = yield* ClientCapabilities.CloudSession;
  const connectivity = yield* Connectivity.Connectivity;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const state = yield* SubscriptionRef.make(EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
  const refreshLock = yield* Semaphore.make(1);
  const foregroundCheckLock = yield* Semaphore.make(1);
  const registrationCheckRequested = yield* Ref.make(false);
  const focusCheckRequested = yield* Ref.make(false);
  const focusCooldownEndsAtMs = yield* Ref.make(0);
  const focusCheckScheduled = yield* Ref.make(false);
  const hasRefreshed = yield* Ref.make(false);
  const accountGeneration = yield* Ref.make(0);
  const activeSessions = yield* Ref.make<ReadonlyArray<ClientCapabilities.CloudSessionIdentity>>(
    [],
  );
  const refreshGeneration = yield* Ref.make(0);
  const offlineReportFingerprints = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

  const handlesForDiscovery =
    session.sessions ??
    Effect.map(session.identity, (identity) =>
      Option.isSome(identity) ? [{ identity: identity.value, clerkToken: session.clerkToken }] : [],
    );
  const readToken = Effect.fn("RelayEnvironmentDiscovery.readToken")(function* (
    handle: ClientCapabilities.CloudSessionHandle,
  ) {
    const token = yield* handle.clerkToken;
    const { accountId, relayUrl } = handle.identity;
    // Custom providers can issue opaque access tokens. The session owns the authenticated
    // identity from the ID token. Hosted listings must match the Clerk token's subject.
    const current = session.forRelay
      ? Option.map(yield* session.forRelay(relayUrl), (value) => value.identity)
      : yield* session.identity;
    if (
      Option.isNone(current) ||
      current.value !== handle.identity ||
      (relayUrl === undefined && !Option.contains(yield* relayAccountId(token), accountId))
    ) {
      return yield* new ConnectionBlockedError({
        reason: "authentication",
        ...translatableDetail(msg("The T3 Connect session is unavailable.")),
      });
    }
    return token;
  });

  const isLookedAt = (environment: RelayClientEnvironmentRecord) =>
    environment.cloudMachineId === undefined
      ? Effect.succeed(true)
      : (options?.isSaved?.(environment.environmentId) ?? Effect.succeed(false));

  const clearOfflineReport = Effect.fn("RelayEnvironmentDiscovery.clearOfflineReport")(function* (
    environmentId: string,
  ) {
    yield* Ref.update(offlineReportFingerprints, (current) => {
      if (!current.has(environmentId)) {
        return current;
      }
      const next = new Map(current);
      next.delete(environmentId);
      return next;
    });
  });

  const updateEnvironment = Effect.fn("RelayEnvironmentDiscovery.updateEnvironment")(function* (
    generation: number,
    environmentId: string,
    update: (current: RelayDiscoveredEnvironment) => RelayDiscoveredEnvironment,
  ) {
    if ((yield* Ref.get(accountGeneration)) !== generation) {
      return;
    }
    yield* SubscriptionRef.update(state, (current) => {
      const entry = current.environments.get(environmentId);
      if (entry === undefined) {
        return current;
      }
      const environments = new Map(current.environments);
      environments.set(environmentId, update(entry));
      return { ...current, environments };
    });
  });

  const refreshStatus = Effect.fn("RelayEnvironmentDiscovery.refreshStatus")(function* (
    generation: number,
    clerkToken: string,
    environment: RelayClientEnvironmentRecord,
    relayUrl?: string,
  ) {
    const relayClient = yield* ManagedRelay.resolveManagedRelayClient(relay, relayUrl);
    const result = yield* relayClient
      .getEnvironmentStatus({
        clerkToken,
        scopes: [RelayEnvironmentStatusScope, RelayEnvironmentConnectScope],
        environmentId: environment.environmentId,
      })
      .pipe(
        Effect.mapError(mapManagedRelayError),
        Effect.flatMap((status) => validateStatus(environment, status)),
        Effect.result,
      );

    if (result._tag === "Success") {
      if (result.success.status === "offline") {
        const fingerprint = `${result.success.endpoint.httpBaseUrl}\n${result.success.error ?? ""}`;
        const shouldReport = yield* Ref.modify(offlineReportFingerprints, (current) => {
          if (current.get(environment.environmentId) === fingerprint) {
            return [false, current];
          }
          return [true, new Map(current).set(environment.environmentId, fingerprint)];
        });
        if (shouldReport) {
          yield* Effect.logWarning("Relay environment health check reported offline", {
            environmentId: result.success.environmentId,
            endpoint: result.success.endpoint.httpBaseUrl,
            message: result.success.error,
            traceId: result.success.traceId,
          });
        }
      } else {
        yield* clearOfflineReport(environment.environmentId);
      }
      const live = result.success.descriptor;
      yield* updateEnvironment(generation, environment.environmentId, (current) => ({
        ...current,
        // T3 Connect keeps the name from the last link; the host's signed answer has its current one.
        environment: live === undefined ? environment : { ...environment, label: live.label },
        availability: result.success.status,
        status: Option.some(result.success),
        error: Option.none(),
      }));
      return;
    }

    yield* clearOfflineReport(environment.environmentId);
    yield* updateEnvironment(generation, environment.environmentId, (current) => ({
      ...current,
      availability: "error",
      error: Option.some(result.failure),
    }));
  });

  // A list request answers every focus before it; a later one still needs its own check. The
  // cooldown is dropped here so that only a check that finishes cleanly starts the next one.
  const beginList = Ref.set(focusCheckRequested, false).pipe(
    Effect.andThen(Ref.set(focusCooldownEndsAtMs, 0)),
  );

  // A failed status lookup leaves the cooldown off, so the next focus retries it at once.
  const startFocusCooldown = Effect.fn("RelayEnvironmentDiscovery.startFocusCooldown")(function* (
    generation: number,
  ) {
    if ((yield* Ref.get(accountGeneration)) !== generation) {
      return;
    }
    for (const entry of (yield* SubscriptionRef.get(state)).environments.values()) {
      if (entry.availability === "error") {
        return;
      }
    }
    yield* Ref.set(
      focusCooldownEndsAtMs,
      (yield* Clock.currentTimeMillis) + FOCUS_CHECK_COOLDOWN_MS,
    );
  });

  const listSession = Effect.fn("RelayEnvironmentDiscovery.listSession")(function* (
    handle: ClientCapabilities.CloudSessionHandle,
  ) {
    const { relayUrl, accountId } = handle.identity;
    const clerkToken = yield* readToken(handle);
    const client = yield* ManagedRelay.resolveManagedRelayClient(relay, relayUrl);
    const environments = yield* client
      .listEnvironments({ clerkToken })
      .pipe(Effect.mapError(mapManagedRelayError));
    return { relayUrl, accountId, clerkToken, environments };
  });

  const listAccounts = Effect.fn("RelayEnvironmentDiscovery.listAccounts")(function* (
    handles: ReadonlyArray<ClientCapabilities.CloudSessionHandle>,
  ) {
    yield* beginList;
    // Keep the order of the sessions, independent of the order in which their replies arrive.
    const replies = yield* Effect.forEach(handles, (handle) => Effect.result(listSession(handle)), {
      concurrency: 4,
    });
    const owners = options?.savedRelays ? yield* options.savedRelays : undefined;
    const listings = new Map<string | null, ReadonlySet<string>>();
    const selected = new Map<
      string,
      {
        readonly environment: RelayClientEnvironmentRecord;
        readonly relayUrl: string | undefined;
        readonly accountId: string;
        readonly clerkToken: string;
      }
    >();
    let error: ConnectionAttemptError | null = null;
    for (const reply of replies) {
      if (reply._tag === "Failure") {
        error ??= reply.failure;
        continue;
      }
      const { relayUrl, accountId, clerkToken, environments } = reply.success;
      listings.set(relayUrl ?? null, new Set(environments.map((item) => item.environmentId)));
      for (const environment of environments) {
        const id = environment.environmentId;
        if (selected.has(id) && owners?.get(id) !== (relayUrl ?? null)) continue;
        selected.set(id, { environment, relayUrl, accountId, clerkToken });
      }
    }
    const cloudMachines = new Map<string, CloudMachineTarget>();
    for (const { environment, accountId } of selected.values()) {
      if (environment.cloudMachineId !== undefined)
        cloudMachines.set(environment.environmentId, {
          accountId,
          machineId: environment.cloudMachineId,
        });
    }
    const listedEntries = yield* Effect.filter([...selected.values()], (item) =>
      isLookedAt(item.environment),
    );
    return { listedEntries, listings, cloudMachines, error };
  });

  const refresh = refreshLock.withPermits(1)(
    Effect.gen(function* () {
      yield* Ref.set(hasRefreshed, true);
      if ((yield* connectivity.status) === "offline") {
        yield* SubscriptionRef.update(state, (current) => ({
          ...current,
          refreshing: false,
          offline: true,
        }));
        return;
      }

      let generation = yield* Ref.get(accountGeneration);
      yield* Ref.set(refreshGeneration, generation);
      const listingRelayGeneration =
        options?.readRelayGeneration === undefined ? undefined : yield* options.readRelayGeneration;
      yield* SubscriptionRef.set(state, {
        environments: new Map(),
        cloudMachines: new Map(),
        listed: false,
        refreshing: true,
        offline: false,
        error: Option.none(),
        ...(listingRelayGeneration === undefined
          ? {}
          : { relayGeneration: listingRelayGeneration }),
      });

      const handles = yield* handlesForDiscovery;
      if (handles.length === 0) {
        if ((yield* Ref.get(accountGeneration)) !== generation) {
          return;
        }
        yield* Ref.set(activeSessions, []);
        yield* SubscriptionRef.update(state, (current) => ({
          ...current,
          refreshing: false,
        }));
        return;
      }

      if ((yield* Ref.get(accountGeneration)) !== generation) return;
      const identities = handles.map(({ identity }) => identity);
      const previous = yield* Ref.getAndSet(activeSessions, identities);
      if (
        previous.length > 0 &&
        (previous.length !== identities.length ||
          previous.some((identity, index) => identity !== identities[index]))
      ) {
        generation = yield* Ref.updateAndGet(accountGeneration, (current) => current + 1);
        yield* Ref.set(refreshGeneration, generation);
      }

      const { listedEntries, listings, cloudMachines, error } = yield* listAccounts(handles);
      if (listings.size === 0 && error !== null) return yield* error;
      if ((yield* Ref.get(accountGeneration)) !== generation) return;
      const next = new Map<string, RelayDiscoveredEnvironment>();
      for (const item of listedEntries) {
        next.set(item.environment.environmentId, {
          environment: item.environment,
          ...(item.relayUrl !== undefined ? { relayUrl: item.relayUrl } : {}),
          accountId: item.accountId,
          availability: "checking",
          status: Option.none(),
          error: Option.none(),
        });
      }
      yield* SubscriptionRef.update(state, (current) => ({
        ...current,
        environments: next,
        cloudMachines,
        listed: true,
        listings,
        error: Option.fromNullishOr(error),
      }));

      yield* Effect.forEach(
        listedEntries,
        (item) => refreshStatus(generation, item.clerkToken, item.environment, item.relayUrl),
        {
          concurrency: "unbounded",
          discard: true,
        },
      );
      if ((yield* Ref.get(accountGeneration)) !== generation) {
        return;
      }
      yield* startFocusCooldown(generation);
      yield* SubscriptionRef.update(state, (current) => ({
        ...current,
        refreshing: false,
      }));
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const generation = yield* Ref.get(refreshGeneration);
          if ((yield* Ref.get(accountGeneration)) !== generation) {
            return;
          }
          yield* SubscriptionRef.update(state, (current) => ({
            ...current,
            refreshing: false,
            error: Option.some(error),
          }));
        }),
      ),
    ),
  );

  // Relists only when the account's registrations changed, so foregrounding keeps unchanged rows;
  // their statuses are rechecked in place because a host may have been updated meanwhile.
  const checkRegistrations = Effect.fn("RelayEnvironmentDiscovery.checkRegistrations")(
    function* () {
      if (
        !(yield* Ref.get(hasRefreshed)) ||
        (yield* connectivity.status) === "offline" ||
        Option.isNone(yield* session.identity)
      ) {
        return;
      }
      const current = yield* SubscriptionRef.get(state);
      if (!current.listed || current.refreshing || Option.isSome(current.error)) {
        return yield* refresh;
      }
      const generation = yield* Ref.get(accountGeneration);
      const handles = yield* handlesForDiscovery;
      if (handles.length === 0) return;
      const result = yield* listAccounts(handles);
      if ((yield* Ref.get(accountGeneration)) !== generation) return;
      if (result.error !== null) return yield* result.error;
      const { environments: known, cloudMachines, listings } = yield* SubscriptionRef.get(state);
      const { listedEntries: lookedAt } = result;
      if (
        lookedAt.length === known.size &&
        lookedAt.every(({ environment, relayUrl, accountId }) => {
          const existing = known.get(environment.environmentId);
          return (
            existing &&
            existing.relayUrl === relayUrl &&
            existing.accountId === accountId &&
            existing.environment.linkedAt === environment.linkedAt
          );
        }) &&
        result.cloudMachines.size === cloudMachines.size &&
        [...result.cloudMachines].every(([id, machine]) => {
          const previous = cloudMachines.get(id);
          return (
            previous?.accountId === machine.accountId && previous.machineId === machine.machineId
          );
        }) &&
        result.listings.size === listings?.size &&
        [...result.listings].every(([relay, ids]) => {
          const previous = listings.get(relay);
          return previous?.size === ids.size && [...ids].every((id) => previous.has(id));
        })
      ) {
        // A refresh already holding the lock checks every status itself; one queued behind
        // this recheck publishes after it, so a late reply never overwrites newer state.
        return yield* refreshLock.withPermitsIfAvailable(1)(
          Effect.forEach(
            lookedAt,
            (item) => refreshStatus(generation, item.clerkToken, item.environment, item.relayUrl),
            { concurrency: "unbounded", discard: true },
          ).pipe(Effect.andThen(startFocusCooldown(generation))),
        );
      }
      yield* refresh;
    },
    Effect.catch((error) =>
      Effect.logDebug("Relay foreground registration check failed", { error }),
    ),
  );
  const focusCooldownRemainingMs = Effect.gen(function* () {
    const remaining = (yield* Ref.get(focusCooldownEndsAtMs)) - (yield* Clock.currentTimeMillis);
    // Capped so a wall clock set backwards cannot hold focus checks off for longer.
    return Math.max(0, Math.min(remaining, FOCUS_CHECK_COOLDOWN_MS));
  });
  // A wakeup during a running check is answered by one more check once that one finishes. Window
  // focus fires on every switch back to the window, so inside the cooldown its checks wait for
  // the cooldown to end and run as one. Each pass takes its request before it checks, so a check
  // that cannot list ends the loop instead of spinning.
  const runRegistrationChecks: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    while (true) {
      if (yield* Ref.getAndSet(registrationCheckRequested, false)) {
        yield* checkRegistrations();
        continue;
      }
      if (!(yield* Ref.get(focusCheckRequested))) {
        return;
      }
      const remaining = yield* focusCooldownRemainingMs;
      if (remaining > 0) {
        if (!(yield* Ref.getAndSet(focusCheckScheduled, true))) {
          yield* Effect.sleep(remaining).pipe(
            Effect.andThen(Ref.set(focusCheckScheduled, false)),
            Effect.andThen(Effect.suspend(() => requestRegistrationChecks)),
            Effect.forkScoped,
          );
        }
        return;
      }
      yield* Ref.set(focusCheckRequested, false);
      yield* checkRegistrations();
    }
  });
  const requestRegistrationChecks =
    foregroundCheckLock.withPermitsIfAvailable(1)(runRegistrationChecks);

  yield* connectivity.changes.pipe(
    Stream.changes,
    Stream.runForEach((networkStatus) =>
      networkStatus === "offline"
        ? SubscriptionRef.update(state, (current) => ({
            ...current,
            refreshing: false,
            offline: true,
          }))
        : Ref.get(hasRefreshed).pipe(
            Effect.flatMap((shouldRefresh) => (shouldRefresh ? refresh : Effect.void)),
          ),
    ),
    Effect.forkScoped,
  );
  yield* wakeups.changes.pipe(
    Stream.runForEach((reason) =>
      reason === "credentials-changed"
        ? Effect.gen(function* () {
            yield* Ref.update(accountGeneration, (current) => current + 1);
            yield* Ref.set(activeSessions, []);
            yield* Ref.set(offlineReportFingerprints, new Map());
            yield* SubscriptionRef.set(state, EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
            yield* refresh.pipe(Effect.forkScoped);
          })
        : ConnectionWakeups.shouldRelistAccountAfterWakeup(reason)
          ? Ref.set(
              reason === "application-focused" ? focusCheckRequested : registrationCheckRequested,
              true,
            ).pipe(Effect.andThen(requestRegistrationChecks), Effect.forkScoped)
          : Effect.void,
    ),
    Effect.forkScoped,
  );

  return RelayEnvironmentDiscovery.of({ state, refresh });
});

export const layer = Layer.effect(RelayEnvironmentDiscovery, make());
