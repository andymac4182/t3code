import {
  RELAY_SEALED_PUSH_LIFETIME_SECONDS,
  type RelaySealedPushAddressRequest,
  type RelaySealedPushAddressResponse,
  type RelaySealedPushRequest,
} from "@t3tools/contracts/relay";
import { and, desc, eq, gt, inArray, lte } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";

import * as RelayConfiguration from "../Config.ts";
import * as ApnsClient from "../agentActivity/ApnsClient.ts";
import { PERMANENT_APNS_TOKEN_REASONS } from "../agentActivity/ApnsDeliveries.ts";
import * as FcmClient from "../agentActivity/FcmClient.ts";
import * as RelayDb from "../db.ts";
import { relaySealedPushAddresses as addresses } from "../persistence/schema.ts";

const ADDRESS_LIFETIME_DAYS = 90;
/** A phone needs one for each T3 Connect server it signs in to. The oldest make room. */
const MAX_ADDRESSES_PER_PHONE = 16;
const PRUNE_BATCH_SIZE = 1_000;

/** Per client IP. */
export const SEALED_PUSH_ADDRESS_RATE_LIMIT = { limit: 30, periodSeconds: 60 } as const;
/** Per address. */
export const SEALED_PUSH_SEND_RATE_LIMIT = { limit: 60, periodSeconds: 60 } as const;

export class SealedPushRateLimiter extends Context.Service<
  SealedPushRateLimiter,
  {
    readonly allowAddress: (clientIp: string) => Effect.Effect<boolean>;
    readonly allowSend: (addressHash: string) => Effect.Effect<boolean>;
  }
>()("t3code-relay/sealedPush/SealedPushes/SealedPushRateLimiter") {}

export class SealedPushPersistenceError extends Schema.TaggedError<SealedPushPersistenceError>()(
  "SealedPushPersistenceError",
  { operation: Schema.Literals(["create", "cancel", "find", "prune"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Sealed push address ${this.operation} failed`;
  }
}

export class SealedPushAddressGone extends Schema.TaggedError<SealedPushAddressGone>()(
  "SealedPushAddressGone",
  {},
) {
  override get message(): string {
    return "The sealed push address does not exist";
  }
}

export class SealedPushDeliveryError extends Schema.TaggedError<SealedPushDeliveryError>()(
  "SealedPushDeliveryError",
  { platform: Schema.Literals(["ios", "android"]), cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Sealed push delivery to ${this.platform} failed`;
  }
}

export class SealedPushes extends Context.Service<
  SealedPushes,
  {
    readonly hashAddress: (address: string) => Effect.Effect<string>;
    readonly create: (
      input: RelaySealedPushAddressRequest,
    ) => Effect.Effect<RelaySealedPushAddressResponse, SealedPushPersistenceError>;
    readonly cancel: (address: string) => Effect.Effect<void, SealedPushPersistenceError>;
    readonly send: (
      input: RelaySealedPushRequest,
    ) => Effect.Effect<
      void,
      SealedPushAddressGone | SealedPushDeliveryError | SealedPushPersistenceError
    >;
    readonly pruneExpired: Effect.Effect<number, SealedPushPersistenceError>;
  }
>()("t3code-relay/sealedPush/SealedPushes") {}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const apns = yield* ApnsClient.ApnsClient;
  const fcm = yield* FcmClient.FcmClient;

  const failed = (operation: SealedPushPersistenceError["operation"]) =>
    Effect.mapError((cause: unknown) => new SealedPushPersistenceError({ operation, cause }));

  // Only the hash is stored, so a copy of the table cannot send anyone anything.
  const hashAddress: SealedPushes["Service"]["hashAddress"] = (address) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(address))
      .pipe(Effect.map(Base64Url.encode), Effect.orDie);

  const remove = (operation: "cancel" | "find", addressHash: string) =>
    db.delete(addresses).where(eq(addresses.addressHash, addressHash)).pipe(failed(operation));

  const create: SealedPushes["Service"]["create"] = Effect.fn("relay.sealed_push.create")(
    function* (input) {
      const address = Base64Url.encode(yield* random.randomBytes(32).pipe(Effect.orDie));
      const addressHash = yield* hashAddress(address);
      const now = yield* DateTime.now;
      const expiresAt = DateTime.formatIso(DateTime.add(now, { days: ADDRESS_LIFETIME_DAYS }));
      yield* Effect.gen(function* () {
        const surplus = yield* db
          .select({ addressHash: addresses.addressHash })
          .from(addresses)
          .where(eq(addresses.pushToken, input.pushToken))
          .orderBy(desc(addresses.expiresAt))
          .offset(MAX_ADDRESSES_PER_PHONE - 1);
        if (surplus.length > 0) {
          yield* db.delete(addresses).where(
            inArray(
              addresses.addressHash,
              surplus.map((row) => row.addressHash),
            ),
          );
        }
        yield* db.insert(addresses).values({
          addressHash,
          platform: input.platform,
          bundleId: input.bundleId ?? null,
          apsEnvironment: input.apsEnvironment ?? null,
          pushToken: input.pushToken,
          expiresAt,
        });
      }).pipe(failed("create"));
      return { address, expiresAt };
    },
  );

  const send: SealedPushes["Service"]["send"] = Effect.fn("relay.sealed_push.send")(
    function* (input) {
      const addressHash = yield* hashAddress(input.address);
      const now = yield* DateTime.now;
      const [target] = yield* db
        .select()
        .from(addresses)
        .where(
          and(
            eq(addresses.addressHash, addressHash),
            gt(addresses.expiresAt, DateTime.formatIso(now)),
          ),
        )
        .limit(1)
        .pipe(failed("find"));
      if (target === undefined) return yield* new SealedPushAddressGone({});
      yield* Effect.annotateCurrentSpan({ "relay.sealed_push.platform": target.platform });
      const undelivered = Effect.mapError(
        (cause: unknown) => new SealedPushDeliveryError({ platform: target.platform, cause }),
      );

      let gone: boolean;
      if (target.platform === "android") {
        const result = yield* fcm
          .send({
            token: target.pushToken,
            packageName: target.bundleId,
            data: { t3_kind: "sealed_alert", sealed: input.sealed },
            alert: true,
          })
          .pipe(undelivered);
        gone = result.unregistered;
      } else {
        if (config.apns === null) return yield* new SealedPushDeliveryError({ platform: "ios" });
        const nowUnixSeconds = Math.floor(now.epochMilliseconds / 1_000);
        const result = yield* apns
          .sendPushNotificationRequest({
            credentials: {
              ...config.apns,
              ...(target.bundleId ? { bundleId: target.bundleId } : {}),
              ...(target.apsEnvironment ? { environment: target.apsEnvironment } : {}),
            },
            request: apns.makeSealedPushRequest({
              token: target.pushToken,
              sealed: input.sealed,
              expiresAtUnixSeconds: nowUnixSeconds + RELAY_SEALED_PUSH_LIFETIME_SECONDS,
            }),
            issuedAtUnixSeconds: nowUnixSeconds,
          })
          .pipe(undelivered);
        gone =
          result.status === 410 ||
          (result.reason !== undefined && PERMANENT_APNS_TOKEN_REASONS.has(result.reason));
        if (!result.ok && !gone) {
          return yield* new SealedPushDeliveryError({ platform: "ios", cause: result.reason });
        }
      }
      if (gone) {
        yield* remove("find", addressHash);
        return yield* new SealedPushAddressGone({});
      }
    },
  );

  return SealedPushes.of({
    hashAddress,
    create,
    send,
    cancel: Effect.fn("relay.sealed_push.cancel")(function* (address) {
      yield* remove("cancel", yield* hashAddress(address));
    }),
    pruneExpired: Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      const expired = yield* db
        .select({ addressHash: addresses.addressHash })
        .from(addresses)
        .where(lte(addresses.expiresAt, now))
        .limit(PRUNE_BATCH_SIZE);
      if (expired.length > 0) {
        yield* db.delete(addresses).where(
          inArray(
            addresses.addressHash,
            expired.map((row) => row.addressHash),
          ),
        );
      }
      return expired.length;
    }).pipe(failed("prune"), Effect.withSpan("relay.sealed_push.prune_expired")),
  });
});

export const layer = Layer.effect(SealedPushes, make);
