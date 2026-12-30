import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRelay from "./managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";

function layerManagedRelayTest(
  fetchFn: typeof globalThis.fetch,
  relayUrl = "https://relay.example.test",
  accessTokenStore?: ManagedRelay.ManagedRelayAccessTokenStore,
  deviceEnrollmentToken?: () => string | null,
) {
  const layerHttpClient = RpcHttp.layerRemoteHttpClient(fetchFn);
  const layerSigner = Layer.succeed(
    ManagedRelay.ManagedRelayDpopSigner,
    ManagedRelay.ManagedRelayDpopSigner.of({
      thumbprint: Effect.succeed("client-thumbprint"),
      createProof: (input: ManagedRelay.ManagedRelayDpopProofInput) =>
        Effect.succeed(`proof:${input.url}`),
    }),
  );
  return ManagedRelay.layer({
    relayUrl,
    clientId: "t3-mobile",
    ...(accessTokenStore ? { accessTokenStore } : {}),
    ...(deviceEnrollmentToken ? { deviceEnrollmentToken } : {}),
  }).pipe(Layer.provide(layerSigner), Layer.provide(layerHttpClient));
}

function clerkToken(subject: string, nonce: string): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${encode({ alg: "RS256" })}.${encode({ sub: subject, nonce })}.c2lnbmF0dXJl`;
}

type DeviceRelay = {
  /** The token that enrolls this device's key, or null for a relay without managed devices. */
  accepts: string | null;
  enrolled: boolean;
  readonly requests: Array<string>;
};

/** Refuses the token exchange and every environment until the device's key is enrolled. */
function deviceRelayFetch(relay: DeviceRelay): typeof globalThis.fetch {
  const refuse = (deviceFailureReason: string) =>
    Response.json(
      {
        _tag: "RelayAuthInvalidError",
        code: "auth_invalid",
        reason: "not_authorized",
        deviceFailureReason,
        traceId: "trace-1",
      },
      { status: 401 },
    );
  return async (input, init) => {
    const path = new URL(String(input)).pathname;
    relay.requests.push(path);
    if (path === "/v1/client/managed-device") {
      if (relay.accepts === null) return new Response(null, { status: 404 });
      const headers = new Headers(init?.headers);
      const body = init?.body;
      const { token } = JSON.parse(
        body instanceof Uint8Array ? new TextDecoder().decode(body) : String(body),
      );
      expect(headers.get("authorization")).toBe(`Bearer ${clerkToken("user-1", "session-1")}`);
      expect(headers.get("dpop")).toBe("proof:https://relay.example.test/v1/client/managed-device");
      if (token !== relay.accepts) return refuse("token_used");
      relay.enrolled = true;
      return Response.json({ status: "enrolled" });
    }
    if (relay.accepts !== null && !relay.enrolled) return refuse("not_enrolled");
    if (path === "/v1/client/dpop-token") {
      return Response.json({
        access_token: `token-${relay.requests.length}`,
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "DPoP",
        expires_in: 1_800,
        scope: RelayEnvironmentStatusScope,
      });
    }
    return Response.json({
      environmentId: "env-1",
      endpoint: {
        httpBaseUrl: "https://desktop.example.test/",
        wsBaseUrl: "wss://desktop.example.test/ws",
        providerKind: "cloudflare_tunnel",
      },
      status: "online",
      checkedAt: "2026-09-04T00:00:00.000Z",
    });
  };
}

const ENROLL = "/v1/client/managed-device";
const EXCHANGE = "/v1/client/dpop-token";
const STATUS = "/v1/environments/env-1/status";

describe("managed device enrollment", () => {
  const readStatus = Effect.gen(function* () {
    const client = yield* ManagedRelay.ManagedRelayClient;
    return yield* client.getEnvironmentStatus({
      clerkToken: clerkToken("user-1", "session-1"),
      scopes: [RelayEnvironmentStatusScope],
      environmentId: EnvironmentId.make("env-1"),
    });
  });

  it.effect(
    "keeps the configured enrollment token off other servers and their caches independent",
    () => {
      const relay: DeviceRelay = { accepts: null, enrolled: false, requests: [] };
      let reads = 0;
      return Effect.gen(function* () {
        const primary = yield* ManagedRelay.ManagedRelayClient;
        const sibling = yield* ManagedRelay.resolveManagedRelayClient(
          primary,
          "https://other.example.test",
        );
        const status = sibling.getEnvironmentStatus({
          clerkToken: clerkToken("user-1", "session-1"),
          scopes: [RelayEnvironmentStatusScope],
          environmentId: EnvironmentId.make("env-1"),
        });
        yield* status;
        yield* primary.resetTokenCache;
        yield* status;
        expect(relay.requests).toEqual([EXCHANGE, STATUS, STATUS]);
        expect(reads).toBe(0);
        yield* sibling.resetTokenCache;
        yield* status;
        expect(relay.requests).toEqual([EXCHANGE, STATUS, STATUS, EXCHANGE, STATUS]);
      }).pipe(
        Effect.provide(
          layerManagedRelayTest(
            deviceRelayFetch(relay),
            "https://relay.example.test",
            undefined,
            () => {
              reads += 1;
              return "device-token";
            },
          ),
        ),
      );
    },
  );

  it.effect("enrolls before the first exchange, and again when the relay forgets the key", () => {
    const relay: DeviceRelay = { accepts: "device-token", enrolled: false, requests: [] };
    return Effect.gen(function* () {
      yield* readStatus;
      yield* readStatus;
      expect(relay.requests).toEqual([ENROLL, EXCHANGE, STATUS, STATUS]);

      relay.enrolled = false;
      relay.requests.length = 0;
      const refused = yield* readStatus.pipe(Effect.flip);
      expect(refused.message).toContain("has not authorized this device");
      yield* readStatus;
      expect(relay.requests).toEqual([STATUS, EXCHANGE, ENROLL, EXCHANGE, STATUS]);
    }).pipe(
      Effect.provide(
        layerManagedRelayTest(deviceRelayFetch(relay), undefined, undefined, () => "device-token"),
      ),
    );
  });

  it.effect("says why its token was refused and uses a new one without a restart", () => {
    const relay: DeviceRelay = { accepts: "new-token", enrolled: false, requests: [] };
    let token = "used-token";
    return Effect.gen(function* () {
      const refused = yield* readStatus.pipe(Effect.flip);
      expect(refused.message).toContain("already used");
      token = "new-token";
      expect((yield* readStatus).status).toBe("online");
    }).pipe(
      Effect.provide(
        layerManagedRelayTest(deviceRelayFetch(relay), undefined, undefined, () => token),
      ),
    );
  });

  it.effect("connects through a relay that does not manage devices", () => {
    const relay: DeviceRelay = { accepts: null, enrolled: false, requests: [] };
    return Effect.gen(function* () {
      expect((yield* readStatus).status).toBe("online");
      expect(relay.requests).toEqual([ENROLL, EXCHANGE, STATUS]);
    }).pipe(
      Effect.provide(
        layerManagedRelayTest(deviceRelayFetch(relay), undefined, undefined, () => "device-token"),
      ),
    );
  });
});

describe("ManagedRelayClient", () => {
  it.effect("rejects unsafe relay URLs before sending credentials", () => {
    let requestCount = 0;
    const fetchFn = (() => {
      requestCount += 1;
      return Promise.resolve(Response.json({}));
    }) satisfies typeof globalThis.fetch;

    return Effect.gen(function* () {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      const error = yield* relayClient
        .listEnvironments({ clerkToken: "clerk-token" })
        .pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "ManagedRelayUrlInvalidError",
        relayUrl: "http://relay.example.test",
        message: "Relay URL must be a secure absolute HTTPS origin.",
      });
      expect(requestCount).toBe(0);
    }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, "http://relay.example.test")));
  });

  it.effect("uses a cached token while another scope waits for an exchange", () => {
    const exchangeStarted = Promise.withResolvers<void>();
    const releaseExchange = Promise.withResolvers<void>();
    let tokenExchangeCount = 0;
    const statusTokens: Array<string | null> = [];
    let persistedTokens: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry> = [
      {
        accountId: "user-1",
        clientId: "t3-mobile",
        relayUrl: "https://relay.example.test",
        thumbprint: "client-thumbprint",
        scopes: [RelayEnvironmentStatusScope],
        accessToken: "cached-status-token",
        expiresAtMillis: Number.MAX_SAFE_INTEGER,
      },
    ];
    const accessTokenStore: ManagedRelay.ManagedRelayAccessTokenStore = {
      load: Effect.sync(() => persistedTokens),
      save: (entries) =>
        Effect.sync(() => {
          persistedTokens = entries;
        }),
      clear: Effect.sync(() => {
        persistedTokens = [];
      }),
    };
    const fetchFn = ((input, init) => {
      if (String(input).endsWith("/v1/client/dpop-token")) {
        tokenExchangeCount += 1;
        exchangeStarted.resolve();
        return releaseExchange.promise.then(() =>
          Response.json({
            access_token: "expanded-scope-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 1_800,
            scope: `${RelayEnvironmentStatusScope} ${RelayEnvironmentConnectScope}`,
          }),
        );
      }
      statusTokens.push(new Headers(init?.headers).get("authorization"));
      return Promise.resolve(
        Response.json({
          environmentId: "env-1",
          endpoint: {
            httpBaseUrl: "https://desktop.example.test/",
            wsBaseUrl: "wss://desktop.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-09-04T00:00:00.000Z",
        }),
      );
    }) satisfies typeof globalThis.fetch;

    return Effect.gen(function* () {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      const statusInput = {
        clerkToken: clerkToken("user-1", "session-1"),
        scopes: [RelayEnvironmentStatusScope],
        environmentId: EnvironmentId.make("env-1"),
      } as const;
      const expandedScopeInput = {
        ...statusInput,
        scopes: [RelayEnvironmentStatusScope, RelayEnvironmentConnectScope],
      } as const;
      const firstMiss = yield* relayClient
        .getEnvironmentStatus(expandedScopeInput)
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => exchangeStarted.promise);
      const secondMiss = yield* relayClient
        .getEnvironmentStatus(expandedScopeInput)
        .pipe(Effect.forkChild);

      const status = yield* relayClient.getEnvironmentStatus(statusInput);
      expect(status.status).toBe("online");
      expect(statusTokens).toEqual(["DPoP cached-status-token"]);

      releaseExchange.resolve();
      yield* Fiber.join(firstMiss);
      yield* Fiber.join(secondMiss);
      expect(tokenExchangeCount).toBe(1);
      expect(persistedTokens.map((token) => token.accessToken)).toEqual([
        "cached-status-token",
        "expanded-scope-token",
      ]);
      yield* relayClient.resetTokenCache;
      expect(persistedTokens).toEqual([]);
      yield* relayClient.getEnvironmentStatus(expandedScopeInput);
      expect(tokenExchangeCount).toBe(2);
    }).pipe(
      Effect.ensuring(Effect.sync(() => releaseExchange.resolve())),
      Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)),
    );
  });

  it.effect("reuses a persisted token across runtimes and Clerk session token rotation", () => {
    let tokenExchangeCount = 0;
    let persistedTokens: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry> = [];
    const accessTokenStore: ManagedRelay.ManagedRelayAccessTokenStore = {
      load: Effect.sync(() => persistedTokens),
      save: (entries) =>
        Effect.sync(() => {
          persistedTokens = entries;
        }),
      clear: Effect.sync(() => {
        persistedTokens = [];
      }),
    };
    const fetchFn = ((input) => {
      const url = String(input);
      if (url.endsWith("/v1/client/dpop-token")) {
        tokenExchangeCount += 1;
        return Promise.resolve(
          Response.json({
            access_token: "persisted-relay-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 1_800,
            scope: RelayEnvironmentStatusScope,
          }),
        );
      }
      return Promise.resolve(
        Response.json({
          environmentId: "env-1",
          endpoint: {
            httpBaseUrl: "https://desktop.example.test/",
            wsBaseUrl: "wss://desktop.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-06-05T20:00:00.000Z",
          descriptor: {
            environmentId: "env-1",
            label: "Desktop",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          },
        }),
      );
    }) satisfies typeof globalThis.fetch;
    const statusInput = (token: string) =>
      ({
        clerkToken: token,
        scopes: [RelayEnvironmentStatusScope],
        environmentId: EnvironmentId.make("env-1"),
      }) as const;

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const relayClient = yield* ManagedRelay.ManagedRelayClient;
        yield* relayClient.getEnvironmentStatus(statusInput(clerkToken("user-1", "session-1")));
      }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)));

      expect(tokenExchangeCount).toBe(1);
      expect(persistedTokens).toHaveLength(1);

      yield* Effect.gen(function* () {
        const relayClient = yield* ManagedRelay.ManagedRelayClient;
        yield* relayClient.getEnvironmentStatus(statusInput(clerkToken("user-1", "session-2")));
      }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)));

      expect(tokenExchangeCount).toBe(1);
    });
  });

  it.effect("refreshes a persisted DPoP token once when the relay rejects it", () => {
    let tokenExchangeCount = 0;
    const statusTokens: Array<string | null> = [];
    let persistedTokens: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry> = [
      {
        accountId: "user-1",
        clientId: "t3-mobile",
        relayUrl: "https://relay.example.test",
        thumbprint: "client-thumbprint",
        scopes: [RelayEnvironmentStatusScope],
        accessToken: "stale-relay-token",
        expiresAtMillis: Number.MAX_SAFE_INTEGER,
      },
    ];
    const accessTokenStore: ManagedRelay.ManagedRelayAccessTokenStore = {
      load: Effect.sync(() => persistedTokens),
      save: (entries) =>
        Effect.sync(() => {
          persistedTokens = entries;
        }),
      clear: Effect.sync(() => {
        persistedTokens = [];
      }),
    };
    const fetchFn = ((input, init) => {
      const url = String(input);
      if (url.endsWith("/v1/client/dpop-token")) {
        tokenExchangeCount += 1;
        return Promise.resolve(
          Response.json({
            access_token: "fresh-relay-token",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 1_800,
            scope: RelayEnvironmentStatusScope,
          }),
        );
      }

      const authorization = new Headers(init?.headers).get("authorization");
      statusTokens.push(authorization);
      if (authorization === "DPoP stale-relay-token") {
        return Promise.resolve(
          Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "invalid_bearer",
              traceId: "trace-stale-token",
            },
            { status: 401 },
          ),
        );
      }
      return Promise.resolve(
        Response.json({
          environmentId: "env-1",
          endpoint: {
            httpBaseUrl: "https://desktop.example.test/",
            wsBaseUrl: "wss://desktop.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-06-05T20:00:00.000Z",
          descriptor: {
            environmentId: "env-1",
            label: "Desktop",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          },
        }),
      );
    }) satisfies typeof globalThis.fetch;

    return Effect.gen(function* () {
      const relayClient = yield* ManagedRelay.ManagedRelayClient;
      const result = yield* relayClient.getEnvironmentStatus({
        clerkToken: clerkToken("user-1", "session-1"),
        scopes: [RelayEnvironmentStatusScope],
        environmentId: EnvironmentId.make("env-1"),
      });

      expect(result.status).toBe("online");
      expect(statusTokens).toEqual(["DPoP stale-relay-token", "DPoP fresh-relay-token"]);
      expect(tokenExchangeCount).toBe(1);
      expect(persistedTokens).toMatchObject([
        {
          accessToken: "fresh-relay-token",
        },
      ]);
    }).pipe(Effect.provide(layerManagedRelayTest(fetchFn, undefined, accessTokenStore)));
  });
});
