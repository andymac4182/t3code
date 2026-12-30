import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SealedMachine } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Layer from "effect/Layer";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "../src/connection/catalog.ts";
import { BearerConnectionTarget } from "../src/connection/model.ts";
import { sealedConnectionId } from "../src/connection/routes.ts";
import type { MarkedText } from "../src/errors/translatable.ts";
import { ClientCapabilities, Persistence } from "../src/platform/index.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth, Connection, Onboarding } = Story;

describe("Spec: Onboarding, Pairing, SSH, and Direct Pairing", () => {
  it.effect(
    "negotiates DPoP pairing with restricted scopes, adds multi-route LAN pairing, and normalizes bearer URL updates",
    () => {
      const hostA = Story.Host.define("env-pair-a", {
        label: "Studio Mac",
        httpBaseUrl: "https://studio.example.test",
        aliasOrigins: ["http://192.168.1.40:3773"],
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
          sessionKeyPairing: true,
        },
        pairingTokens: {
          "read-only-code": { scopes: ["orchestration:read"] },
        },
      });

      return Story.make({ name: "pairing-dpop-multiroute-and-url-update", hosts: [hostA] })(
        Story.Client.pair(hostA, { pairingCode: "read-only-code" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Onboarding.expectTokenExchangeRequest(hostA, {
          subjectToken: "read-only-code",
          omitScope: true,
          clientLabel: "Test Client",
          clientDeviceType: "desktop",
          clientOs: "macos",
        }),
        Onboarding.expectStorage(hostA, { credential: { tag: "DpopConnectionCredential" } }),

        // Targeted multi-route pairing adds LAN route.
        Story.Client.pair(hostA, {
          host: "http://192.168.1.40:3773",
          pairingCode: "lan-code",
          expectedEnvironmentId: hostA.environmentId,
        }),
        Onboarding.expectStorage(hostA, { routeCount: 2 }),

        // Pure URL update preserves connectionId, label, environmentId, and existing credential.
        Onboarding.expectBearerUrlUpdate(hostA, {
          httpBaseUrl: "https://moved.example.test/some/path",
          expectedHttpBaseUrl: "https://moved.example.test/",
          expectedWsBaseUrl: "wss://moved.example.test/",
        }),
      );
    },
  );

  it.effect(
    "blocks pairing for protocol-incompatible, hijacked, or 401-rejected hosts while allowing self-updatable outdated hosts",
    () => {
      const hostA = Story.Host.define("env-pair-a", {
        label: "Studio Mac",
        httpBaseUrl: "https://studio.example.test",
        dpopEnabled: true,
      });
      const attacker = Story.Host.define("env-attacker-backing", {
        label: "Attacker",
        httpBaseUrl: "https://attacker.example.test",
      });
      const outdated = Story.Host.define("env-outdated-pair", {
        label: "Future Server",
        httpBaseUrl: "https://future.example.test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
      });
      const selfUpdatable = Story.Host.define("env-self-update", {
        label: "Older Self-Updatable",
        httpBaseUrl: "https://older.example.test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION - 1,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          serverSelfUpdate: "boot-service",
        },
      });

      return Story.make({
        name: "pairing-security-and-compatibility-guards",
        hosts: [hostA, attacker, outdated, selfUpdatable],
      })(
        Story.Client.pair(hostA, { pairingCode: "init-code" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),

        // Protocol-incompatible host refuses before calling /oauth/token.
        Onboarding.expectPairBlocked(outdated, {
          pairingCode: "unused-code",
          reason: "unsupported",
          expectZeroTokenExchanges: true,
        }),

        // Untargeted hijack: attacker advertising hostA's environmentId is rejected without calling /oauth/token.
        Auth.setIdentity(attacker, hostA.environmentId),
        Onboarding.expectPairBlocked(attacker, {
          pairingCode: "hijack-code",
          reason: "configuration",
          expectZeroTokenExchanges: true,
        }),

        // Failed 401 preserves traceId and leaves disabled entry untouched.
        Story.Client.setEnabled(hostA, false),
        Story.Host.configure(hostA, "401 /oauth/token once", (h) =>
          h.setTokenExchangeBehavior({ status: 401, traceId: "trace-bad-code", once: true }),
        ),
        Onboarding.expectPairBlocked(hostA, {
          pairingCode: "bad-code",
          expectedEnvironmentId: hostA.environmentId,
          reason: "authentication",
          traceId: "trace-bad-code",
        }),
        Connection.expectStorage(hostA, { disabled: true }),

        // Outdated self-updatable host can be paired without unsupported rejection.
        Story.Client.pair(selfUpdatable, { pairingCode: "self-update-code" }),
        Connection.expectEntry(selfUpdatable, { unsupported: false }),
      );
    },
  );

  it.effect(
    "upgrades learned LAN route via pairDirectly and revokes pairing link on wrong-machine impersonation",
    () => {
      const relayHost = Story.Host.define("env-pair-relay", {
        label: "Relay Studio",
        httpBaseUrl: "https://relay-studio.example.test",
        aliasOrigins: ["http://192.168.1.44:3773"],
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
          sessionKeyPairing: true,
        },
      });

      return Story.make({
        name: "pair-directly-over-t3-connect",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayHost],
      })(
        Story.Relay.linkHost(relayHost, { httpBaseUrl: "https://relay-studio.example.test" }),
        Story.Client.registerRelay(relayHost),
        Story.Client.awaitConnected(relayHost, { minGeneration: 1 }),
        Connection.pushDiscovery(relayHost, {
          directEndpoints: [{ httpBaseUrl: "http://192.168.1.44:3773", kind: "lan" }],
        }),
        Story.settle(12),

        Auth.setIdentity(relayHost, "someone-else", { origin: "http://192.168.1.44:3773" }),
        Onboarding.pairDirectly(relayHost, {
          expectFailure: true,
          expectRevokedPairingLinks: ["link-1"],
        }),

        Auth.setIdentity(relayHost, null, { origin: "http://192.168.1.44:3773" }),
        Onboarding.pairDirectly(relayHost),
        Onboarding.expectRoutes(relayHost, { pairedOverConnect: true }),
      );
    },
  );

  it.effect("tries T3 Connect when SSH preparation used the entire setup budget", () => {
    const host = Story.Host.define("env-ssh-fallback", {
      label: "Devbox",
      httpBaseUrl: "https://devbox.example.test",
      dpopEnabled: true,
      acceptedBearerTokens: ["ssh-token"],
    });

    const expectFallback = () => [
      Story.advance("30 seconds"),
      Connection.expectState(host, { failure: { reason: "timeout" } }),
      // Keep SSH stalled for the retry too.
      Onboarding.configureSsh(host, { prepare: { firstAttemptDelay: "4 minutes" } }),
      Connection.stepUntil(host, { step: "1 second", maxSteps: 15, connected: true }),
      Connection.expectState(host, {
        phase: "connected",
        prepared: { targetTag: "RelayConnectionTarget" },
      }),
    ];

    return Story.make({
      name: "ssh-prepare-timeout-fallback",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    })(
      Story.Relay.linkHost(host),
      Story.Client.registerRelay(host),
      Story.Client.awaitConnected(host),
      Onboarding.configureSsh(host, {
        provision: { label: "Devbox", bearerToken: "ssh-token" },
        prepare: { firstAttemptDelay: "4 minutes" },
      }),
      Onboarding.registerSsh({ expectedEnvironmentId: host.environmentId }),
      Connection.expectEntry(host, { targetTag: "SshConnectionTarget", alternateRouteCount: 1 }),
      Story.Client.awaitPhase(host, "connecting"),
      ...expectFallback(),
      // Even a relay cooling down from a brief drop must get another turn.
      Story.Host.dropSockets(host),
      Connection.stepUntil(host, { step: "1 second", maxSteps: 5, phase: "connecting" }),
      ...expectFallback(),
    );
  });

  it.effect(
    "uses only T3 Connect once the organization forbids direct pairing, also for saved machines",
    () => {
      let denial: MarkedText | null = null;
      const paired = Story.Host.define("env-managed-paired", {
        label: "Paired Mac",
        httpBaseUrl: "https://paired.example.test",
        dpopEnabled: true,
      });
      const connected = Story.Host.define("env-managed-relay", {
        label: "Connect Studio",
        httpBaseUrl: "https://connect.example.test",
        dpopEnabled: true,
      });
      const unpaired = Story.Host.define("env-managed-new", {
        label: "New Mac",
        httpBaseUrl: "https://new.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "managed-app-forbids-direct-pairing",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [paired, connected, unpaired],
        extraLayer: Layer.sync(ClientCapabilities.DirectPairingDenial, () => denial),
      })(
        Story.Relay.linkHost(connected, { httpBaseUrl: "https://connect.example.test" }),
        Story.Client.registerRelay(connected),
        Story.Client.pair(paired, { pairingCode: "init-code" }),
        Story.Client.awaitConnected(paired, { minGeneration: 1 }),

        {
          label: "the organization forbids direct pairing",
          run: () => Effect.sync(() => void (denial = ["Not allowed."])),
        },
        Story.Client.restart(),
        Story.Client.awaitConnected(connected, { minGeneration: 1 }),
        Story.Client.awaitPhase(paired, "blocked"),
        Onboarding.expectPairBlocked(unpaired, {
          pairingCode: "unused-code",
          reason: "permission",
          expectZeroTokenExchanges: true,
        }),
      );
    },
  );

  it.effect(
    "rolls back mismatched SSH provision and connects after 4-minute slow prepare rotating bearer token",
    () => {
      const sshHost = Story.Host.define("env-ssh-1", {
        label: "SSH Devbox",
        httpBaseUrl: "http://127.0.0.1:4100",
        acceptedBearerTokens: ["ssh-token-1", "ssh-token-2"],
      });

      return Story.make({ name: "ssh-provision-rollback-and-slow-prepare", hosts: [sshHost] })(
        // Provision mismatch rolls back and calls finishTunnelClaim(false).
        Onboarding.configureSsh(sshHost, {
          provision: {
            environmentId: "wrong-ssh-env",
            label: "Wrong SSH",
            bearerToken: "unused-ssh-token",
          },
        }),
        Onboarding.registerSsh({
          expectedEnvironmentId: sshHost.environmentId,
          expectFailure: true,
        }),
        Onboarding.expectSsh({ tunnelClaims: [false] }),
        Onboarding.expectStorage(sshHost, { routeCount: 0 }),

        // Successful provision retains tunnel claim and connects after 4-minute slow prepare rotating token.
        Onboarding.configureSsh(sshHost, {
          provision: { label: "SSH Devbox", bearerToken: "ssh-token-1" },
          prepare: { firstAttemptDelay: "4 minutes", firstAttemptBearerToken: "ssh-token-2" },
        }),
        Onboarding.registerSsh(),
        Onboarding.expectSsh({ tunnelClaims: [false, true] }),
        Story.advance("4 minutes"),
        Story.advance("1 second"),
        Story.Client.awaitConnected(sshHost, { minGeneration: 1 }),
        Onboarding.expectSsh({ prepareOffer: [0, "ssh-token-1"] }),
        Onboarding.expectStorage(sshHost, { storedBearerToken: "ssh-token-2" }),
      );
    },
  );

  it.effect(
    "revokes PR routing consent atomically on SSH hostname change and cleans up state on removal",
    () => {
      const sshHost = Story.Host.define("env-ssh-pr", {
        label: "SSH Devbox",
        httpBaseUrl: "http://127.0.0.1:4101",
        acceptedBearerTokens: ["ssh-token-1", "ssh-token-2"],
      });

      return Story.make({ name: "ssh-pr-consent-revocation-and-teardown", hosts: [sshHost] })(
        Onboarding.configureSsh(sshHost, {
          provision: { label: "SSH Devbox", bearerToken: "ssh-token-1" },
          prepare: {
            firstAttemptBearerToken: "ssh-token-2",
            renameHostnameAtAttempt: { attempt: 3, hostname: "renamed-devbox.internal" },
          },
        }),
        Onboarding.registerSsh(),
        Story.Client.awaitConnected(sshHost, { minGeneration: 1 }),

        Connection.setPrRoutingPermission(sshHost, "read-write"),
        Connection.expectEntry(sshHost, { prRoutingPermission: "read-write" }),

        // Attempt 2: unchanged hostname preserves read-write permission.
        Onboarding.prepareRoute(sshHost),
        Connection.expectEntry(sshHost, { prRoutingPermission: "read-write" }),
        Onboarding.expectSsh({ prepareOffer: [1, "ssh-token-2"] }),

        // Attempt 3: hostname change while permission store fails rolls back profile and keeps read-write.
        Connection.injectStorageFault({
          hook: "prPermissionWrite",
          message: "permission store locked",
        }),
        Onboarding.prepareRoute(sshHost, { expectFailure: true }),
        Connection.expectEntry(sshHost, { prRoutingPermission: "read-write" }),
        Onboarding.expectStorage(sshHost, { sshProfileHostname: "devbox.internal" }),

        // Attempt 4: recovered permission store revokes consent to "off" and updates profile hostname.
        Connection.injectStorageFault({ hook: "prPermissionWrite", clear: true }),
        Onboarding.prepareRoute(sshHost),
        Connection.expectEntry(sshHost, { prRoutingPermission: "off" }),
        Onboarding.expectStorage(sshHost, { sshProfileHostname: "renamed-devbox.internal" }),

        // Explicit removal deletes profile, credential, DPoP cache, and calls ssh.disconnect.
        Onboarding.seedStaleDpopToken(sshHost),
        Story.Client.remove(sshHost),
        Onboarding.expectStorage(sshHost, { removedCleanly: { expectedSshDisconnects: 1 } }),
      );
    },
  );

  it.effect(
    "falls back to bearer on legacy hosts, clears flags on re-pair, protects platform primary, and rejects duplicate SSH",
    () => {
      const legacyHost = Story.Host.define("env-legacy-no-renew", {
        label: "Legacy No-Renew",
        httpBaseUrl: "https://legacy-norenew.example.test",
        capabilities: {
          repositoryIdentity: true,
          sessionKeyPairing: false,
          accessTokenRenewal: false,
        },
      });
      const primaryHost = Story.Host.define("env-platform-primary", {
        label: "Local Primary",
        httpBaseUrl: "http://127.0.0.1:4100",
      });

      return Story.make({
        name: "onboarding-fallbacks-and-duplicate-guards",
        hosts: [legacyHost, primaryHost],
      })(
        // Older host without accessTokenRenewal falls back to BearerConnectionCredential.
        Story.Client.pair(legacyHost, { pairingCode: "legacy-code" }),
        Onboarding.expectStorage(legacyHost, { someCredentialTag: "BearerConnectionCredential" }),

        // Re-pairing a disabled + unsupported environment re-enables it and clears compatibility flags.
        Story.Client.setEnabled(legacyHost, false),
        Connection.setCompatibility(legacyHost, {
          reason: "unsupported",
          detail: "Update server",
          serverUpdateRequired: true,
        }),
        Story.Client.pair(legacyHost, { pairingCode: "re-pair-code" }),
        Connection.expectEntry(legacyHost, { enabled: true, unsupported: false }),
        Onboarding.expectRoutes(legacyHost, { serverUpdateRequiredCleared: true }),

        // Pairing an ID owned by a platform-managed primary leaves it untouched.
        Story.Client.setPlatformPrimary(primaryHost),
        Story.Client.awaitConnected(primaryHost),
        Story.Client.pair(primaryHost, { pairingCode: "primary-code" }),
        Connection.expectEntry(primaryHost, {
          targetTag: "PrimaryConnectionTarget",
          alternateRouteCount: 0,
        }),

        // Untargeted registerSsh matching an already-saved env blocks without mutating and releases tunnel claim.
        Onboarding.configureSsh(legacyHost, {
          provision: {
            label: "Legacy SSH",
            bearerToken: "ssh-dup-token",
            wsBaseUrl: "wss://legacy-norenew.example.test",
            pairingToken: "ssh-dup-pair",
            tunnelClaim: "claim-dup",
          },
        }),
        Onboarding.registerSsh({ alias: "legacy-ssh", expectFailure: true }),
        Onboarding.expectSsh({ tunnelClaims: [false] }),
      );
    },
  );

  it.effect(
    "refuses pairDirectly without minting pairing tokens when sessionKeyPairing is absent or manual route is active",
    () => {
      const hybridHost = Story.Host.define("env-hybrid", {
        label: "Hybrid Box",
        httpBaseUrl: "https://hybrid-relay.example.test",
        aliasOrigins: ["http://192.168.1.88:3773", "http://192.168.1.98:3773"],
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
          sessionKeyPairing: true,
        },
      });

      return Story.make({
        name: "pair-directly-security-boundaries",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [hybridHost],
      })(
        Story.Relay.linkHost(hybridHost, { httpBaseUrl: "https://hybrid-relay.example.test" }),
        Story.Client.registerRelay(hybridHost),
        Story.Client.awaitConnected(hybridHost, { minGeneration: 1 }),
        Connection.pushDiscovery(hybridHost, {
          directEndpoints: [{ httpBaseUrl: "http://192.168.1.88:3773", kind: "lan" }],
        }),
        Story.settle(12),

        // Host without sessionKeyPairing capability refuses pairDirectly without minting a token.
        Story.Host.configure(hybridHost, "disable sessionKeyPairing", (h) => {
          h.descriptor = {
            ...h.descriptor,
            capabilities: { ...h.descriptor.capabilities, sessionKeyPairing: false },
          };
        }),
        Story.advance("7 seconds"),
        Story.Client.reconnect(hybridHost),
        Onboarding.pairDirectly(hybridHost, { expectFailure: true, expectZeroPairingMints: true }),

        // Active manual bearer route also refuses pairDirectly without minting a token.
        Story.Host.configure(hybridHost, "enable sessionKeyPairing", (h) => {
          h.descriptor = {
            ...h.descriptor,
            capabilities: { ...h.descriptor.capabilities, sessionKeyPairing: true },
          };
        }),
        Story.Client.registerBearer(hybridHost, {
          connectionId: `bearer:manual:${hybridHost.environmentId}`,
          httpBaseUrl: "http://192.168.1.98:3773",
          wsBaseUrl: "ws://192.168.1.98:3773",
          bearerToken: "manual-tok",
          label: "Hybrid Box",
        }),
        Story.Client.awaitConnected(hybridHost),
        Onboarding.pairDirectly(hybridHost, { expectFailure: true, expectZeroPairingMints: true }),
      );
    },
  );

  it.effect(
    "preserves manual routes on hybrid sign-out, removes t3-connect paired env, and rejects stale directPairing generations",
    () => {
      const hybridHost = Story.Host.define("env-hybrid", {
        label: "Hybrid Box",
        httpBaseUrl: "https://hybrid-relay.example.test",
        aliasOrigins: ["http://192.168.1.98:3773"],
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
          sessionKeyPairing: true,
        },
      });
      const pairedConnectHost = Story.Host.define("env-paired-connect", {
        label: "Paired-Over-Connect",
        httpBaseUrl: "https://paired-connect.example.test",
        aliasOrigins: ["http://192.168.1.89:3773"],
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
          sessionKeyPairing: true,
        },
      });

      return Story.make({
        name: "hybrid-signout-and-stale-direct-pairing",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [hybridHost, pairedConnectHost],
      })(
        Story.Relay.linkHost(hybridHost, { httpBaseUrl: "https://hybrid-relay.example.test" }),
        Story.Relay.linkHost(pairedConnectHost, {
          httpBaseUrl: "https://paired-connect.example.test",
        }),
        Story.Client.registerRelay(hybridHost),
        Story.Client.registerBearer(hybridHost, {
          connectionId: `bearer:manual:${hybridHost.environmentId}`,
          httpBaseUrl: "http://192.168.1.98:3773",
          wsBaseUrl: "ws://192.168.1.98:3773",
          bearerToken: "manual-tok",
          label: "Hybrid Box",
        }),
        Story.Client.registerRelay(pairedConnectHost),
        Story.Client.awaitConnected(pairedConnectHost, { minGeneration: 1 }),
        Connection.pushDiscovery(pairedConnectHost, {
          directEndpoints: [{ httpBaseUrl: "http://192.168.1.89:3773", kind: "lan" }],
        }),
        Story.settle(12),
        Onboarding.rememberRelayGeneration(pairedConnectHost, "before-signout"),
        Onboarding.pairDirectly(pairedConnectHost),

        Story.Relay.signOut(),
        Connection.expectEntry(pairedConnectHost, { present: false }),
        Onboarding.expectRoutes(hybridHost, {
          includes: ["BearerConnectionTarget"],
          excludes: ["RelayConnectionTarget"],
        }),

        Story.Relay.signIn("account-1"),
        Story.Client.registerRelay(pairedConnectHost),
        Onboarding.expectStaleDirectPairingRejected(pairedConnectHost, {
          rememberedKey: "before-signout",
          httpBaseUrl: "http://192.168.1.89:3773",
          wsBaseUrl: "ws://192.168.1.89:3773",
        }),
      );
    },
  );

  it.effect(
    "retires an admitted sealed link on identity, route, code and persistence failures",
    () => {
      const desk = Story.Host.define("desk", {
        label: "Desk",
        httpBaseUrl: "https://desk.example.test",
        aliasOrigins: ["http://127.0.0.1:5123"],
        dpopEnabled: true,
        capabilities: { repositoryIdentity: true, connectionProbe: true, accessTokenRenewal: true },
      });
      const machine = { hostname: "desk.example.test", key: "k".repeat(43) };
      const pairingUrl = `agentuplink-sealed-0://${machine.hostname}/${machine.key}.${"s".repeat(43)}#token=code`;
      return Story.make({ name: "abandon-sealed-link", hosts: [desk] })(
        Story.Client.pair(desk, { pairingCode: "ordinary" }),
        Story.Client.awaitConnected(desk, { minGeneration: 1 }),
        Onboarding.configureSealed({
          httpBaseUrl: "http://127.0.0.1:5123/",
          wsBaseUrl: "ws://127.0.0.1:5123/",
        }),
        Story.do(
          "reject an unknown route and a mismatched environment before spending the code",
          (state) =>
            Effect.gen(function* () {
              const onboarding = state.onboarding();
              expect((yield* Effect.flip(onboarding.registerPairing({ pairingUrl })))._tag).toBe(
                "ConnectionBlockedError",
              );
              yield* Effect.flip(
                onboarding.registerPairing({
                  pairingUrl,
                  expectedEnvironmentId: EnvironmentId.make("other"),
                }),
              );
              expect(state.platform.sealed.closed).toEqual([machine, machine]);
            }),
        ),
        Story.do(
          "abandon the listener after a failed code, canceled exchange or failed save",
          (state) =>
            Effect.gen(function* () {
              const host = state.host(desk);
              const pair = state
                .onboarding()
                .registerPairing({ pairingUrl, expectedEnvironmentId: desk.environmentId });
              host.setTokenExchangeBehavior({ status: 401, once: true });
              expect((yield* Effect.flip(pair))._tag).toBe("ConnectionBlockedError");
              const gate = yield* Deferred.make<void>();
              const requests = yield* Queue.unbounded<number>();
              host.setTokenExchangeBehavior({ gate, requests });
              const pending = yield* pair.pipe(Effect.forkChild);
              yield* Queue.take(requests);
              yield* Fiber.interrupt(pending);
              yield* Deferred.succeed(gate, undefined);
              host.setTokenExchangeBehavior(null);
              const failed = new Persistence.ConnectionPersistenceError({
                operation: "register-connection",
                message: "write failed",
              });
              state.storage.beforeRegister = () => Effect.fail(failed);
              expect(yield* Effect.flip(pair)).toBe(failed);
              state.storage.beforeRegister = undefined;
              expect(state.platform.sealed.closed).toEqual([
                machine,
                machine,
                machine,
                machine,
                machine,
              ]);
              expect(
                state.storage.credentials.has(sealedConnectionId(desk.environmentId, machine)),
              ).toBe(false);
            }),
        ),
        Connection.expectEntry(desk, { enabled: true }),
      );
    },
  );

  it.effect("closes only the sealed machines retired by a relink or route removal", () => {
    const desk = Story.Host.define("env-relink", {
      label: "Desk",
      httpBaseUrl: "http://127.0.0.1:5123",
    });
    const registration = (sealed: SealedMachine) => {
      const address = {
        environmentId: desk.environmentId,
        label: "Desk",
        connectionId: sealedConnectionId(desk.environmentId, sealed),
      };
      return new BearerConnectionRegistration({
        target: new BearerConnectionTarget(address),
        profile: new BearerConnectionProfile({
          ...address,
          httpBaseUrl: "https://desk.sealed.invalid/",
          wsBaseUrl: "wss://desk.sealed.invalid/",
          sealed,
        }),
        credential: new BearerConnectionCredential({ token: "fixture", sealedAppKey: "app" }),
      });
    };
    const register = (machine: SealedMachine) =>
      Story.Client.register("sealed route", registration(machine));
    const original = { hostname: "desk.example.test", key: "a".repeat(43) };
    const moved = { ...original, direct: ["192.168.1.25:7443"] };
    const replacement = { ...original, key: "b".repeat(43) };
    const other = { hostname: "other.example.test", key: "c".repeat(43) };
    const expectClosed = (...machines: SealedMachine[]) =>
      Story.do("check retired gateways", (state) => {
        expect(state.platform.sealed.closed).toEqual(machines);
      });
    return Story.make({ name: "retire-sealed-routes", hosts: [desk] })(
      Onboarding.configureSealed({
        httpBaseUrl: "http://127.0.0.1:5123/",
        wsBaseUrl: "ws://127.0.0.1:5123/",
      }),
      register(original),
      register(moved),
      expectClosed(),
      Story.do("fail the replacement write", (state) =>
        Effect.gen(function* () {
          const failed = new Persistence.ConnectionPersistenceError({
            operation: "register-connection",
            message: "write failed",
          });
          state.storage.beforeRegister = () => Effect.fail(failed);
          expect(yield* Effect.flip(state.registry().register(registration(replacement)))).toBe(
            failed,
          );
          state.storage.beforeRegister = undefined;
        }),
      ),
      expectClosed(),
      register(replacement),
      expectClosed(moved),
      register(other),
      Connection.removeRoute(desk, sealedConnectionId(desk.environmentId, replacement)),
      expectClosed(moved, replacement),
      Story.Client.remove(desk),
      expectClosed(moved, replacement, other),
    );
  });

  it.effect(
    "connects and reconnects to a sealed machine whose socket takes 40 seconds to open",
    () => {
      const origin = "http://127.0.0.1:5123";
      const desk = Story.Host.define("env-slow-sealed", {
        label: "Slow sealed host",
        httpBaseUrl: "https://desk.example.test",
        aliasOrigins: [origin],
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
          sessionKeyPairing: true,
        },
      });

      return Story.make({ name: "sealed-slow-socket-recovery", hosts: [desk] })(
        Onboarding.configureSealed({
          httpBaseUrl: origin + "/",
          wsBaseUrl: "ws://127.0.0.1:5123/",
        }),
        Connection.setEndpoint(desk, { origin, socketOpenDelay: "40 seconds" }),
        Onboarding.pairSealed(desk, { anew: true }),
        Story.Client.awaitPhase(desk, "connecting"),
        Story.do("await the first WebSocket dial", (state) => state.host(desk).awaitSocket(0)),
        Story.advance("20 seconds"),
        Connection.expectState(desk, { phase: "connecting", minAttempt: 1 }),
        Story.advance("21 seconds"),
        Story.Client.awaitConnected(desk, { minGeneration: 1 }),
        Connection.expectTransport(desk, { socketCount: 1 }),

        Connection.setEndpoint(desk, { origin, suppressPong: true }),
        Story.Network.wakeup("application-active-probe"),
        Story.advance("20 seconds"),
        Connection.expectState(desk, { phase: "connected", generation: 1 }),
        Connection.setEndpoint(desk, { origin, suppressPong: false, httpDelay: "12 seconds" }),
        Story.Host.dropSockets(desk, { code: 1012 }),
        Story.Client.awaitPhase(desk, "backoff"),
        Story.advance("2 seconds"),
        Story.Client.awaitPhase(desk, "connecting"),
        // Descriptor and WebSocket authorization run as separate HTTP requests.
        Story.advance("13 seconds"),
        Story.advance("13 seconds"),
        Story.advance("13 seconds"),
        Story.do("await the replacement WebSocket dial", (state) =>
          state.host(desk).awaitSocket(1),
        ),
        Story.advance("41 seconds"),
        Story.Client.awaitConnected(desk, { minGeneration: 2 }),
        Connection.expectTransport(desk, { socketCount: 2 }),

        // The connected settings APIs still cross the slow link behind the local gateway.
        Connection.setEndpoint(desk, { origin, httpDelay: "0 millis" }),
        Story.HttpAuth.respond(desk, "session", { kind: "gate-then-ok" }),
        Story.HttpAuth.startFetch("slow-sealed-session", desk, "connected-session", {
          timeoutMs: 8_000,
        }),
        Story.HttpAuth.awaitRequest(desk, "session", {
          racePending: { name: "slow-sealed-session", expect: "sent" },
        }),
        Story.advance("12 seconds"),
        Story.HttpAuth.releaseGate(desk, "session"),
        Story.HttpAuth.awaitPending("slow-sealed-session"),
        Story.HttpAuth.expectSuccess(Story.HttpAuth.SESSION),
        Story.HttpAuth.expectLastCall({ requestCount: 1, abortedFlags: [false] }),

        Story.HttpAuth.respond(desk, "session", { kind: "gate-then-ok" }),
        Story.HttpAuth.startFetch("stuck-sealed-session", desk, "session", {
          auth: "current-prepared",
          timeoutMs: 8_000,
        }),
        Story.HttpAuth.awaitRequest(desk, "session"),
        Story.advance("80 seconds"),
        Story.HttpAuth.releaseGate(desk, "session"),
        Story.HttpAuth.awaitPending("stuck-sealed-session"),
        Story.HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthTimeoutError" }),
        Story.HttpAuth.expectLastCall({ requestCount: 1, abortedFlags: [true] }),

        // A persistent gateway error is visible to the caller after one read retry.
        Story.HttpAuth.respond(desk, "session", { kind: "status", status: 502, body: {} }),
        Story.HttpAuth.fetch(desk, "connected-session"),
        Story.HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthUndeclaredStatusError" }),
        Story.HttpAuth.expectLastCall({ requestCount: 2 }),
        Story.HttpAuth.respond(desk, "pr-diff", { kind: "status", status: 502, body: {} }),
        Story.HttpAuth.fetch(desk, "pr-diff", { auth: "current-prepared" }),
        Story.HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthUndeclaredStatusError" }),
        Story.HttpAuth.expectLastCall({ requestCount: 1 }),
      );
    },
  );

  it.effect("leaves a sealed machine no way back to a connection that can be read", () => {
    const desk = Story.Host.define("env-sealed", {
      label: "Desk",
      httpBaseUrl: "https://desk.example.test",
      aliasOrigins: ["http://127.0.0.1:5123", "http://192.168.1.90:3773"],
      dpopEnabled: true,
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        accessTokenRenewal: true,
        sessionKeyPairing: true,
      },
    });

    return Story.make({
      name: "sealed-machine-has-no-way-back",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [desk],
    })(
      // It was reached in the clear before.
      Story.Relay.linkHost(desk, { httpBaseUrl: "https://desk.example.test" }),
      Story.Client.registerRelay(desk),
      Story.Client.awaitConnected(desk, { minGeneration: 1 }),

      Onboarding.configureSealed({
        httpBaseUrl: "http://127.0.0.1:5123/",
        wsBaseUrl: "ws://127.0.0.1:5123/",
      }),
      Onboarding.markTraffic(desk),
      Onboarding.pairSealed(desk),
      Onboarding.expectSealedOnly(desk),
      Story.Client.awaitConnected(desk, { minGeneration: 1 }),
      Onboarding.expectOnlySealedTraffic(desk, { from: "http://127.0.0.1:5123" }),

      Story.Client.setEnabled(desk, false),
      Story.do("suspend the sealed listener while keeping the saved key", (state) => {
        expect(state.platform.sealed.closed).toEqual([state.platform.sealed.opened[0]?.machine]);
        expect([...state.storage.credentials.values()]).toMatchObject([
          { sealedAppKey: "app-key-1" },
        ]);
      }),
      Story.Client.setEnabled(desk, true),
      Story.Client.awaitConnected(desk, { minGeneration: 2 }),
      Story.do("open the saved key again without consuming a link", (state) => {
        expect(state.platform.sealed.opened.at(-1)).toEqual({
          machine: state.platform.sealed.opened[0]?.machine,
          appKey: "app-key-1",
        });
      }),

      // Whatever is offered to it since, it stays.
      Connection.pushDiscovery(desk, {
        directEndpoints: [{ httpBaseUrl: "http://192.168.1.90:3773", kind: "lan" }],
      }),
      Story.settle(12),
      Onboarding.expectSealedOnly(desk),
      Onboarding.expectPairBlocked(desk, {
        pairingCode: "plain-code",
        expectedEnvironmentId: desk.environmentId,
        reason: "configuration",
      }),
      Onboarding.expectRelayRefused(desk),
      Onboarding.expectSealedOnly(desk),

      // A new link from the same machine lets a removed device in again, without "Add route".
      Onboarding.pairSealed(desk, { anew: true }),
      Onboarding.expectSealedOnly(desk),

      // Another key stands in its place, also after a restart: it stops, and says so.
      Onboarding.configureSealed({ failure: "wrong-key" }),
      Onboarding.markTraffic(desk),
      Story.Client.restart(),
      Story.Client.awaitPhase(
        desk,
        "blocked",
        ({ lastFailure }) => lastFailure?.message.includes("key has changed") === true,
      ),
      Onboarding.expectOnlySealedTraffic(desk, { from: null }),
    );
  });
});
