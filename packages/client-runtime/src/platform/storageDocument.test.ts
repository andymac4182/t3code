import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as TokenStore from "../authorization/tokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  RelayConnectionRegistration,
  SshConnectionProfile,
} from "../connection/catalog.ts";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "../connection/model.ts";
import { makePullRequestRoutingPermissions } from "../connection/pullRequestRoutingPermissions.ts";
import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  catalogRoutes,
  lastConnectedRoutesFromCatalog,
  setRoutesInCatalog,
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeConnectionFromCatalog,
  setConnectionEnabledInCatalog,
  setConnectionPinnedInCatalog,
  setLastConnectedRouteInCatalog,
  signOutOfCatalog,
  remoteDpopGeneration,
  unlistedConnectionsInCatalog,
} from "./storageDocument.ts";

const decodeConnectionCatalogDocument = Schema.decodeUnknownEffect(ConnectionCatalogDocument);

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const decodeCatalogDocument = Schema.decodeUnknownSync(ConnectionCatalogDocument);

const RELAY_TARGET = new RelayConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Remote",
});
it("cleans up only the signed-out server's removals and offline data after a reload", () => {
  const relayUrl = "https://custom.example.test";
  const custom = new RelayConnectionTarget({ ...RELAY_TARGET, relayUrl });
  const hidden = new RelayConnectionTarget({
    ...custom,
    environmentId: EnvironmentId.make("hidden"),
  });
  const hosted = new RelayConnectionTarget({
    ...RELAY_TARGET,
    environmentId: EnvironmentId.make("hosted"),
  });
  let catalog: ConnectionCatalogDocument = {
    ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
    targets: [custom, hidden, hosted],
  };
  catalog = removeConnectionFromCatalog(catalog, custom.environmentId, { connectOnly: true });
  catalog = removeConnectionFromCatalog(catalog, hosted.environmentId, { connectOnly: true });
  catalog = removeConnectionFromCatalog(catalog, hidden.environmentId);
  const reloaded = decodeCatalogDocument(JSON.parse(JSON.stringify(catalog)));
  expect(unlistedConnectionsInCatalog(reloaded, relayUrl)).toEqual([custom.environmentId]);
  expect(unlistedConnectionsInCatalog(reloaded, null)).toEqual([hosted.environmentId]);
  const afterHosted = signOutOfCatalog(reloaded, null).catalog;
  expect(afterHosted.removedEnvironmentIds).toEqual([hidden.environmentId]);
  expect(unlistedConnectionsInCatalog(afterHosted)).toEqual([custom.environmentId]);
  const afterBoth = signOutOfCatalog(afterHosted, relayUrl).catalog;
  expect(afterBoth.removedEnvironmentIds ?? []).toEqual([]);
  expect(afterBoth.removedRelayServers ?? []).toEqual([]);
  expect(unlistedConnectionsInCatalog(afterBoth)).toEqual([]);
});

const BEARER_TARGET = new BearerConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Remote",
  connectionId: "bearer-1",
});
const BEARER_PROFILE = new BearerConnectionProfile({
  connectionId: BEARER_TARGET.connectionId,
  environmentId: ENVIRONMENT_ID,
  label: BEARER_TARGET.label,
  httpBaseUrl: "https://remote.example.test",
  wsBaseUrl: "wss://remote.example.test",
});
const BEARER_CREDENTIAL = new BearerConnectionCredential({
  token: "bearer-token",
});
const REMOTE_TOKEN = new TokenStore.RemoteDpopAccessToken({
  environmentId: ENVIRONMENT_ID,
  label: "Remote",
  endpoint: {
    httpBaseUrl: "https://remote.example.test",
    wsBaseUrl: "wss://remote.example.test",
    providerKind: "cloudflare_tunnel",
  },
  accessToken: "dpop-token",
  expiresAtEpochMs: 1_000_000,
  dpopThumbprint: "thumbprint",
});

describe("ConnectionCatalogDocument", () => {
  it.effect("persists explicit GitHub trust and forgets it when a connection is removed", () =>
    Effect.gen(function* () {
      let document = EMPTY_CONNECTION_CATALOG_DOCUMENT;
      const entry = { target: BEARER_TARGET, profile: Option.some(BEARER_PROFILE), enabled: true };
      const storage = {
        read: Effect.sync(() => document.githubRoutingPermissions ?? []),
        write: (githubRoutingPermissions: NonNullable<typeof document.githubRoutingPermissions>) =>
          Effect.gen(function* () {
            document = yield* decodeConnectionCatalogDocument({
              ...document,
              githubRoutingPermissions,
            }).pipe(Effect.orDie);
          }),
      };
      const permissions = yield* makePullRequestRoutingPermissions(storage);
      expect(yield* permissions.get(entry)).toBe("off");
      yield* permissions.set(entry, "read");
      const restarted = yield* makePullRequestRoutingPermissions(storage);
      expect(yield* restarted.get(entry)).toBe("read");

      const changedEndpoint = {
        ...entry,
        profile: Option.some(
          new BearerConnectionProfile({
            ...BEARER_PROFILE,
            httpBaseUrl: "https://different.example.test",
          }),
        ),
      };
      expect(yield* restarted.get(changedEndpoint)).toBe("off");
      expect(
        yield* restarted.get({
          ...entry,
          profile: Option.some(
            new BearerConnectionProfile({
              ...BEARER_PROFILE,
              wsBaseUrl: "wss://different.example.test",
            }),
          ),
        }),
      ).toBe("off");
      expect(
        yield* restarted.get({ target: RELAY_TARGET, profile: Option.none(), enabled: true }),
      ).toBe("off");
      yield* restarted.set(entry, "read-write");
      expect(yield* restarted.get(entry)).toBe("read-write");
      yield* restarted.forget(ENVIRONMENT_ID);
      expect(yield* restarted.get(entry)).toBe("off");
      const afterRemoval = yield* makePullRequestRoutingPermissions(storage);
      expect(yield* afterRemoval.get(entry)).toBe("off");

      yield* permissions.set(entry, "read");
      document = removeConnectionFromCatalog(document, ENVIRONMENT_ID);
      const afterCatalogRemoval = yield* makePullRequestRoutingPermissions(storage);
      expect(yield* afterCatalogRemoval.get(entry)).toBe("off");
    }),
  );

  it.effect("requires explicit trust for primary, relay, and SSH connections independently", () =>
    Effect.gen(function* () {
      const permissions = yield* makePullRequestRoutingPermissions({
        read: Effect.succeed([]),
        write: () => Effect.void,
      });
      const entries = [
        {
          target: new PrimaryConnectionTarget({
            environmentId: ENVIRONMENT_ID,
            label: "Local",
            httpBaseUrl: "http://localhost:3000",
            wsBaseUrl: "ws://localhost:3000",
          }),
          profile: Option.none(),
          enabled: true,
        },
        { target: RELAY_TARGET, profile: Option.none(), enabled: true },
        {
          enabled: true,
          target: new SshConnectionTarget({
            environmentId: ENVIRONMENT_ID,
            label: "SSH",
            connectionId: "ssh-1",
          }),
          profile: Option.some(
            new SshConnectionProfile({
              environmentId: ENVIRONMENT_ID,
              label: "SSH",
              connectionId: "ssh-1",
              target: { alias: "work", hostname: "work.example.test", username: "maria", port: 22 },
            }),
          ),
        },
      ];
      for (const entry of entries) {
        expect(yield* permissions.get(entry)).toBe("off");
        yield* permissions.set(entry, "read");
        expect(yield* permissions.get(entry)).toBe("read");
        yield* permissions.set(entry, "off");
        expect(yield* permissions.get(entry)).toBe("off");
      }
    }),
  );

  it("replaces obsolete connection metadata without discarding a reusable DPoP token", () => {
    const bearer = registerConnectionInCatalog(
      {
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        remoteDpopTokens: [REMOTE_TOKEN],
      },
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );
    const relayTarget = new RelayConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Remote",
    });
    const relay = registerConnectionInCatalog(
      bearer,
      new RelayConnectionRegistration({ target: relayTarget }),
    );

    expect(relay.targets).toEqual([relayTarget]);
    expect(relay.profiles).toEqual([]);
    expect(relay.credentials).toEqual([]);
    expect(relay.remoteDpopTokens).toEqual([REMOTE_TOKEN]);
  });

  it("removes every catalog record owned by an explicit disconnect", () => {
    const registration = new BearerConnectionRegistration({
      target: BEARER_TARGET,
      profile: BEARER_PROFILE,
      credential: BEARER_CREDENTIAL,
    });
    const registered = registerConnectionInCatalog(
      {
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        remoteDpopTokens: [REMOTE_TOKEN],
      },
      registration,
    );

    const removed = removeConnectionFromCatalog(registered, ENVIRONMENT_ID);
    expect(removed).toEqual({
      ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
      removedEnvironmentIds: [ENVIRONMENT_ID],
    });
    expect(registerConnectionInCatalog(removed, registration).removedEnvironmentIds).toEqual([]);
  });

  it("drops only the T3 Connect routes of a machine that left the account", () => {
    const connected = setConnectionPinnedInCatalog(
      setConnectionEnabledInCatalog(
        registerConnectionInCatalog(
          EMPTY_CONNECTION_CATALOG_DOCUMENT,
          new RelayConnectionRegistration({ target: RELAY_TARGET }),
        ),
        ENVIRONMENT_ID,
        false,
      ),
      ENVIRONMENT_ID,
      true,
    );
    // Saved by another tab, so the one that drops the machine has never seen it.
    const paired = registerConnectionInCatalog(
      connected,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
      [RELAY_TARGET, BEARER_TARGET],
    );
    const authenticated = putRemoteDpopTokenInCatalog(paired, REMOTE_TOKEN);
    const direct = removeConnectionFromCatalog(authenticated, ENVIRONMENT_ID, {
      connectOnly: true,
    });
    expect(direct.targets).toEqual([BEARER_TARGET]);
    expect(direct.credentials).toEqual(paired.credentials);
    expect(direct.profiles).toEqual(paired.profiles);
    expect(direct.remoteDpopTokens).toEqual([]);
    expect(remoteDpopGeneration(direct, ENVIRONMENT_ID)).toBeGreaterThan(
      remoteDpopGeneration(authenticated, ENVIRONMENT_ID),
    );
    expect(direct.pinnedEnvironmentIds).toEqual([ENVIRONMENT_ID]);
    expect(direct.disabledEnvironmentIds).toEqual([ENVIRONMENT_ID]);

    // With no route left it can come back, as a new machine.
    const gone = removeConnectionFromCatalog(connected, ENVIRONMENT_ID, { connectOnly: true });
    expect(gone).toMatchObject({
      ...connected,
      targets: [],
      disabledEnvironmentIds: [],
      pinnedEnvironmentIds: [],
      unlistedEnvironmentIds: [ENVIRONMENT_ID],
    });
    const back = new RelayConnectionRegistration({ target: RELAY_TARGET });
    expect(registerConnectionInCatalog(gone, back).unlistedEnvironmentIds).toEqual([]);
  });

  it("does not cache a late token from a previous server for a replacement route", () => {
    const target = new RelayConnectionTarget({
      ...RELAY_TARGET,
      relayUrl: "https://new.example.test",
    });
    const changed = setRoutesInCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT, ENVIRONMENT_ID, [target]);
    expect(putRemoteDpopTokenInCatalog(changed, REMOTE_TOKEN).remoteDpopTokens).toEqual([]);
    const token = new TokenStore.RemoteDpopAccessToken({
      ...REMOTE_TOKEN,
      relayUrl: target.relayUrl!,
    });
    expect(putRemoteDpopTokenInCatalog(changed, token).remoteDpopTokens).toEqual([token]);
  });

  it("stores a DPoP token for a registered relay environment", () => {
    const registered = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new RelayConnectionRegistration({ target: RELAY_TARGET }),
    );

    expect(putRemoteDpopTokenInCatalog(registered, REMOTE_TOKEN)).toEqual({
      ...registered,
      remoteDpopTokens: [REMOTE_TOKEN],
    });
  });

  it("does not store DPoP tokens for a different environment or connection kind", () => {
    const bearer = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );
    const otherRelay = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new RelayConnectionRegistration({
        target: new RelayConnectionTarget({
          environmentId: EnvironmentId.make("environment-2"),
          label: "Other relay",
        }),
      }),
    );

    expect(putRemoteDpopTokenInCatalog(bearer, REMOTE_TOKEN)).toBe(bearer);
    expect(putRemoteDpopTokenInCatalog(otherRelay, REMOTE_TOKEN)).toBe(otherRelay);
  });

  it("decodes a document written before the disabled list existed", () => {
    const decoded = decodeCatalogDocument({
      schemaVersion: 1,
      targets: [],
      profiles: [],
      credentials: [],
      remoteDpopTokens: [],
    });

    expect(decoded.disabledEnvironmentIds).toEqual([]);
    expect(decoded.pinnedEnvironmentIds).toEqual([]);
  });

  it("pins saved and platform environments without touching records, and clears pin on removal", () => {
    const platformId = EnvironmentId.make("platform-1");
    const registered = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );

    const pinned = setConnectionPinnedInCatalog(registered, ENVIRONMENT_ID, true);
    expect(pinned.pinnedEnvironmentIds).toEqual([ENVIRONMENT_ID]);
    expect(pinned.targets).toEqual(registered.targets);
    expect(pinned.credentials).toEqual(registered.credentials);
    expect(setConnectionPinnedInCatalog(pinned, ENVIRONMENT_ID, true)).toBe(pinned);

    const withPlatform = setConnectionPinnedInCatalog(pinned, platformId, true);
    expect(withPlatform.pinnedEnvironmentIds).toEqual([ENVIRONMENT_ID, platformId]);

    expect(
      setConnectionPinnedInCatalog(withPlatform, platformId, false).pinnedEnvironmentIds,
    ).toEqual([ENVIRONMENT_ID]);
    expect(
      registerConnectionInCatalog(
        pinned,
        new BearerConnectionRegistration({
          target: BEARER_TARGET,
          profile: BEARER_PROFILE,
          credential: BEARER_CREDENTIAL,
        }),
      ).pinnedEnvironmentIds,
    ).toEqual([ENVIRONMENT_ID]);
    expect(removeConnectionFromCatalog(withPlatform, ENVIRONMENT_ID).pinnedEnvironmentIds).toEqual([
      platformId,
    ]);
  });

  it("switches a saved environment off and back on without touching its records", () => {
    const registered = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );

    const disabled = setConnectionEnabledInCatalog(registered, ENVIRONMENT_ID, false);
    expect(disabled.disabledEnvironmentIds).toEqual([ENVIRONMENT_ID]);
    expect(disabled.targets).toEqual(registered.targets);
    expect(disabled.credentials).toEqual(registered.credentials);
    expect(
      setConnectionEnabledInCatalog(disabled, ENVIRONMENT_ID, false).disabledEnvironmentIds,
    ).toEqual([ENVIRONMENT_ID]);

    expect(
      setConnectionEnabledInCatalog(disabled, ENVIRONMENT_ID, true).disabledEnvironmentIds,
    ).toEqual([]);
    expect(
      registerConnectionInCatalog(
        disabled,
        new BearerConnectionRegistration({
          target: BEARER_TARGET,
          profile: BEARER_PROFILE,
          credential: BEARER_CREDENTIAL,
        }),
      ).disabledEnvironmentIds,
    ).toEqual([ENVIRONMENT_ID]);
    expect(removeConnectionFromCatalog(disabled, ENVIRONMENT_ID).disabledEnvironmentIds).toEqual(
      [],
    );
  });

  it("keeps every route of an environment and drops only a removed route's records", () => {
    const withBearer = registerConnectionInCatalog(
      { ...EMPTY_CONNECTION_CATALOG_DOCUMENT, remoteDpopTokens: [REMOTE_TOKEN] },
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );
    const withRelay = registerConnectionInCatalog(
      withBearer,
      new RelayConnectionRegistration({ target: RELAY_TARGET }),
      [BEARER_TARGET, RELAY_TARGET],
    );
    expect(catalogRoutes(withRelay, ENVIRONMENT_ID)).toEqual([BEARER_TARGET, RELAY_TARGET]);
    expect(withRelay.credentials).toHaveLength(1);

    const relayOnly = setRoutesInCatalog(withRelay, ENVIRONMENT_ID, [RELAY_TARGET]);
    expect(relayOnly.targets).toEqual([RELAY_TARGET]);
    expect(relayOnly.profiles).toEqual([]);
    expect(relayOnly.credentials).toEqual([]);
    expect(relayOnly.remoteDpopTokens).toEqual([REMOTE_TOKEN]);

    const bearerOnly = setRoutesInCatalog(withRelay, ENVIRONMENT_ID, [BEARER_TARGET]);
    expect(bearerOnly.credentials).toHaveLength(1);
    expect(bearerOnly.remoteDpopTokens).toEqual([]);
  });

  it("remembers the last connected route and prunes it when removed or cleared", () => {
    const withRoutes = registerConnectionInCatalog(
      registerConnectionInCatalog(
        EMPTY_CONNECTION_CATALOG_DOCUMENT,
        new BearerConnectionRegistration({
          target: BEARER_TARGET,
          profile: BEARER_PROFILE,
          credential: BEARER_CREDENTIAL,
        }),
      ),
      new RelayConnectionRegistration({ target: RELAY_TARGET }),
      [BEARER_TARGET, RELAY_TARGET],
    );

    const remembered = setLastConnectedRouteInCatalog(withRoutes, ENVIRONMENT_ID, "relay");
    expect(lastConnectedRoutesFromCatalog(remembered).get(ENVIRONMENT_ID)).toBe("relay");
    expect(setLastConnectedRouteInCatalog(remembered, ENVIRONMENT_ID, "relay")).toBe(remembered);
    expect(setLastConnectedRouteInCatalog(remembered, ENVIRONMENT_ID, "missing-route")).toBe(
      remembered,
    );

    // Dropping the remembered route clears its entry; keeping it preserves it.
    expect(
      lastConnectedRoutesFromCatalog(
        setRoutesInCatalog(remembered, ENVIRONMENT_ID, [RELAY_TARGET]),
      ).get(ENVIRONMENT_ID),
    ).toBe("relay");
    expect(
      lastConnectedRoutesFromCatalog(
        setRoutesInCatalog(remembered, ENVIRONMENT_ID, [BEARER_TARGET]),
      ).get(ENVIRONMENT_ID),
    ).toBeUndefined();

    // Clearing explicitly or removing the environment forgets it.
    expect(
      lastConnectedRoutesFromCatalog(
        setLastConnectedRouteInCatalog(remembered, ENVIRONMENT_ID, null),
      ).get(ENVIRONMENT_ID),
    ).toBeUndefined();
    expect(
      lastConnectedRoutesFromCatalog(removeConnectionFromCatalog(remembered, ENVIRONMENT_ID)).get(
        ENVIRONMENT_ID,
      ),
    ).toBeUndefined();
  });
});
