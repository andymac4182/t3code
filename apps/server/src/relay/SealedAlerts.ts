/**
 * Alerts for phones, encrypted here so that T3 Connect carries them without reading them. See
 * "Sealed alerts" in docs/internals/06_t3-connect.md.
 *
 * One loop owns delivery. What it has not delivered waits in `pending`, one alert per thread, so a
 * thread that moves on replaces or withdraws its alert and a burst reaches a phone as one.
 */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  RELAY_SEALED_PUSH_LIFETIME_SECONDS,
  type RelayAgentActivityState,
  RelaySealedPushAddressGoneError,
  RelaySealedPushRateLimitedError,
} from "@t3tools/contracts/relay";
import {
  SealedAlert,
  SealedAlertsPhone,
  SealedAlertsStoreError,
} from "@t3tools/contracts/sealedAlerts";
import {
  alertAllowedForPhase,
  alertForActivityRows,
  isAttentionPhase,
  isFreshTerminalNotification,
  statusForPhase,
} from "@t3tools/shared/agentAlerts";
import { sealPush } from "@t3tools/shared/sealedPush";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { readRelayConnection, SEALED_ALERTS_SECRET } from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import { increment, sealedAlertDelay, sealedAlertsTotal } from "../observability/Metrics.ts";
import { makeRelayEnvironmentClient } from "./relayEnvironmentClient.ts";

const MAX_PHONES = 32;
const MAX_PENDING = 256;
const MAX_SEEN = 1_000;
const MAX_TITLE_CHARACTERS = 120;
const MAX_BODY_CHARACTERS = 200;
// Several agents often stop together; waiting this long makes that one alert.
const COALESCE_FOR = "500 millis";
// Past this a person has more likely noticed than not, and a late buzz misleads.
const GIVE_UP_AFTER_MS = 10 * 60_000;
const MAX_BACKOFF_MS = 60_000;
const RATE_LIMITED_BACKOFF_MS = 15_000;

type Session = Pick<EnvironmentAuth.AuthenticatedSession, "sessionId" | "proofKeyThumbprint">;

export class SealedAlerts extends Context.Service<
  SealedAlerts,
  {
    /** Whether any phone takes alerts, so threads are worth following for them. */
    readonly wanted: Effect.Effect<boolean>;
    /** Saves the session's phone, replacing its last one. Null stops alerts to it. */
    readonly setPhone: (
      session: Session,
      phone: SealedAlertsPhone | null,
    ) => Effect.Effect<void, SealedAlertsStoreError>;
    /**
     * Takes a thread's latest state. `eventId` names the wait or run behind it, so the same one
     * seen again, by a retry or a restart, does not alert twice.
     */
    readonly observe: (input: {
      readonly threadId: ThreadId;
      readonly state: RelayAgentActivityState | null;
      readonly eventId: string | null;
    }) => Effect.Effect<void>;
  }
>()("t3/relay/SealedAlerts") {}

const Saved = Schema.fromJsonString(
  Schema.Struct({
    phones: Schema.Array(Schema.Struct({ owner: Schema.String, ...SealedAlertsPhone.fields })),
    /** Waits already alerted. A restart sees every open wait again. */
    alertedWaits: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  }),
);
type Phone = (typeof Saved.Type)["phones"][number];

interface PendingAlert {
  readonly state: RelayAgentActivityState;
  readonly event: string;
  readonly since: number;
  /** Owners of the phones that have not got it yet. */
  readonly owed: Set<string>;
}

type Outcome =
  | "delivered"
  | "address_gone"
  | "rate_limited"
  | "unsupported"
  | "bad_key"
  | "link_rejected"
  | "failed";

class SealError extends Schema.TaggedError<SealError>()("SealError", { cause: Schema.Defect() }) {}

const isSealError = Schema.is(SealError);
const isGone = Schema.is(RelaySealedPushAddressGoneError);
const isRateLimited = Schema.is(RelaySealedPushRateLimitedError);
const decodeSaved = Schema.decodeEffect(Saved);
const encodeSaved = Schema.encodeEffect(Saved);
const encodeAlert = Schema.encodeEffect(Schema.fromJsonString(SealedAlert));

const ownerOf = (session: Session) => session.proofKeyThumbprint ?? session.sessionId;
const shorten = (text: string, limit: number) => {
  const characters = Array.from(text);
  return characters.length <= limit
    ? text
    : `${characters
        .slice(0, limit - 1)
        .join("")
        .trimEnd()}…`;
};

function outcomeOf(error: unknown): Exclude<Outcome, "delivered"> {
  if (isGone(error)) return "address_gone";
  if (isRateLimited(error)) return "rate_limited";
  if (isSealError(error)) return "bad_key";
  const status = HttpClientError.isHttpClientError(error) ? error.response?.status : undefined;
  if (status === 404 || status === 405 || status === 501) return "unsupported";
  if (status === 401 || status === 403) return "link_rejected";
  return "failed";
}

const GIVING_UP: Partial<Record<Outcome, string>> = {
  address_gone:
    "A phone no longer takes alerts at the address it gave; it gets more once T3 Code is opened on it and asks for a new one, which it does weekly",
  bad_key:
    "A phone gave a key that cannot encrypt an alert; turn notifications off and on again on it",
  unsupported:
    "This T3 Connect server cannot pass on encrypted alerts; update it, or turn off notifications on the phone",
  link_rejected:
    "T3 Connect rejected this environment's link, so phones get no alerts; link it again with `t3 connect link`",
};

export const makeWithAuth = Effect.fn("SealedAlerts.makeWithAuth")(function* (
  auth: Pick<EnvironmentAuth.EnvironmentAuth["Service"], "listConnectDevices" | "listSessions">,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const httpClient = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const environmentId: EnvironmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const saved = yield* secrets.get(SEALED_ALERTS_SECRET).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(null),
        onSome: (bytes) => decodeSaved(new TextDecoder().decode(bytes)),
      }),
    ),
    Effect.catch(() =>
      Effect.logWarning(
        "Could not read which phones take encrypted alerts; each gets them again once T3 Code is opened on it",
      ).pipe(Effect.as(null)),
    ),
  );

  let phones: ReadonlyArray<Phone> = saved?.phones ?? [];
  // The last alerting event of each thread. Only waits outlive the process.
  const seen = new Map<string, { readonly event: string; readonly wait: boolean }>(
    saved?.alertedWaits.map(([threadId, event]) => [threadId, { event, wait: true }]),
  );
  const pending = new Map<ThreadId, PendingAlert>();
  const retries = new Map<string, { readonly failures: number; readonly at: number }>();
  const wake = yield* Queue.dropping<void>(1);
  let savedJson: string | undefined;

  const save = Effect.fnUntraced(function* (nextPhones: ReadonlyArray<Phone>) {
    const json = yield* encodeSaved({
      phones: nextPhones,
      // One still pending is left out, so a restart alerts it rather than losing it.
      alertedWaits: [...seen].flatMap(([threadId, { event, wait }]) =>
        wait && !pending.has(threadId as ThreadId) ? [[threadId, event] as const] : [],
      ),
    });
    if (json === savedJson) return;
    yield* secrets.set(SEALED_ALERTS_SECRET, new TextEncoder().encode(json));
    savedJson = json;
  });
  const saveQuietly = Effect.suspend(() => save(phones)).pipe(
    Effect.catch(() =>
      Effect.logWarning(
        "Could not save which alerts were sent; after a restart phones may be alerted again",
      ),
    ),
  );

  const removePhones = (gone: (phone: Phone) => boolean) => {
    for (const phone of phones.filter(gone)) {
      retries.delete(phone.owner);
      for (const alert of pending.values()) alert.owed.delete(phone.owner);
    }
    phones = phones.filter((phone) => !gone(phone));
  };

  const setPhone: SealedAlerts["Service"]["setPhone"] = Effect.fn("SealedAlerts.setPhone")(
    function* (session, phone) {
      const owner = ownerOf(session);
      // The same phone paired again has a new session but keeps its key, and must not be told twice.
      const others = phones.filter(
        (known) => known.owner !== owner && known.keys.p256dh !== phone?.keys.p256dh,
      );
      const next = phone === null ? others : [...others, { owner, ...phone }].slice(-MAX_PHONES);
      yield* save(next).pipe(
        Effect.mapError((cause) => new SealedAlertsStoreError({ cause })),
        Effect.tapError(() =>
          Effect.logWarning("Could not save a phone's encrypted alert settings"),
        ),
      );
      phones = next;
      retries.delete(owner);
      yield* Effect.logInfo("encrypted phone alerts changed", {
        action: phone === null ? "removed" : "saved",
        phones: phones.length,
      });
    },
  );

  const observe: SealedAlerts["Service"]["observe"] = Effect.fnUntraced(function* (input) {
    const { threadId, state } = input;
    const wait = isAttentionPhase(state?.phase ?? "");
    if (state === null || (!wait && state.phase !== "completed" && state.phase !== "failed")) {
      // A result stands after its card is cleared; a question that was answered does not.
      const waiting = pending.get(threadId);
      if (state !== null || (waiting !== undefined && isAttentionPhase(waiting.state.phase))) {
        pending.delete(threadId);
      }
      if (seen.get(threadId)?.wait === true) {
        seen.delete(threadId);
        yield* saveQuietly;
      }
      return;
    }
    const event = `${state.phase}:${input.eventId ?? ""}`;
    if (seen.get(threadId)?.event === event) return;
    seen.delete(threadId);
    seen.set(threadId, { event, wait });
    for (const oldest of seen.keys()) {
      if (seen.size <= MAX_SEEN) break;
      seen.delete(oldest);
    }
    const now = yield* Clock.currentTimeMillis;
    pending.delete(threadId);
    if (!wait && !isFreshTerminalNotification(state.updatedAt, now)) return;
    const owed = new Set(
      phones
        .filter(
          ({ preferences }) =>
            preferences.notificationsEnabled && alertAllowedForPhase(preferences, state.phase),
        )
        .map((phone) => phone.owner),
    );
    if (owed.size === 0) return;
    pending.set(threadId, { state, event, since: now, owed });
    for (const oldest of pending.keys()) {
      if (pending.size <= MAX_PENDING) break;
      pending.delete(oldest);
      yield* increment(sealedAlertsTotal, { outcome: "dropped" });
    }
    yield* Effect.logInfo("encrypted phone alert queued", {
      threadId,
      phase: state.phase,
      phones: owed.size,
    });
    yield* Queue.offer(wake, undefined);
  });

  const alertTextFor = Effect.fnUntraced(function* (alerts: ReadonlyArray<PendingAlert>) {
    const [first] = alerts;
    const text = alertForActivityRows(
      alerts.map(({ state }) => ({ ...state, status: statusForPhase(state.phase) })),
    );
    if (first === undefined || text === null) return null;
    const events = alerts.map(({ state, event }) => `${state.threadId}:${event}`).toSorted();
    const id = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(events.join("\n")));
    const sentAt = yield* Clock.currentTimeMillis;
    return {
      version: 1 as const,
      id,
      sentAt,
      expiresAt: sentAt + RELAY_SEALED_PUSH_LIFETIME_SECONDS * 1_000,
      title: shorten(text.title, MAX_TITLE_CHARACTERS),
      body: shorten(text.body, MAX_BODY_CHARACTERS),
      environmentId,
      ...(alerts.length === 1
        ? { threadId: first.state.threadId, deepLink: first.state.deepLink }
        : {}),
    };
  });

  const deliver = Effect.fn("SealedAlerts.deliver")(function* (
    connection: NonNullable<Effect.Success<typeof readRelayConnection>>,
    phone: Phone,
    alerts: ReadonlyArray<PendingAlert>,
  ) {
    const alert = yield* alertTextFor(alerts);
    if (alert === null) return;
    const outcome: Outcome = yield* Effect.gen(function* () {
      const text = yield* encodeAlert(alert);
      const sealed = yield* Effect.tryPromise({
        try: () => sealPush(text, phone.keys),
        catch: (cause) => new SealError({ cause }),
      });
      const client = yield* makeRelayEnvironmentClient(connection);
      yield* client.sealedPush.send({ payload: { address: phone.address, sealed } });
      return "delivered" as const;
    }).pipe(
      Effect.timeout("10 seconds"),
      Effect.catch((error) => Effect.succeed(outcomeOf(error))),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.annotateCurrentSpan({ outcome, alerts: alerts.length });
    yield* increment(sealedAlertsTotal, { outcome });
    if (outcome === "failed" || outcome === "rate_limited") {
      const failures = (retries.get(phone.owner)?.failures ?? 0) + 1;
      const backoff = Math.min(
        MAX_BACKOFF_MS,
        (outcome === "rate_limited" ? RATE_LIMITED_BACKOFF_MS : 1_000) * 2 ** (failures - 1),
      );
      const delay = Math.round(backoff * (0.5 + (yield* Random.next) / 2));
      retries.set(phone.owner, { failures, at: now + delay });
      return yield* Effect.logWarning("T3 Connect did not take an encrypted alert; retrying", {
        outcome,
        failures,
        retryInMs: delay,
      });
    }
    retries.delete(phone.owner);
    for (const { owed } of alerts) owed.delete(phone.owner);
    if (outcome === "delivered") {
      yield* Effect.forEach(
        alerts,
        ({ since }) => Metric.update(sealedAlertDelay, Duration.millis(now - since)),
        { discard: true },
      );
      return yield* Effect.logInfo("encrypted phone alert delivered", {
        threadIds: alerts.map(({ state }) => state.threadId),
      });
    }
    if (outcome === "address_gone" || outcome === "bad_key") {
      removePhones((known) => known.address === phone.address);
    }
    yield* Effect.logWarning(GIVING_UP[outcome] ?? outcome, { outcome });
  });

  /** Sends what is due and says how long until more is, or null when nothing is left. */
  const deliverDue = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [threadId, alert] of pending) {
      if (now - alert.since < GIVE_UP_AFTER_MS) continue;
      pending.delete(threadId);
      yield* increment(sealedAlertsTotal, { outcome: "expired" }, alert.owed.size);
      yield* Effect.logWarning(
        "Gave up on an encrypted alert after 10 minutes; check this machine's connection to T3 Connect",
        { threadId, phones: alert.owed.size },
      );
    }
    if (pending.size === 0) return null;
    const connection = yield* readRelayConnection.pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    );
    if (connection === null) return MAX_BACKOFF_MS;
    // Checked at the last moment, so a device removed from this environment hears nothing more.
    const [devices, sessions] = yield* Effect.all([auth.listConnectDevices(), auth.listSessions()]);
    const trusted = new Set<string>(devices.map((device) => device.proofKeyThumbprint));
    for (const session of sessions) trusted.add(ownerOf(session));
    removePhones((phone) => !trusted.has(phone.owner));
    yield* Effect.forEach(
      phones,
      (phone) => {
        const due = [...pending.values()].filter((alert) => alert.owed.has(phone.owner));
        return due.length === 0 || (retries.get(phone.owner)?.at ?? 0) > now
          ? Effect.void
          : deliver(connection, phone, due);
      },
      { concurrency: 4, discard: true },
    );
    for (const [threadId, alert] of pending) if (alert.owed.size === 0) pending.delete(threadId);
    yield* saveQuietly;
    if (pending.size === 0) return null;
    const after = yield* Clock.currentTimeMillis;
    const next = Math.min(...[...retries.values()].map((retry) => retry.at));
    return Math.min(MAX_BACKOFF_MS, Math.max(0, next - after));
  });

  const run = deliverDue().pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Could not send encrypted phone alerts; trying again in a minute", {
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(MAX_BACKOFF_MS)),
    ),
    Effect.flatMap((waitMs) =>
      waitMs === null ? Queue.take(wake) : Effect.race(Queue.take(wake), Effect.sleep(waitMs)),
    ),
    Effect.andThen(Effect.sleep(COALESCE_FOR)),
    Effect.forever,
  );

  const alerts = SealedAlerts.of({
    wanted: Effect.sync(() => phones.some((phone) => phone.preferences.notificationsEnabled)),
    setPhone,
    observe,
  });
  return { alerts, deliverDue, run };
});

export const layer = Layer.effect(
  SealedAlerts,
  Effect.gen(function* () {
    const { alerts, run } = yield* makeWithAuth(yield* EnvironmentAuth.EnvironmentAuth);
    yield* forkParked(run);
    return alerts;
  }),
);
