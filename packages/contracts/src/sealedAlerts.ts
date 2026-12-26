import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { RelayAgentAwarenessPreferences, RelaySealedPushAddress } from "./relay.ts";

/** A phone's half: an uncompressed P-256 public key and a 16-byte secret, both base64url. */
export const SealedPushKeys = Schema.Struct({
  p256dh: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{87}$/)),
  auth: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}$/)),
});
export type SealedPushKeys = typeof SealedPushKeys.Type;

/** What a phone gives each environment that may alert it. */
export const SealedAlertsPhone = Schema.Struct({
  keys: SealedPushKeys,
  address: RelaySealedPushAddress,
  preferences: RelayAgentAwarenessPreferences,
});
export type SealedAlertsPhone = typeof SealedAlertsPhone.Type;

/** The calling device's phone, or null to stop alerting it. */
export const ServerSetSealedAlertsInput = Schema.Struct({
  phone: Schema.NullOr(SealedAlertsPhone),
});
export type ServerSetSealedAlertsInput = typeof ServerSetSealedAlertsInput.Type;

export class SealedAlertsStoreError extends Schema.TaggedError<SealedAlertsStoreError>()(
  "SealedAlertsStoreError",
  { cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return "This environment could not save your notification settings. Check its disk space, then try again.";
  }
}

/** The sealed text itself. Only the phone reads it, so it can name the thread. */
export const SealedAlert = Schema.Struct({
  version: Schema.Literal(1),
  /** The same alert sent twice has the same id, so the phone shows it once. */
  id: TrimmedNonEmptyString,
  /** Unix milliseconds. Whoever carries the alert can hold it back, and the phone says so after this. */
  sentAt: Schema.Int,
  expiresAt: Schema.Int,
  title: TrimmedNonEmptyString,
  body: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  /** Absent when one alert covers several threads. */
  threadId: Schema.optionalKey(ThreadId),
  deepLink: Schema.optionalKey(TrimmedNonEmptyString),
});
export type SealedAlert = typeof SealedAlert.Type;
