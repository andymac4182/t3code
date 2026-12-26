// oxlint-disable effecttsgo/node-builtin-import -- Node's ECDH stands in for the phone, apart from the Web Crypto under test.
import { describe, expect, it } from "@effect/vitest";
import {
  RELAY_SEALED_PUSH_ADDRESSES_PER_PHONE,
  RELAY_SEALED_PUSH_LIFETIME_SECONDS,
} from "@t3tools/contracts/relay";
import { sealPush } from "@t3tools/shared/sealedPush";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "node:crypto";

import * as RelaySchema from "../src/persistence/schema.ts";
import * as Story from "../testkit/story/Story.ts";

const APPLE_TOKEN = "apple-device-token";
const SECRET_TITLE = "Rotate the payroll database key";
const HOUR = 60 * 60 * 1_000;

const phoneKeys = () => {
  const phone = NodeCrypto.createECDH("prime256v1");
  return {
    p256dh: phone.generateKeys("base64url"),
    auth: NodeCrypto.randomBytes(16).toString("base64url"),
  };
};
const sealedAlert = Effect.promise(() => sealPush(SECRET_TITLE, phoneKeys()));

const post = (state: Story.StoryState, path: string, json: unknown) =>
  state.http("POST", `/v1/sealed-push/${path}`, {
    headers: { "content-type": "application/json" },
    body: JSON.stringify(json),
  });
const createAddress = Effect.fn("createAddress")(function* (
  state: Story.StoryState,
  device: object,
) {
  const response = yield* post(state, "addresses", device);
  expect(response.status).toBe(200);
  return (response.body as { readonly address: string }).address;
});
const decodeJson = (text: string | undefined): unknown => JSON.parse(text ?? "null");
const encodeJson = (value: unknown): string => JSON.stringify(value);
const iphone = { platform: "ios", pushToken: APPLE_TOKEN } as const;

describe("Spec: Sealed push", () => {
  const story = Story.make({ name: "sealed-push" });

  it.effect("delivers an alert to either kind of phone without an account or its text", () =>
    story(
      Story.do("send one alert to an iPhone and one to an Android phone", (state) =>
        Effect.gen(function* () {
          const sealed = yield* sealedAlert;
          const apple = yield* createAddress(state, {
            ...iphone,
            bundleId: "com.example.t3",
            apsEnvironment: "sandbox",
          });
          const google = yield* createAddress(state, {
            platform: "android",
            pushToken: "google-device-token",
            bundleId: "com.example.t3",
          });
          for (const address of [apple, google]) {
            expect((yield* post(state, "messages", { address, sealed })).status).toBe(200);
          }

          const [toApple] = state.ctx.http.apnsRequests;
          expect(toApple?.url).toBe(`https://api.sandbox.push.apple.com/3/device/${APPLE_TOKEN}`);
          expect(toApple?.headers).toMatchObject({
            "apns-topic": "com.example.t3",
            "apns-push-type": "alert",
          });
          // Apple does not keep it for a phone that is off longer than the alert is news.
          const expiresIn =
            Number(toApple?.headers["apns-expiration"]) -
            Math.floor((yield* Clock.currentTimeMillis) / 1_000);
          expect(expiresIn).toBe(RELAY_SEALED_PUSH_LIFETIME_SECONDS);
          expect(decodeJson(toApple?.bodyText)).toEqual({
            aps: {
              alert: { title: "T3 Code", body: "An agent needs your attention" },
              sound: "default",
              "mutable-content": 1,
            },
            sealed,
          });
          expect(toApple?.bodyBytes.byteLength).toBeLessThan(4_096);
          expect(decodeJson(state.ctx.http.fcmRequests[0]?.bodyText)).toMatchObject({
            message: {
              token: "google-device-token",
              data: { t3_kind: "sealed_alert", sealed },
              android: { priority: "HIGH", restricted_package_name: "com.example.t3" },
            },
          });

          const rows = yield* Effect.promise(() =>
            state.ctx.db.select().from(RelaySchema.relaySealedPushAddresses),
          );
          expect(rows).toHaveLength(2);
          const kept = encodeJson([
            rows,
            state.ctx.spans.map((span) => [span.name, [...span.attributes]]),
          ]);
          for (const secret of [apple, google, SECRET_TITLE, sealed]) {
            expect(kept).not.toContain(secret);
          }
        }),
      ),
    ),
  );

  it.effect("stops when the phone cancels, removes the app, or lets the address expire", () =>
    story(
      Story.do("end three addresses in three ways", (state) =>
        Effect.gen(function* () {
          const sealed = yield* sealedAlert;
          const status = (address: string) =>
            Effect.map(post(state, "messages", { address, sealed }), (reply) => reply.status);
          const cancelled = yield* createAddress(state, iphone);
          const kept = yield* createAddress(state, iphone);
          expect((yield* post(state, "addresses/cancel", { address: cancelled })).status).toBe(200);
          expect(yield* status(cancelled)).toBe(410);
          expect(yield* status(kept)).toBe(200);

          // An outage at Apple is worth a retry; an app that is gone is not.
          state.ctx.http.setApnsResponder(() => new Response("{}", { status: 503 }));
          expect(yield* status(kept)).toBe(500);
          state.ctx.http.setApnsResponder(
            () => new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 }),
          );
          expect(yield* status(kept)).toBe(410);
          state.ctx.http.setApnsResponder(undefined);
          expect(yield* status(kept)).toBe(410);

          yield* createAddress(state, iphone);
        }),
      ),
      Story.advance(91 * 24 * HOUR),
      Story.cron(),
      Story.expect("expired rows are gone", (state) =>
        Effect.gen(function* () {
          const rows = yield* Effect.promise(() =>
            state.ctx.db.select().from(RelaySchema.relaySealedPushAddresses),
          );
          expect(rows).toEqual([]);
        }),
      ),
    ),
  );

  it.effect("cuts off a removed machine, however often it tries, and not the phone's others", () =>
    story(
      Story.do("remove one of a phone's two machines", (state) =>
        Effect.gen(function* () {
          const sealed = yield* sealedAlert;
          const [removed, other] = [
            yield* createAddress(state, iphone),
            yield* createAddress(state, iphone),
          ];
          const send = (address: string) =>
            Effect.map(post(state, "messages", { address, sealed }), (reply) => reply.status);
          expect([yield* send(removed), yield* send(other)]).toEqual([200, 200]);
          yield* post(state, "addresses/cancel", { address: removed });
          state.ctx.http.apnsRequests.length = 0;
          expect([yield* send(removed), yield* send(removed)]).toEqual([410, 410]);
          expect(state.ctx.http.apnsRequests).toHaveLength(0);
          expect(yield* send(other)).toBe(200);
          expect(state.ctx.http.apnsRequests).toHaveLength(1);
        }),
      ),
    ),
  );

  it.effect("bounds what strangers can store and send", () =>
    story(
      Story.do("exceed each limit", (state) =>
        Effect.gen(function* () {
          const sealed = yield* sealedAlert;
          const first = yield* createAddress(state, iphone);
          for (let count = 0; count < RELAY_SEALED_PUSH_ADDRESSES_PER_PHONE; count++)
            yield* createAddress(state, iphone);
          const rows = yield* Effect.promise(() =>
            state.ctx.db.select().from(RelaySchema.relaySealedPushAddresses),
          );
          expect(rows).toHaveLength(RELAY_SEALED_PUSH_ADDRESSES_PER_PHONE);

          for (const [path, json] of [
            ["messages", { address: first, sealed: "A".repeat(2_901) }],
            ["messages", { address: first, sealed: "not base64url!" }],
            ["messages", { address: "short", sealed }],
            ["addresses", { platform: "ios" }],
          ] as const) {
            expect((yield* post(state, path, json)).status).toBe(400);
          }

          state.ctx.rateLimits.allowSealedPushSend = () => false;
          state.ctx.rateLimits.allowSealedPushAddress = () => false;
          for (const [path, json] of [
            ["messages", { address: first, sealed }],
            ["addresses", iphone],
          ] as const) {
            const reply = yield* post(state, path, json);
            expect(reply.status).toBe(429);
            expect(reply.headers.get("retry-after")).toBe("60");
          }
          expect(state.ctx.http.apnsRequests).toEqual([]);
        }),
      ),
    ),
  );
});
