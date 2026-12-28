import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as Authorization from "../src/authorization/service.ts";
import { BearerConnectionProfile, DpopConnectionCredential } from "../src/connection/catalog.ts";
import { sealedConnectionId } from "../src/connection/routes.ts";
import type { StoryStep } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth } = Story;

describe("Spec: Authorization, DPoP Renewal, and Relay Auth", () => {
  it.effect("keeps scheduling sealed socket renewals when another runtime saves first", () => {
    const box = Story.Host.define("sealed-race", {
      label: "Sealed",
      httpBaseUrl: "http://127.0.0.1:41001",
      dpopEnabled: true,
    });
    const machine = { hostname: "box.example.test", key: "machine" };
    const connectionId = sealedConnectionId(box.environmentId, machine);
    let winner: string | undefined;
    return Story.make({ name: "concurrent-sealed-renewals", hosts: [box] })(
      Story.do("renew in a second runtime before the socket can save its token", (state) =>
        Effect.gen(function* () {
          const directConnection = {
            connectionId,
            httpBaseUrl: state.host(box).httpBaseUrl,
            sealedMachineKey: machine.key,
            registrationId: "original-pairing",
          };
          const original = new DpopConnectionCredential({
            accessToken: "original",
            expiresAtEpochMs: 90_000,
            sealedAppKey: "app",
            registrationId: directConnection.registrationId,
          });
          state.storage.profiles.set(
            connectionId,
            new BearerConnectionProfile({
              connectionId,
              environmentId: box.environmentId,
              label: "Sealed",
              httpBaseUrl: "https://sealed.invalid",
              wsBaseUrl: "wss://sealed.invalid",
              sealed: machine,
            }),
          );
          state.storage.credentials.set(connectionId, original);
          state.storage.beforeCredentialPut = Effect.fn("beforeCredentialPut")(
            function* () {
              state.storage.beforeCredentialPut = undefined;
              const other = yield* Authorization.RemoteEnvironmentAuthorization;
              winner = (yield* other.authorizeDirectDpopHttp(directConnection)).accessToken;
            },
            Effect.provide(
              Authorization.layerWithOptions().pipe(
                Layer.provide([state.runtimeLayer(), state.platform.makeLayer()]),
              ),
            ),
          );
          yield* state
            .auth()
            .renewDpopBeforeExpiry({
              directConnection,
              expectedEnvironmentId: box.environmentId,
              expiresAtEpochMs: original.expiresAtEpochMs,
            })
            .pipe(Effect.forkScoped);
        }),
      ),
      Auth.rememberCounts(box),
      Story.advance("30 seconds"),
      Auth.expectCounts(box, { tokenExchangesDelta: 2 }),
      Story.do("keep the first saved token and sign at the active gateway", (state) => {
        expect(winner).toBeDefined();
        expect(state.storage.credentials.get(connectionId)).toMatchObject({
          accessToken: winner,
          sealedAppKey: "app",
          registrationId: "original-pairing",
        });
        expect(state.dpopSigner.proofs.map((proof) => proof.url)).toEqual([
          "http://127.0.0.1:41001/oauth/token",
          "http://127.0.0.1:41001/oauth/token",
        ]);
      }),
      Story.advance("59 minutes"),
      Auth.expectCounts(box, { tokenExchangesDelta: 3 }),
    );
  });

  it.effect.each([-1, 30_000, 60_000, 60_001])(
    "rechecks a competing renewal at commit with %i ms remaining",
    (remaining) => {
      const box = Story.Host.define("paused-tab", {
        label: "Desk",
        httpBaseUrl: "https://desk.example.test",
        dpopEnabled: true,
      });
      return Story.make({ name: "paused-direct-renewal", hosts: [box] })(
        Auth.rememberCounts(box),
        Story.do("pause the later renewal while the earlier token ages", (state) =>
          Effect.gen(function* () {
            const direct = {
              connectionId: "desk",
              registrationId: "same-pairing",
              httpBaseUrl: state.host(box).httpBaseUrl,
            };
            state.storage.credentials.set(
              direct.connectionId,
              new DpopConnectionCredential({
                accessToken: "original",
                expiresAtEpochMs: 0,
                registrationId: direct.registrationId,
              }),
            );
            const exchanged = yield* Deferred.make<void>();
            const commit = yield* Deferred.make<void>();
            state.storage.beforeCredentialPut = () =>
              Deferred.succeed(exchanged, undefined).pipe(Effect.andThen(Deferred.await(commit)));
            const earlier = yield* Authorization.RemoteEnvironmentAuthorization.use((other) =>
              other.authorizeDirectDpopHttp(direct),
            ).pipe(
              Effect.provide(
                Authorization.layerWithOptions().pipe(
                  Layer.provide([state.runtimeLayer(), state.platform.makeLayer()]),
                ),
              ),
              Effect.forkChild,
            );
            yield* Deferred.await(exchanged);
            yield* TestClock.adjust("2 minutes");
            state.storage.beforeCredentialPut = Effect.fn("beforeCredentialPut")(function* () {
              state.storage.beforeCredentialPut = undefined;
              yield* Deferred.succeed(commit, undefined);
              const first = yield* Fiber.join(earlier);
              yield* TestClock.adjust(
                first.expiresAtEpochMs - (yield* Clock.currentTimeMillis) - remaining,
              );
            });
            const selected = yield* state.auth().authorizeDirectDpopHttp(direct);
            const first = yield* Fiber.join(earlier);
            expect(selected.expiresAtEpochMs - (yield* Clock.currentTimeMillis)).toBeGreaterThan(
              60_000,
            );
            expect(selected.accessToken === first.accessToken).toBe(remaining > 60_000);
            expect(state.storage.credentials.get(direct.connectionId)).toMatchObject({
              accessToken: selected.accessToken,
              registrationId: direct.registrationId,
            });
          }),
        ),
        Auth.expectCounts(box, { tokenExchangesDelta: 2 }),
      );
    },
  );

  it.effect.each(["re-pair", "another stale token"])(
    "stops when a second conditional save races with %s",
    (change) => {
      const box = Story.Host.define("competing-save", {
        label: "Desk",
        httpBaseUrl: "https://desk.example.test",
        dpopEnabled: true,
      });
      return Story.make({ name: "conditional-direct-renewal", hosts: [box] })(
        Auth.rememberCounts(box),
        Story.do("change the stored credential before both writes", (state) =>
          Effect.gen(function* () {
            const direct = {
              connectionId: "desk",
              registrationId: "original",
              httpBaseUrl: state.host(box).httpBaseUrl,
            };
            const original = new DpopConnectionCredential({
              registrationId: direct.registrationId,
              accessToken: "original",
              expiresAtEpochMs: 0,
            });
            const stale = new DpopConnectionCredential({
              ...original,
              accessToken: "other-tab",
              expiresAtEpochMs: 30_000,
            });
            const last = new DpopConnectionCredential({
              registrationId: change === "re-pair" ? "new" : direct.registrationId,
              accessToken: "last",
              expiresAtEpochMs: change === "re-pair" ? 3_600_000 : 45_000,
            });
            state.storage.credentials.set(direct.connectionId, original);
            let writes = 0;
            state.storage.beforeCredentialPut = () =>
              Effect.sync(() => {
                state.storage.credentials.set(direct.connectionId, ++writes === 1 ? stale : last);
              });
            const failure = yield* Effect.flip(state.auth().authorizeDirectDpopHttp(direct));
            expect(failure.reason).toBe(change === "re-pair" ? "authentication" : "timeout");
            expect(writes).toBe(2);
            expect(state.storage.credentials.get(direct.connectionId)).toBe(last);
          }),
        ),
        Auth.expectCounts(box, { tokenExchangesDelta: 1 }),
      );
    },
  );

  it.effect("retires delayed and queued renewals when the same origin pairs again", () => {
    const box = Story.Host.define("same-origin", {
      label: "Desk",
      httpBaseUrl: "https://desk.example.test",
      dpopEnabled: true,
      capabilities: { repositoryIdentity: true, connectionProbe: true, accessTokenRenewal: true },
    });
    let first: string | undefined;
    return Story.make({ name: "replace-direct-registration", hosts: [box] })(
      Story.Client.pair(box, { pairingCode: "initial" }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.do("remember the signed registration", (state) =>
        Effect.gen(function* () {
          const auth = (yield* state.currentPrepared(box.environmentId))?.httpAuthorization;
          if (auth?._tag === "Dpop") first = auth.directConnection?.registrationId;
        }),
      ),
      Story.Client.setEnabled(box, false),
      Story.Client.setEnabled(box, true),
      Story.Client.awaitConnected(box, { minGeneration: 2 }),
      Story.do("pair again while the old exchange holds the credential lock", (state) =>
        Effect.gen(function* () {
          const auth = (yield* state.currentPrepared(box.environmentId))?.httpAuthorization;
          if (auth?._tag !== "Dpop" || auth.directConnection === undefined) {
            throw new Error("Expected a direct signed connection");
          }
          const direct = auth.directConnection;
          expect(direct.registrationId).toBe(first);
          const host = state.host(box);
          const requests = yield* Queue.unbounded<number>();
          const gate = yield* Deferred.make<void>();
          host.setTokenExchangeBehavior({ gate, requests });
          const renewal = yield* state
            .auth()
            .authorizeDirectDpopHttp(direct, auth.accessToken)
            .pipe(Effect.result, Effect.forkChild);
          yield* Queue.take(requests);
          const queued = yield* state
            .auth()
            .authorizeDirectDpopHttp(direct)
            .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
          host.setTokenExchangeBehavior(null);
          yield* state.onboarding().registerPairing({ host: host.httpBaseUrl, pairingCode: "new" });
          const replacement = state.storage.credentials.get(direct.connectionId);
          yield* Deferred.succeed(gate, undefined);
          const results = [yield* Fiber.join(renewal), yield* Fiber.join(queued)];
          for (const result of results) {
            expect(result).toMatchObject({
              _tag: "Failure",
              failure: { reason: "authentication" },
            });
          }
          expect(first).toBeDefined();
          expect(replacement).toMatchObject({ registrationId: expect.any(String) });
          expect(replacement?.registrationId).not.toBe(first);
          expect(state.storage.credentials.get(direct.connectionId)).toBe(replacement);
          expect((yield* Effect.flip(state.auth().authorizeDirectDpopHttp(direct))).reason).toBe(
            "authentication",
          );
          expect(
            host.httpRequests.filter((request) => request.pathname === "/oauth/token"),
          ).toHaveLength(3);
        }),
      ),
    );
  });

  for (const change of ["relink", "remove"] as const) {
    it.effect(`discards a pending sealed renewal after ${change}`, () => {
      const box = Story.Host.define("sealed", {
        label: "Sealed",
        httpBaseUrl: "http://127.0.0.1:41001",
        dpopEnabled: true,
      });
      return Story.make({ name: `late-sealed-renewal-${change}`, hosts: [box] })(
        Story.do("change the saved registration while the exchange is pending", (state) =>
          Effect.gen(function* () {
            const host = state.host(box);
            const machine = { hostname: "box.example.test", key: "original-machine" };
            const connectionId = sealedConnectionId(box.environmentId, machine);
            const save = (key: string, sealedAppKey: string) => {
              state.storage.profiles.set(
                connectionId,
                new BearerConnectionProfile({
                  connectionId,
                  environmentId: box.environmentId,
                  label: "Sealed",
                  httpBaseUrl: "https://sealed.invalid",
                  wsBaseUrl: "wss://sealed.invalid",
                  sealed: { ...machine, key },
                }),
              );
              const credential = new DpopConnectionCredential({
                accessToken: "original-token",
                expiresAtEpochMs: 3_600_000,
                sealedAppKey,
              });
              state.storage.credentials.set(connectionId, credential);
              return credential;
            };
            const original = save(machine.key, "original-app");
            const prepared = yield* state.auth().authorizeDirectDpop({
              connectionId,
              expectedEnvironmentId: box.environmentId,
              httpBaseUrl: host.httpBaseUrl,
              wsBaseUrl: host.wsBaseUrl,
              sealedMachineKey: machine.key,
            });
            const auth = prepared.httpAuthorization;
            if (auth?._tag !== "Dpop" || auth.directConnection === undefined) {
              throw new Error("Expected a direct signed connection");
            }
            const requests = yield* Queue.unbounded<number>();
            const gate = yield* Deferred.make<void>();
            host.setTokenExchangeBehavior({ gate, requests });
            const renewal = yield* state
              .auth()
              .authorizeDirectDpopHttp(auth.directConnection, original.accessToken)
              .pipe(Effect.result, Effect.forkChild);
            yield* Queue.take(requests);
            expect(state.dpopSigner.proofs).toMatchObject([
              { method: "POST", url: "http://127.0.0.1:41001/api/auth/websocket-ticket/rpc" },
              { method: "GET", url: "http://127.0.0.1:41001/ws" },
              { method: "POST", url: "http://127.0.0.1:41001/oauth/token" },
            ]);
            state.storage.profiles.delete(connectionId);
            state.storage.credentials.delete(connectionId);
            const replacement = change === "relink" ? save("new-machine", "new-app") : undefined;
            yield* Deferred.succeed(gate, undefined);
            const result = yield* Fiber.join(renewal);
            expect(state.storage.credentials.get(connectionId)).toBe(replacement);
            expect(result._tag).toBe("Failure");
            expect(
              (yield* Effect.flip(state.auth().authorizeDirectDpopHttp(auth.directConnection)))
                .reason,
            ).toBe("authentication");
          }),
        ),
      );
    });
  }

  it.effect("enforces address-class authorization timeouts (3s LAN vs 10s tailnet and SSH)", () => {
    const lan = Story.Host.define("env-auth-lan", {
      label: "LAN Auth Box",
      httpBaseUrl: "http://192.168.1.90:3773",
    });
    const tailnet = Story.Host.define("env-auth-tail", {
      label: "Tailnet Auth Box",
      httpBaseUrl: "http://100.101.102.90:3773",
    });
    const sshLoopback = Story.Host.define("env-ssh-loopback", {
      label: "SSH Loopback",
      httpBaseUrl: "http://127.0.0.1:4010",
    });

    return Story.make({
      name: "address-class-auth-timeouts",
      hosts: [lan, tailnet, sshLoopback],
    })(
      Story.Host.setHttpSilent(lan, true),
      Story.Host.setHttpSilent(tailnet, true),
      Story.Host.setHttpSilent(sshLoopback, true),
      Auth.startAttempt(lan, { as: "lan", kind: "bearer", connectionMethod: "direct" }),
      Auth.startAttempt(tailnet, { as: "tailnet", kind: "bearer", connectionMethod: "direct" }),
      Auth.startAttempt(sshLoopback, { as: "ssh", kind: "bearer", connectionMethod: "ssh" }),
      Story.advance("3100 millis"),
      Auth.expectAttempt("lan", {
        failed: { tag: "ConnectionTransientError", reason: "timeout" },
      }),
      Auth.expectAttempt("tailnet", "pending"),
      Auth.expectAttempt("ssh", "pending"),
      Story.advance("7500 millis"),
      Auth.expectAttempt("tailnet", { failed: {} }),
      Auth.expectAttempt("ssh", { failed: {} }),
    );
  });

  it.effect(
    "enforces checked-descriptor cache rules and blocks warm identity impersonation without fetching ws-ticket",
    () => {
      const lan = Story.Host.define("env-auth-lan", {
        label: "LAN Auth Box",
        httpBaseUrl: "http://192.168.1.90:3773",
      });

      return Story.make({ name: "checked-descriptor-cache-and-pinning", hosts: [lan] })(
        // Single-use cache hit (0 fetches), then next authorize re-reads (+1).
        Auth.rememberCounts(lan),
        Auth.rememberCheckedDescriptor(lan, { keepHost: true }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 0 }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 1 }),

        // 6s TTL expiry drops cache (+1).
        Auth.rememberCheckedDescriptor(lan, { keepHost: true }),
        Story.advance("6100 millis"),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 2 }),

        // Plain LAN with keepHost=false refuses cached descriptor and re-reads (+1).
        Auth.rememberCheckedDescriptor(lan, { keepHost: false }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 3 }),

        // Cached mismatch or Option.none() forces a fresh read instead of poisoning/blocking (+2).
        Auth.rememberCheckedDescriptor(lan, { keepHost: true, environmentId: "stale-cached-id" }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 4 }),
        Auth.rememberCheckedDescriptor(lan, { keepHost: true, none: true }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 5 }),

        // Warm identity change blocks with configuration without requesting ws-ticket.
        Auth.setIdentity(lan, "impostor-env"),
        Auth.rememberCounts(lan),
        Auth.authorize(lan, {
          mode: "bearer",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(lan, { wsTicketFetchesDelta: 0 }),
        Auth.setIdentity(lan, null),
      );
    },
  );

  it.effect(
    "renews expired direct DPoP tokens, preserves structured 401 failureCause/traceId, and retries session_expired once",
    () => {
      const lan = Story.Host.define("env-auth-lan", {
        label: "LAN Auth Box",
        httpBaseUrl: "http://192.168.1.90:3773",
        dpopEnabled: true,
      });

      return Story.make({ name: "direct-dpop-renewal-and-401s", hosts: [lan] })(
        Auth.seedDirectDpop(lan, { accessToken: "expired-direct-token", expiresInMs: -1_000 }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectHttpAuthTag: "Dpop",
          expectRenewedFrom: "expired-direct-token",
        }),
        Auth.rememberCounts(lan),

        Auth.setHostFault(lan, {
          wsTicket: {
            status: 401,
            dpopFailureReason: "key_mismatch",
            traceId: "trace-dpop_proof_rejected",
            once: true,
          },
        }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            failureCause: "dpop_proof_rejected",
            traceId: "trace-dpop_proof_rejected",
          },
        }),

        Auth.setHostFault(lan, {
          wsTicket: {
            status: 401,
            credentialFailureReason: "session_revoked",
            traceId: "trace-session_revoked",
            once: true,
          },
        }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            failureCause: "session_revoked",
            traceId: "trace-session_revoked",
          },
        }),
        Auth.expectCounts(lan, { tokenExchangesDelta: 0 }),

        Auth.setHostFault(lan, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.authorize(lan, { mode: "direct-dpop" }),
        Auth.expectCounts(lan, { tokenExchangesDelta: 1 }),
      );
    },
  );

  it.effect(
    "preserves live WS across HTTP DPoP refresh and coalesces 6-way renewal despite initiator interruption",
    () => {
      const relayBox = Story.Host.define("env-relay-auth", {
        label: "Cloud Box",
        httpBaseUrl: "https://cloud-box.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-refresh-and-coalescing",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        // Live WS stays healthy (gen 1, 0 new sockets) when HTTP DPoP token expires and refreshes.
        Auth.setRelayDpop(relayBox, {
          accessToken: "expired-relay-http-token",
          expiresInMs: -1_000,
        }),
        Auth.rememberCounts(relayBox),
        Auth.fetchSessionState(relayBox, { expectAuthenticated: true }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1, socketsDelta: 0 }),
        Story.Client.expectConnected(relayBox, { generation: 1 }),

        // 6-way single-flight coalescing survives initiator interruption and guards stale rejectedAccessToken.
        Auth.setRelayDpop(relayBox, { accessToken: "expired-for-coalesce", expiresInMs: -1_000 }),
        Auth.setRelay(relayBox, { gate: "hold" }),
        Auth.rememberCounts(relayBox),
        Auth.startAttempt(relayBox, { as: "coalesce", kind: "dpop-http", count: 6 }),
        Auth.interruptFirst("coalesce"),
        Auth.setRelay(relayBox, { gate: "release" }),
        Auth.expectAttempt("coalesce", { sharedToken: { count: 5, saveAs: "coalesced" } }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1 }),

        Auth.rememberCounts(relayBox),
        Auth.authorize(relayBox, {
          mode: "dpop-http",
          rejectedAccessToken: "expired-for-coalesce",
          expectSameTokenAs: "coalesced",
        }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 0 }),
      );
    },
  );

  it.effect(
    "blocks mid-flight logout renewal without persistence and preserves manual bearer envs on sign-out",
    () => {
      const relayBox = Story.Host.define("env-relay-auth", {
        label: "Cloud Box",
        httpBaseUrl: "https://cloud-box.example.test",
        dpopEnabled: true,
      });
      const manualBox = Story.Host.define("env-manual-keep", {
        label: "Manual Box",
        httpBaseUrl: "https://manual-box.example.test",
      });

      return Story.make({
        name: "relay-logout-midflight-and-signout-cleanup",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox, manualBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerBearer(manualBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(manualBox, { minGeneration: 1 }),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        Auth.setRelayDpop(relayBox, null),
        Auth.setRelay(relayBox, { gate: "hold" }),
        Auth.rememberCounts(relayBox),
        Auth.startAttempt(relayBox, { as: "mid-logout", kind: "dpop-http" }),
        Auth.setCloudState("signed-out"),
        Auth.setRelay(relayBox, { gate: "release" }),
        Auth.expectAttempt("mid-logout", {
          failed: { tag: "ConnectionBlockedError", reason: "authentication" },
        }),
        Auth.expectCounts(relayBox, { hostHttpRequestsDelta: 0 }),
        Auth.expectDpopCache(relayBox, { relayAbsent: true }),

        Story.Relay.signOut(),
        Auth.expectRegistryState({ absent: [relayBox], present: [manualBox] }),
        Story.Client.expectConnected(manualBox),
      );
    },
  );

  it.effect(
    "adopts discovered relay environments, respects removal tombstones, and resets tombstones on sign-out",
    () => {
      const discoveredBox = Story.Host.define("env-discovered", {
        label: "Discovered Box",
        httpBaseUrl: "https://discovered.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-discovery-adoption-and-tombstones",
        hosts: [discoveredBox],
      })(
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-2"),
        Story.Relay.linkHost(discoveredBox, {
          status: "online",
          checkedAt: "2026-06-06T01:00:00.000Z",
        }),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),

        Story.Client.remove(discoveredBox),
        Story.Relay.refreshDiscovery(),
        Story.settle(12),
        Auth.expectRegistryState({ absent: [discoveredBox], removedTombstones: [discoveredBox] }),

        Story.Relay.signOut(),
        Auth.expectRegistryState({ removedTombstonesEmpty: true }),
        Story.Relay.signIn("account-2"),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),
      );
    },
  );

  const lanEndpoint = {
    httpBaseUrl: "http://192.168.1.77:3773",
    wsBaseUrl: "ws://192.168.1.77:3773",
  };
  const rotatedRelay = "https://deep-relay-v2.example.test";
  const lanBox = Story.Host.define("env-dpop-lan", {
    label: "LAN DPoP Box",
    httpBaseUrl: "https://deep-relay.example.test",
    aliasOrigins: [lanEndpoint.httpBaseUrl, rotatedRelay],
    dpopEnabled: true,
  });
  const learnedLan = (name: string) =>
    Story.make({
      name,
      initialCloudAccount: { accountId: "account-1" },
      hosts: [lanBox],
    });
  const connectRelay = () => [
    Story.Relay.linkHost(lanBox),
    Story.Client.registerRelay(lanBox),
    Story.Client.awaitConnected(lanBox, { minGeneration: 1 }),
  ];
  const uncachedRelay = () => [...connectRelay(), Auth.setRelayDpop(lanBox, null)];
  const expectLanMint = (...steps: Array<StoryStep>) => {
    let previousToken: string | undefined;
    let requestStart: number;
    let proofStart: number;
    let bootstrapStart: number;
    return [
      Story.do("mark the start of the LAN mint", (state) => {
        previousToken = state.storage.dpopTokens.get(lanBox.environmentId)?.accessToken;
        requestStart = state.host(lanBox).httpRequests.length;
        proofStart = state.dpopSigner.proofs.length;
        bootstrapStart = state.relay.bootstrapCredentials.length;
      }),
      ...steps,
      Story.do("verify the LAN mint and saved relay endpoint", (state) => {
        const url = `${lanEndpoint.httpBaseUrl}/oauth/token`;
        const requests = state.host(lanBox).httpRequests.slice(requestStart);
        const proofs = state.dpopSigner.proofs
          .slice(proofStart)
          .filter((p) => p.url.endsWith("/oauth/token"));
        const credentials = state.relay.bootstrapCredentials.slice(bootstrapStart);
        expect(credentials).toHaveLength(1);
        expect(proofs).toMatchObject([{ method: "POST", url }]);
        const exchange = requests.findIndex((r) => r.pathname === "/oauth/token");
        expect(requests[exchange]).toMatchObject({
          method: "POST",
          url,
          headers: { dpop: proofs[0]!.proof },
        });
        expect(new URLSearchParams(requests[exchange]!.body ?? "").get("subject_token")).toBe(
          credentials[0],
        );
        expect(requests[exchange - 1]).toMatchObject({
          method: "GET",
          url: `${lanEndpoint.httpBaseUrl}/.well-known/t3/environment`,
          cache: "no-store",
        });
        const cached = state.storage.dpopTokens.get(lanBox.environmentId);
        expect(cached?.endpoint.httpBaseUrl).toBe(lanBox.options.httpBaseUrl);
        expect(cached?.accessToken).not.toBe(previousToken);
      }),
    ];
  };

  it.effect(
    "reuses cached relay DPoP over learned LAN and refuses token leak on impersonated LAN origin",
    () => {
      const box = lanBox;
      return learnedLan("learned-lan-dpop-reuse-and-pinning")(
        ...connectRelay(),

        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "dpop",
          directEndpoint: lanEndpoint,
          expectHttpBaseUrl: lanEndpoint.httpBaseUrl,
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),

        Auth.saveRelayToken(box, "before-impostor"),
        Auth.setIdentity(box, "someone-else", { origin: lanEndpoint.httpBaseUrl }),
        Auth.rememberCounts(box, { origin: lanEndpoint.httpBaseUrl }),
        Auth.authorize(box, { mode: "dpop", directEndpoint: lanEndpoint, expectFailure: {} }),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0, origin: lanEndpoint.httpBaseUrl }),
        Auth.expectDpopCache(box, { relaySameAs: "before-impostor" }),
        Auth.setIdentity(box, null, { origin: lanEndpoint.httpBaseUrl }),
      );
    },
  );

  it.effect("mints a learned LAN connection token at the LAN address after cloud bootstrap", () =>
    learnedLan("learned-lan-mint")(
      ...uncachedRelay(),
      Auth.rememberCounts(lanBox),
      ...expectLanMint(Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint })),
      Auth.expectCounts(lanBox, {
        relayConnectsDelta: 1,
        descriptorFetchesDelta: 2,
        tokenExchangesDelta: 1,
      }),
      Auth.setHostFault(lanBox, {
        wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
      }),
      ...expectLanMint(Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint })),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 2, tokenExchangesDelta: 2 }),
    ),
  );

  it.effect("withholds the bootstrap credential when the LAN host changes during bootstrap", () =>
    learnedLan("learned-lan-changed-host")(
      Story.Relay.linkHost(lanBox),
      Auth.setRelay(lanBox, { gate: "hold" }),
      Auth.rememberCounts(lanBox),
      Auth.startAttempt(lanBox, { as: "lan", kind: "dpop", directEndpoint: lanEndpoint }),
      Story.settle(),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 1, descriptorFetchesDelta: 1 }),
      Auth.setIdentity(lanBox, "someone-else", { origin: lanEndpoint.httpBaseUrl }),
      Auth.setRelay(lanBox, { gate: "release" }),
      Auth.expectAttempt("lan", { failed: { reason: "configuration" } }),
      Auth.expectCounts(lanBox, { tokenExchangesDelta: 0, wsTicketFetchesDelta: 0 }),
      Story.do("no token proof for a mismatched host", (state) => {
        expect(state.dpopSigner.proofs.some((proof) => proof.url.endsWith("/oauth/token"))).toBe(
          false,
        );
      }),
    ),
  );

  it.effect("keeps the rotated relay endpoint when an older LAN mint finishes last", () =>
    learnedLan("learned-lan-relay-rotation")(
      ...uncachedRelay(),
      Story.HttpAuth.setTokenExchange(lanBox, { stall: true }),
      Auth.startAttempt(lanBox, { as: "lan", kind: "dpop", directEndpoint: lanEndpoint }),
      Story.HttpAuth.awaitRequest(lanBox, "token"),
      Auth.setHostFault(lanBox, { tokenExchange: null }),
      Story.Relay.linkHost(lanBox, { httpBaseUrl: rotatedRelay }),
      Auth.authorize(lanBox, { mode: "dpop-http", saveTokenAs: "rotated" }),
      Auth.expectAttempt("lan", "pending"),
      Story.HttpAuth.setTokenExchange(lanBox, null),
      Auth.expectAttempt("lan", { sharedToken: { count: 1 } }),
      Auth.expectDpopCache(lanBox, { relaySameAs: "rotated" }),
      Story.HttpAuth.respond(lanBox, "session", { kind: "ok" }),
      Story.HttpAuth.fetch(lanBox, "session"),
      Story.HttpAuth.expectSuccess(Story.HttpAuth.SESSION),
      Story.HttpAuth.expectLastCall({
        urls: [`${rotatedRelay}/api/auth/session`],
        relayConnects: 0,
      }),
    ),
  );

  it.effect("reuses a relay rotation committed by another runtime during a LAN save", () => {
    let winner: string | undefined;
    return learnedLan("learned-lan-concurrent-relay-rotation")(
      ...uncachedRelay(),
      Auth.rememberCounts(lanBox),
      Story.HttpAuth.setTokenExchange(lanBox, { stall: true }),
      Auth.startAttempt(lanBox, { as: "lan", kind: "dpop", directEndpoint: lanEndpoint }),
      Story.HttpAuth.awaitRequest(lanBox, "token"),
      Story.Relay.linkHost(lanBox, { httpBaseUrl: rotatedRelay }),
      Story.do("rotate in another runtime between the local check and save", (state) => {
        state.storage.beforeRemoteTokenPut = Effect.gen(function* () {
          state.storage.beforeRemoteTokenPut = undefined;
          const other = yield* Authorization.RemoteEnvironmentAuthorization;
          const result = yield* other.authorizeDpopHttp({
            expectedEnvironmentId: lanBox.environmentId,
          });
          winner = result.httpAuthorization.accessToken;
        }).pipe(
          Effect.provide(
            Authorization.layerWithOptions().pipe(
              Layer.provide([state.runtimeLayer(), state.platform.makeLayer()]),
            ),
          ),
        );
      }),
      Story.HttpAuth.setTokenExchange(lanBox, null),
      Auth.expectAttempt("lan", { sharedToken: { count: 1, saveAs: "lan-only" } }),
      Auth.authorize(lanBox, { mode: "dpop-http", expectDifferentTokenFrom: "lan-only" }),
      Story.do("keep the saved relay credential and endpoint together", (state) => {
        const saved = state.storage.dpopTokens.get(lanBox.environmentId);
        expect(saved?.endpoint.httpBaseUrl).toBe(rotatedRelay);
        expect(winner !== undefined && saved?.accessToken === winner).toBe(true);
      }),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 2, tokenExchangesDelta: 2 }),
    );
  });

  const connectLan = () => [
    ...connectRelay(),
    Auth.setRelayDpop(lanBox, { expiresInMs: 120_000 }),
    Story.Connection.pushDiscovery(lanBox, {
      directEndpoints: [{ httpBaseUrl: lanEndpoint.httpBaseUrl, kind: "lan" }],
    }),
    Story.Client.awaitConnected(lanBox, { minGeneration: 2 }),
    Story.Connection.expectState(lanBox, {
      prepared: { httpBaseUrlContains: lanEndpoint.httpBaseUrl },
    }),
    Auth.rememberCounts(lanBox),
  ];

  it.effect("renews a rejected HTTP token at the learned LAN address", () =>
    learnedLan("learned-lan-http")(
      ...connectLan(),
      Story.HttpAuth.respond(lanBox, "session", { kind: "unauthenticated-once-then-ok" }),
      ...expectLanMint(Story.HttpAuth.fetch(lanBox, "session", { auth: "current-prepared" })),
      Story.HttpAuth.expectSuccess(Story.HttpAuth.SESSION),
      Story.HttpAuth.expectLastCall({
        urls: [
          `${lanEndpoint.httpBaseUrl}/api/auth/session`,
          `${lanEndpoint.httpBaseUrl}/api/auth/session`,
        ],
        relayConnects: 1,
        freshDpopTokenOnRetry: true,
      }),
    ),
  );

  it.effect("renews a live socket at the learned LAN address before expiry", () =>
    learnedLan("learned-lan-live-renewal")(
      ...connectLan(),
      ...expectLanMint(Story.advance("60 seconds")),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 1, tokenExchangesDelta: 1, socketsDelta: 0 }),
    ),
  );

  it.effect(
    "recovers from cached relay 401 eviction and 503 rotated tunnel refresh, and blocks wrong-envId relay connect",
    () => {
      const box = Story.Host.define("env-dpop-relay-recovery", {
        label: "Relay Recovery Box",
        httpBaseUrl: "https://deep-relay.example.test",
        aliasOrigins: ["https://deep-relay-v2.example.test"],
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-401-503-and-envid-guard",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // 401 session_expired evicts cached relay token and re-connects once.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.authorize(box, { mode: "dpop" }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // 503 triggers rotated tunnel refresh via relay /connect.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, { wsTicket: { status: 503, once: true } }),
        Auth.setRelay(box, {
          endpoint: {
            httpBaseUrl: "https://deep-relay-v2.example.test",
            wsBaseUrl: "wss://deep-relay-v2.example.test",
          },
        }),
        Auth.authorize(box, {
          mode: "dpop",
          expectHttpBaseUrl: "https://deep-relay-v2.example.test",
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // Wrong environmentId from relay /connect blocks with configuration without touching host.
        Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { environmentIdOverride: "wrong-relay-env" }),
        Auth.authorize(box, {
          mode: "dpop",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(box, { hostHttpRequestsDelta: 0 }),
        Auth.setRelay(box, { environmentIdOverride: null }),
      );
    },
  );

  it.effect(
    "preserves live WS on failed HTTP DPoP refresh, evicts failed coalesced flights, handles session-pending, and isolates cloud accounts",
    () => {
      const box = Story.Host.define("env-dpop-faults", {
        label: "Fault DPoP Box",
        httpBaseUrl: "https://deep-relay.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-failure-isolation-and-accounts",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // Failing HTTP DPoP refresh leaves live WS intact (gen 1, 0 new sockets).
        Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { connectFault: { kind: "unavailable", status: 503 } }),
        Auth.fetchSessionState(box, { expectFailure: true }),
        Auth.expectCounts(box, { socketsDelta: 0 }),
        Story.Client.expectConnected(box, { generation: 1 }),

        // 6-way failed renewal shares 1 relay call and evicts the failed flight so recovery succeeds.
        Auth.rememberCounts(box),
        Auth.startAttempt(box, { as: "fail-batch", kind: "dpop-http", count: 6 }),
        Auth.expectAttempt("fail-batch", { failed: {} }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelay(box, { connectFault: null }),
        Auth.authorize(box, { mode: "dpop-http", expectTruthyToken: true }),

        // Pending cloud session surfaces transient session-pending; account switch isolates tokens.
        Auth.setRelayDpop(box, null),
        Auth.setCloudState("pending"),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectFailure: { tag: "ConnectionTransientError", reason: "session-pending" },
        }),
        Story.advance("30 seconds"),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectFailure: {
            tag: "ConnectionTransientError",
            reason: "session-pending",
            failureCause: "sign_in_missing",
          },
        }),
        Story.Relay.signIn("account-1"),
        Auth.authorize(box, { mode: "dpop-http", saveTokenAs: "acct-1" }),
        Story.Relay.signIn("account-2"),
        Auth.authorize(box, { mode: "dpop-http", expectDifferentTokenFrom: "acct-1" }),
      );
    },
  );

  it.effect(
    "runs proactive relay DPoP renewal 60s before expiry and retries after 5s on 503",
    () => {
      const box = Story.Host.define("env-dpop-proactive-relay", {
        label: "Proactive Relay Box",
        httpBaseUrl: "https://deep-relay.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "proactive-relay-dpop-renewal",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Auth.setRelayDpop(box, { expiresInMs: 120_000 }),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { connectFault: { kind: "unavailable", status: 503 } }),
        Auth.startProactiveRenewal(box, { mode: "relay" }),
        Story.advance("59 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),
        Story.advance("1 second"),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelay(box, { connectFault: null }),
        Story.advance("5 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 2 }),
      );
    },
  );

  it.effect(
    "runs proactive direct DPoP renewal and keeps retrying past expiry until host recovers",
    () => {
      const box = Story.Host.define("env-dpop-proactive-direct", {
        label: "Proactive Direct Box",
        httpBaseUrl: "https://deep-direct.example.test",
        dpopEnabled: true,
      });
      const directRenewId = `direct-renew:${box.environmentId}`;

      return Story.make({ name: "proactive-direct-dpop-renewal", hosts: [box] })(
        Auth.seedDirectDpop(box, {
          connectionId: directRenewId,
          accessToken: "direct-expiring-token",
          expiresInMs: 90_000,
        }),
        Auth.rememberCounts(box),
        Auth.setHostFault(box, { tokenExchange: { networkError: true } }),
        Auth.startProactiveRenewal(box, { mode: "direct", connectionId: directRenewId }),
        Story.advance("30 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.rememberCounts(box),
        Story.advance("70 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.setHostFault(box, { tokenExchange: null }),
        Story.advance("60 seconds"),
        Auth.expectDpopCache(box, {
          connectionId: directRenewId,
          directRenewedFrom: "direct-expiring-token",
        }),
      );
    },
  );
});
