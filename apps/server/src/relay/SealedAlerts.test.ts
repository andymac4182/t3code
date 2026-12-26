import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  RelayAgentActivityState,
  RelaySealedPushRequest,
  type RelayAgentAwarenessPreferences,
} from "@t3tools/contracts/relay";
import { SealedAlert } from "@t3tools/contracts/sealedAlerts";
import { makeSealedPushPhone, openSealedPush } from "@t3tools/shared/testing/sealedPushPhone";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { RELAY_ENVIRONMENT_CREDENTIAL_SECRET, RELAY_URL_SECRET } from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SealedAlerts from "./SealedAlerts.ts";

const THREAD = ThreadId.make("thread-1");
const PHONE = { sessionId: AuthSessionId.make("session-1"), proofKeyThumbprint: "device-1" };
const TABLET = { sessionId: AuthSessionId.make("session-2"), proofKeyThumbprint: "device-2" };
const ALL: RelayAgentAwarenessPreferences = {
  liveActivitiesEnabled: false,
  notificationsEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};
const decodeAlert = Schema.decodeUnknownSync(Schema.fromJsonString(SealedAlert));
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(RelaySealedPushRequest));

const phone = (address: string, preferences: Partial<RelayAgentAwarenessPreferences> = {}) =>
  Effect.promise(async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    return {
      keys: {
        p256dh: raw.toBase64({ alphabet: "base64url", omitPadding: true }),
        auth: "A".repeat(22),
      },
      address: address.repeat(43),
      preferences: { ...ALL, ...preferences },
    };
  });

const activity = Effect.fnUntraced(function* (
  phase: RelayAgentActivityState["phase"],
  threadId = THREAD,
) {
  return {
    environmentId: EnvironmentId.make("environment-1"),
    threadId,
    projectTitle: "Secret project",
    threadTitle: "Secret thread",
    phase,
    headline: "Headline",
    modelTitle: "Model",
    updatedAt: DateTime.formatIso(yield* DateTime.now),
    deepLink: "/threads/environment-1/thread-1",
  } satisfies RelayAgentActivityState;
});

const setup = Effect.fnUntraced(function* (
  respond: (
    request: RelaySealedPushRequest,
    attempt: number,
  ) => Response | Promise<Response> = () => Response.json({ ok: true }),
  shared?: ServerSecretStore.ServerSecretStore["Service"],
) {
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3code-sealed-alerts-" });
  const layerBase = Layer.merge(ServerSecretStore.layer, ServerEnvironment.layerIdentity).pipe(
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  const context = yield* Layer.build(layerBase);
  const secrets =
    shared ?? (yield* ServerSecretStore.ServerSecretStore.pipe(Effect.provide(context)));
  yield* secrets.set(RELAY_URL_SECRET, new TextEncoder().encode("https://connect.example.test"));
  yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("credential"));
  const sent: Array<{ url: string; authorization: string | null; body: RelaySealedPushRequest }> =
    [];
  const logs: string[] = [];
  const trusted = new Set(["device-1", "device-2"]);
  const fetch: typeof globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const body = decodeRequest(await new Response(init?.body).text());
      sent.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        body,
      });
      return respond(body, sent.length);
    },
    { preconnect: () => {} },
  );
  const now = yield* DateTime.now;
  const logger = Logger.layer([
    Logger.make(({ message }) => void logs.push(JSON.stringify(message))),
  ]);
  const { alerts, deliverDue, run } = yield* SealedAlerts.makeWithAuth({
    listSessions: () => Effect.succeed([]),
    listConnectDevices: () =>
      Effect.sync(() =>
        [...trusted].map((proofKeyThumbprint) => ({
          proofKeyThumbprint,
          verificationCode: "code",
          approvedAt: now,
        })),
      ),
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provide(context),
    Effect.provide(logger),
  );
  return {
    alerts,
    deliver: deliverDue().pipe(Effect.provide(logger)),
    run,
    secrets,
    sent,
    logs,
    trusted,
  };
});

const gone = () =>
  Response.json(
    {
      _tag: "RelaySealedPushAddressGoneError",
      code: "sealed_push_address_gone",
      traceId: "trace",
    },
    { status: 410 },
  );

describe("SealedAlerts", () => {
  it.effect("alerts once for each wait, through T3 Connect, without showing it the text", () =>
    Effect.gen(function* () {
      const { alerts, deliver, sent, logs } = yield* setup();
      yield* alerts.setPhone(PHONE, yield* phone("a"));
      const waiting = { threadId: THREAD, state: yield* activity("waiting_for_approval") };
      yield* alerts.observe({ ...waiting, eventId: "request-1" });
      yield* deliver;
      yield* alerts.observe({ ...waiting, eventId: "request-1" });
      yield* deliver;
      assert.lengthOf(sent, 1);
      assert.strictEqual(sent[0]?.url, "https://connect.example.test/v1/sealed-push/messages");
      assert.strictEqual(sent[0]?.authorization, "Bearer credential");
      assert.strictEqual(sent[0]?.body.address, "a".repeat(43));

      yield* alerts.observe({ ...waiting, eventId: "request-2" });
      yield* deliver;
      assert.lengthOf(sent, 2);
      const visible = JSON.stringify([sent, logs]);
      assert.notInclude(visible, "Secret");
      assert.notInclude(logs.join(), "a".repeat(43));
    }).pipe(Effect.scoped),
  );

  it.effect("follows each phone's choices", () =>
    Effect.gen(function* () {
      const { alerts, deliver, sent } = yield* setup();
      assert.isFalse(yield* alerts.wanted);
      yield* alerts.setPhone(PHONE, yield* phone("a", { notifyOnCompletion: false }));
      yield* alerts.setPhone(TABLET, yield* phone("b"));
      assert.isTrue(yield* alerts.wanted);
      yield* alerts.observe({
        threadId: THREAD,
        state: yield* activity("completed"),
        eventId: "run-1",
      });
      yield* deliver;
      assert.deepEqual(
        sent.map(({ body }) => body.address[0]),
        ["b"],
      );
      yield* alerts.setPhone(PHONE, null);
      yield* alerts.setPhone(TABLET, yield* phone("b", { notificationsEnabled: false }));
      assert.isFalse(yield* alerts.wanted);
    }).pipe(Effect.scoped),
  );

  it.effect("sends one alert for a burst, and none for a question already answered", () =>
    Effect.gen(function* () {
      const { alerts, deliver, sent } = yield* setup();
      yield* alerts.setPhone(PHONE, yield* phone("a"));
      for (let index = 0; index < 20; index++) {
        const threadId = ThreadId.make(`thread-${index}`);
        yield* alerts.observe({
          threadId,
          state: yield* activity("waiting_for_input", threadId),
          eventId: "request",
        });
      }
      yield* deliver;
      assert.lengthOf(sent, 1);

      const other = ThreadId.make("answered");
      yield* alerts.observe({
        threadId: other,
        state: yield* activity("waiting_for_input", other),
        eventId: "request",
      });
      yield* alerts.observe({
        threadId: other,
        state: yield* activity("running", other),
        eventId: null,
      });
      yield* deliver;
      assert.lengthOf(sent, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("retries when T3 Connect fails, is busy or cannot be reached", () =>
    Effect.gen(function* () {
      const { alerts, deliver, sent, logs } = yield* setup((_request, attempt) => {
        if (attempt === 1) throw new TypeError("connection reset");
        if (attempt === 2) return new Response("oops", { status: 503 });
        if (attempt === 3) {
          return Response.json(
            {
              _tag: "RelaySealedPushRateLimitedError",
              code: "sealed_push_rate_limited",
              traceId: "trace",
            },
            { status: 429 },
          );
        }
        return Response.json({ ok: true });
      });
      yield* alerts.setPhone(PHONE, yield* phone("a"));
      yield* alerts.observe({
        threadId: THREAD,
        state: yield* activity("failed"),
        eventId: "run-1",
      });
      for (let round = 0; round < 6; round++) {
        yield* deliver;
        yield* TestClock.adjust("1 minute");
      }
      yield* deliver;
      assert.lengthOf(sent, 4);
      assert.include(logs.join(), "rate_limited");
      assert.include(logs.join(), "encrypted phone alert delivered");
    }).pipe(Effect.scoped),
  );

  it.effect("gives a retried alert the same id, and says when each was sent", () =>
    Effect.gen(function* () {
      const { alerts, deliver, sent } = yield* setup((_request, attempt) =>
        attempt === 1 ? new Response("oops", { status: 503 }) : Response.json({ ok: true }),
      );
      const { phone: device, auth, keys } = makeSealedPushPhone();
      yield* alerts.setPhone(PHONE, { ...(yield* phone("a")), keys });
      const observe = Effect.fnUntraced(function* (name: string, eventId: string) {
        const threadId = ThreadId.make(name);
        yield* alerts.observe({ threadId, state: yield* activity("failed", threadId), eventId });
      });
      yield* observe("thread-1", "run-1");
      yield* observe("thread-2", "run-1");
      yield* deliver;
      yield* TestClock.adjust("1 minute");
      yield* deliver;
      yield* observe("thread-1", "run-2");
      yield* observe("thread-2", "run-1b");
      yield* deliver;
      const opened = sent.map(({ body }) => decodeAlert(openSealedPush(body.sealed, device, auth)));
      const [failed, retried, next] = opened;
      assert.lengthOf(opened, 3);
      assert.strictEqual(retried?.id, failed?.id);
      assert.notStrictEqual(next?.id, failed?.id);
      assert.strictEqual((retried?.sentAt ?? 0) - (failed?.sentAt ?? 0), 60_000);
      for (const { sentAt, expiresAt } of opened) assert.strictEqual(expiresAt - sentAt, 3_600_000);
    }).pipe(Effect.scoped),
  );

  it.effect("gives up after ten minutes", () =>
    Effect.gen(function* () {
      const { alerts, deliver, sent, logs } = yield* setup(
        () => new Response("oops", { status: 503 }),
      );
      yield* alerts.setPhone(PHONE, yield* phone("a"));
      yield* alerts.observe({
        threadId: THREAD,
        state: yield* activity("failed"),
        eventId: "run-1",
      });
      for (let round = 0; round < 12; round++) {
        yield* deliver;
        yield* TestClock.adjust("1 minute");
      }
      yield* deliver;
      assert.include(logs.join(), "Gave up on an encrypted alert after 10 minutes");
      const attempts = sent.length;
      assert.isBelow(attempts, 25);
      yield* TestClock.adjust("5 minutes");
      yield* deliver;
      assert.lengthOf(sent, attempts);
    }).pipe(Effect.scoped),
  );

  it.effect("forgets a phone that cancelled, without holding up another", () =>
    Effect.gen(function* () {
      const { alerts, deliver, sent } = yield* setup((request) =>
        request.address.startsWith("a") ? gone() : Response.json({ ok: true }),
      );
      yield* alerts.setPhone(PHONE, yield* phone("a"));
      yield* alerts.setPhone(TABLET, yield* phone("b"));
      for (const run of ["run-1", "run-2"]) {
        yield* alerts.observe({
          threadId: THREAD,
          state: yield* activity("completed"),
          eventId: run,
        });
        yield* deliver;
      }
      assert.deepEqual(sent.map(({ body }) => body.address[0]).toSorted(), ["a", "b", "b"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "tells the operator when the server cannot pass alerts on, and does not repeat it",
    () =>
      Effect.gen(function* () {
        const { alerts, deliver, sent, logs } = yield* setup(
          () => new Response("", { status: 404 }),
        );
        yield* alerts.setPhone(PHONE, yield* phone("a"));
        yield* alerts.observe({
          threadId: THREAD,
          state: yield* activity("failed"),
          eventId: "run-1",
        });
        yield* deliver;
        yield* TestClock.adjust("2 minutes");
        yield* deliver;
        assert.lengthOf(sent, 1);
        assert.include(logs.join(), "cannot pass on encrypted alerts");
      }).pipe(Effect.scoped),
  );

  it.effect("drops a phone whose key is no key", () =>
    Effect.gen(function* () {
      const { alerts, deliver, sent, logs } = yield* setup();
      const good = yield* phone("a");
      yield* alerts.setPhone(PHONE, { ...good, keys: { ...good.keys, p256dh: "A".repeat(87) } });
      yield* alerts.observe({
        threadId: THREAD,
        state: yield* activity("failed"),
        eventId: "run-1",
      });
      yield* deliver;
      assert.lengthOf(sent, 0);
      assert.isFalse(yield* alerts.wanted);
      assert.include(logs.join(), "cannot encrypt an alert");
    }).pipe(Effect.scoped),
  );

  it.effect("sends nothing to a device removed from the environment", () =>
    Effect.gen(function* () {
      const { alerts, deliver, sent, trusted } = yield* setup();
      yield* alerts.setPhone(PHONE, yield* phone("a"));
      trusted.delete("device-1");
      yield* alerts.observe({
        threadId: THREAD,
        state: yield* activity("failed"),
        eventId: "run-1",
      });
      yield* deliver;
      assert.lengthOf(sent, 0);
      assert.isFalse(yield* alerts.wanted);
    }).pipe(Effect.scoped),
  );

  it.effect("alerts a phone paired again once, at its new address", () =>
    Effect.gen(function* () {
      const { alerts, deliver, sent } = yield* setup();
      const known = yield* phone("a");
      yield* alerts.setPhone(PHONE, known);
      yield* alerts.setPhone(TABLET, { ...known, address: "b".repeat(43) });
      yield* alerts.observe({
        threadId: THREAD,
        state: yield* activity("failed"),
        eventId: "run-1",
      });
      yield* deliver;
      assert.deepEqual(
        sent.map(({ body }) => body.address[0]),
        ["b"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("remembers phones and open waits across a restart", () =>
    Effect.gen(function* () {
      const waiting = {
        threadId: THREAD,
        state: yield* activity("waiting_for_input"),
        eventId: "request-1",
      };
      const first = yield* setup();
      yield* first.alerts.setPhone(PHONE, yield* phone("a"));
      yield* first.alerts.observe(waiting);
      yield* first.deliver;
      assert.lengthOf(first.sent, 1);

      const second = yield* setup(undefined, first.secrets);
      assert.isTrue(yield* second.alerts.wanted);
      yield* second.alerts.observe(waiting);
      yield* second.deliver;
      assert.lengthOf(second.sent, 0);
      yield* second.alerts.observe({ ...waiting, eventId: "request-2" });
      yield* second.deliver;
      assert.lengthOf(second.sent, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("delivers on its own, a moment after an agent stops", () =>
    Effect.gen(function* () {
      const arrived = yield* Deferred.make<void>();
      const { alerts, run } = yield* setup(() => {
        Deferred.doneUnsafe(arrived, Effect.void);
        return Response.json({ ok: true });
      });
      yield* alerts.setPhone(PHONE, yield* phone("a"));
      yield* Effect.forkScoped(run, { startImmediately: true });
      yield* alerts.observe({
        threadId: THREAD,
        state: yield* activity("failed"),
        eventId: "run-1",
      });
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(arrived);
    }).pipe(Effect.scoped),
  );
});
