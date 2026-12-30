import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  type ConnectionCatalogEntry,
  type ConnectionRegistration,
  type ConnectionRoute,
  ConnectionCredential,
  ConnectionProfile,
} from "../connection/catalog.ts";
import { type ConnectionTarget, PersistedConnectionTarget } from "../connection/model.ts";
import {
  connectionRouteId,
  entryWithRoutes,
  routesAfterRemoving,
  routesAfterSignOut,
  targetWithLabel,
} from "../connection/routes.ts";
import type { ServerRouteUpdate } from "./persistence.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import { StoredPullRequestRoutingPermission } from "../connection/pullRequestRoutingPermissions.ts";

export const StoredConnectionCredential = Schema.Struct({
  connectionId: Schema.String,
  credential: ConnectionCredential,
});
export type StoredConnectionCredential = typeof StoredConnectionCredential.Type;

export const StoredLastConnectedRoute = Schema.Struct({
  environmentId: EnvironmentId,
  routeId: Schema.String,
});
export type StoredLastConnectedRoute = typeof StoredLastConnectedRoute.Type;

export const ConnectionCatalogDocument = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  targets: Schema.Array(PersistedConnectionTarget),
  profiles: Schema.Array(ConnectionProfile),
  credentials: Schema.Array(StoredConnectionCredential),
  remoteDpopTokens: Schema.Array(TokenStore.RemoteDpopAccessToken),
  // A token saved and then evicted while a LAN mint is pending leaves an empty slot again.
  remoteDpopEvictions: Schema.optionalKey(
    Schema.Array(Schema.Struct({ environmentId: EnvironmentId, generation: Schema.Number })),
  ),
  // Pull request routing grants. The field name predates the rename and stays, so older and
  // newer clients sharing this document keep reading and revoking the same grants.
  githubRoutingPermissions: Schema.optionalKey(Schema.Array(StoredPullRequestRoutingPermission)),
  disabledEnvironmentIds: Schema.Array(EnvironmentId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  // Environments removed on this device. T3 Connect does not add these back by itself.
  removedEnvironmentIds: Schema.optionalKey(Schema.Array(EnvironmentId)),
  // Environments the T3 Connect account stopped listing. Their data stays for when it lists them
  // again, and goes with a sign-out.
  unlistedEnvironmentIds: Schema.optionalKey(Schema.Array(EnvironmentId)),
  // Records in either list without a custom server belong to hosted Connect.
  removedRelayServers: Schema.optionalKey(
    Schema.Array(Schema.Struct({ environmentId: EnvironmentId, relayUrl: Schema.String })),
  ),
  // A sign-out in another tab cancels listings started before it, even for an empty catalog.
  relayGeneration: Schema.optionalKey(Schema.Number),
  pinnedEnvironmentIds: Schema.Array(EnvironmentId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  lastConnectedRoutes: Schema.optionalKey(Schema.Array(StoredLastConnectedRoute)),
});
export type ConnectionCatalogDocument = typeof ConnectionCatalogDocument.Type;

export const EMPTY_CONNECTION_CATALOG_DOCUMENT: ConnectionCatalogDocument = Object.freeze({
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
  pinnedEnvironmentIds: [],
});

export function replaceCatalogValue<A>(
  values: ReadonlyArray<A>,
  key: (value: A) => string,
  next: A,
): ReadonlyArray<A> {
  const nextKey = key(next);
  return [...values.filter((value) => key(value) !== nextKey), next];
}

export function removeCatalogValue<A>(
  values: ReadonlyArray<A>,
  key: (value: A) => string,
  removedKey: string,
): ReadonlyArray<A> {
  return values.filter((value) => key(value) !== removedKey);
}

function connectionIdOf(target: ConnectionTarget): string | null {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
    case "RelayConnectionTarget":
      return null;
    case "BearerConnectionTarget":
    case "SshConnectionTarget":
      return target.connectionId;
  }
}

function routeKey(target: ConnectionTarget): string {
  return connectionRouteId(target);
}

export function remoteDpopGeneration(document: ConnectionCatalogDocument, id: EnvironmentId) {
  return document.remoteDpopEvictions?.find((item) => item.environmentId === id)?.generation ?? 0;
}

export function evictRemoteDpopToken(document: ConnectionCatalogDocument, id: EnvironmentId) {
  return {
    ...document,
    remoteDpopTokens: document.remoteDpopTokens.filter((token) => token.environmentId !== id),
    remoteDpopEvictions: replaceCatalogValue(
      document.remoteDpopEvictions ?? [],
      (value) => value.environmentId,
      { environmentId: id, generation: remoteDpopGeneration(document, id) + 1 },
    ),
  };
}

function removeRouteMetadata(
  document: ConnectionCatalogDocument,
  removed: ReadonlyArray<ConnectionTarget>,
): ConnectionCatalogDocument {
  const connectionIds = new Set(removed.flatMap((target) => connectionIdOf(target) ?? []));
  const relay = removed.find((target) => target._tag === "RelayConnectionTarget");
  return {
    ...(relay ? evictRemoteDpopToken(document, relay.environmentId) : document),
    profiles: document.profiles.filter((value) => !connectionIds.has(value.connectionId)),
    credentials: document.credentials.filter((value) => !connectionIds.has(value.connectionId)),
  };
}

export function catalogRoutes(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): ReadonlyArray<PersistedConnectionTarget> {
  return document.targets.filter((target) => target.environmentId === environmentId);
}

function savedRoutes(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): ReadonlyArray<ConnectionRoute> {
  const byId = new Map(document.profiles.map((profile) => [profile.connectionId, profile]));
  return catalogRoutes(document, environmentId).map((target) => {
    const id = connectionIdOf(target);
    return { target, profile: Option.fromUndefinedOr(id === null ? undefined : byId.get(id)) };
  });
}

export function catalogEntry(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): ConnectionCatalogEntry | undefined {
  const routes = savedRoutes(document, environmentId);
  const first = routes[0];
  if (!first) return undefined;
  return entryWithRoutes(
    {
      ...first,
      enabled: !document.disabledEnvironmentIds.includes(environmentId),
      ...(document.pinnedEnvironmentIds.includes(environmentId) ? { pinned: true } : {}),
    },
    routes,
  );
}

/**
 * Records owned by a dropped route go with it; the environment keeps its
 * position in the catalog. An empty list leaves the environment's other records
 * in place; use `removeConnectionFromCatalog` to forget the environment.
 */
export function setRoutesInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  routes: ReadonlyArray<PersistedConnectionTarget>,
): ConnectionCatalogDocument {
  const kept = new Set(routes.map(routeKey));
  const dropped = catalogRoutes(document, environmentId).filter(
    (target) => !kept.has(routeKey(target)),
  );
  const firstIndex = document.targets.findIndex((target) => target.environmentId === environmentId);
  const others = document.targets.filter((target) => target.environmentId !== environmentId);
  const insertAt =
    firstIndex === -1
      ? others.length
      : document.targets.slice(0, firstIndex).filter((t) => t.environmentId !== environmentId)
          .length;
  const keptRouteIds = new Set(routes.map(connectionRouteId));
  const lastConnectedRoutes =
    document.lastConnectedRoutes === undefined
      ? undefined
      : document.lastConnectedRoutes.filter(
          (entry) => entry.environmentId !== environmentId || keptRouteIds.has(entry.routeId),
        );
  return {
    ...removeRouteMetadata(document, dropped),
    targets: [...others.slice(0, insertAt), ...routes, ...others.slice(insertAt)],
    ...(lastConnectedRoutes === undefined ? {} : { lastConnectedRoutes }),
  };
}

export function catalogMatchesRoutes(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  expected: ReadonlyArray<ConnectionRoute>,
): boolean {
  const saved = savedRoutes(document, environmentId);
  return (
    saved.length === expected.length &&
    saved.every(
      ({ target, profile }, index) =>
        Equal.equals(target, expected[index]!.target) &&
        Equal.equals(profile, expected[index]!.profile),
    )
  );
}

export function applyServerUpdateInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  update: ServerRouteUpdate,
): ConnectionCatalogDocument | undefined {
  if ("label" in update) {
    const saved = catalogRoutes(document, environmentId);
    if (saved.every((target) => target.label === update.label)) return undefined;
    return {
      ...document,
      targets: document.targets.map((target) =>
        target.environmentId === environmentId ? targetWithLabel(target, update.label) : target,
      ),
    };
  }

  // A discovery report was computed against a particular route order and set of profiles.
  // Discard it if another tab edited either, even when it reused a connection ID.
  if (!catalogMatchesRoutes(document, environmentId, update.expected)) return undefined;
  const next = setRoutesInCatalog(
    document,
    environmentId,
    update.routes.map(({ target }) => target as PersistedConnectionTarget),
  );
  let profiles = next.profiles;
  const previous = new Map(next.profiles.map((profile) => [profile.connectionId, profile]));
  for (const route of update.routes) {
    const profile = Option.getOrUndefined(route.profile);
    if (profile === undefined || Equal.equals(previous.get(profile.connectionId), profile)) {
      continue;
    }
    profiles = replaceCatalogValue(profiles, (value) => value.connectionId, profile);
  }
  return { ...next, profiles };
}

export function registerConnectionInCatalog(
  document: ConnectionCatalogDocument,
  registration: ConnectionRegistration,
  routes: ReadonlyArray<PersistedConnectionTarget> = [registration.target],
): ConnectionCatalogDocument {
  const environmentId = registration.target.environmentId;
  const routed = setRoutesInCatalog(document, environmentId, routes);
  const next = { ...routed };
  for (const key of ["removedEnvironmentIds", "unlistedEnvironmentIds"] as const) {
    const ids = routed[key];
    if (ids?.includes(environmentId)) next[key] = ids.filter((id) => id !== environmentId);
  }

  if (routed.removedRelayServers !== undefined) {
    next.removedRelayServers = routed.removedRelayServers.filter(
      (item) => item.environmentId !== environmentId,
    );
  }

  switch (registration._tag) {
    case "RelayConnectionRegistration":
      return next;
    case "BearerConnectionRegistration":
    case "SshConnectionRegistration":
      return {
        ...next,
        profiles: replaceCatalogValue(
          next.profiles,
          (value) => value.connectionId,
          registration.profile,
        ),
        credentials: replaceCatalogValue(next.credentials, (value) => value.connectionId, {
          connectionId: registration.target.connectionId,
          credential: registration.credential,
        }),
      };
  }
}

/** What is left of an environment's routes without T3 Connect. */
export function routesWithoutConnect(
  targets: ReadonlyArray<PersistedConnectionTarget>,
  profileOf: (connectionId: string) => ConnectionProfile | undefined,
  routeIds?: ReadonlyArray<string>,
): ReadonlyArray<PersistedConnectionTarget> {
  let kept: ReadonlyArray<ConnectionRoute> = targets.map((target) => ({
    target,
    profile: Option.fromUndefinedOr(profileOf(routeKey(target))),
  }));
  for (const target of targets) {
    if (target._tag !== "RelayConnectionTarget") continue;
    const id = connectionRouteId(target);
    if (routeIds === undefined || routeIds.includes(id)) kept = routesAfterRemoving(kept, id);
  }
  return targets.filter((target) => kept.some((route) => route.target === target));
}

/** Records the removal, so T3 Connect discovery does not add the environment back. */
export function removeConnectionFromCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  options?: {
    readonly preservePin?: boolean;
    readonly connectOnly?: boolean;
    readonly routeIds?: ReadonlyArray<string>;
  },
): ConnectionCatalogDocument {
  const routes = savedRoutes(document, environmentId);
  const relay = routes.find(({ target }) => target._tag === "RelayConnectionTarget")?.target;
  const paired = routes.flatMap(({ profile }) => {
    const value = Option.getOrNull(profile);
    return value?._tag === "BearerConnectionProfile" && value.pairedRelayUrl !== undefined
      ? [value.pairedRelayUrl]
      : [];
  });
  const relayUrl = relay?._tag === "RelayConnectionTarget" ? relay.relayUrl : paired[0];
  const owner =
    relayUrl === undefined
      ? {}
      : {
          removedRelayServers: replaceCatalogValue(
            document.removedRelayServers ?? [],
            (item) => item.environmentId,
            { environmentId, relayUrl },
          ),
        };
  if (options?.connectOnly === true) {
    const kept = routesWithoutConnect(
      catalogRoutes(document, environmentId),
      (connectionId) => document.profiles.find((profile) => profile.connectionId === connectionId),
      options.routeIds,
    );
    const next = setRoutesInCatalog(document, environmentId, kept);
    if (kept.length > 0) return next;
    const switchedOn = setConnectionEnabledInCatalog(next, environmentId, true);
    return {
      // Added again it is a new machine, neither switched off nor pinned.
      ...setConnectionPinnedInCatalog(switchedOn, environmentId, false),
      ...owner,
      unlistedEnvironmentIds: [
        ...(next.unlistedEnvironmentIds ?? []).filter((id) => id !== environmentId),
        environmentId,
      ],
    };
  }
  const next = setRoutesInCatalog(document, environmentId, []);
  return {
    ...next,
    ...owner,
    removedEnvironmentIds: [
      ...(next.removedEnvironmentIds ?? []).filter((id) => id !== environmentId),
      environmentId,
    ],
    remoteDpopTokens: removeCatalogValue(
      next.remoteDpopTokens,
      (value) => value.environmentId,
      environmentId,
    ),
    disabledEnvironmentIds: removeCatalogValue(
      next.disabledEnvironmentIds,
      (value) => value,
      environmentId,
    ),
    pinnedEnvironmentIds: options?.preservePin
      ? next.pinnedEnvironmentIds
      : removeCatalogValue(next.pinnedEnvironmentIds, (value) => value, environmentId),
    ...(next.githubRoutingPermissions === undefined
      ? {}
      : {
          githubRoutingPermissions: next.githubRoutingPermissions.filter(
            (permission) => permission.environmentId !== environmentId,
          ),
        }),
  };
}

export function setConnectionEnabledInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  enabled: boolean,
): ConnectionCatalogDocument {
  const registered = document.targets.some((target) => target.environmentId === environmentId);
  const without = removeCatalogValue(
    document.disabledEnvironmentIds,
    (value) => value,
    environmentId,
  );
  return {
    ...document,
    disabledEnvironmentIds: registered && !enabled ? [...without, environmentId] : without,
  };
}

function removedFromRelay(document: ConnectionCatalogDocument, relayUrl?: string | null) {
  const owners = new Map(
    document.removedRelayServers?.map(({ environmentId, relayUrl }) => [environmentId, relayUrl]),
  );
  return (id: EnvironmentId) => relayUrl === undefined || (owners.get(id) ?? null) === relayUrl;
}

export function unlistedConnectionsInCatalog(
  document: ConnectionCatalogDocument,
  relayUrl?: string | null,
) {
  return (document.unlistedEnvironmentIds ?? []).filter(removedFromRelay(document, relayUrl));
}

export function forgetRemovedConnectionsInCatalog(
  document: ConnectionCatalogDocument,
  relayUrl?: string | null,
): ConnectionCatalogDocument {
  const { removedEnvironmentIds, unlistedEnvironmentIds, removedRelayServers, ...rest } = document;
  if (relayUrl === undefined) return rest;
  const matches = removedFromRelay(document, relayUrl);
  const removed = removedEnvironmentIds?.filter((id) => !matches(id));
  const unlisted = unlistedEnvironmentIds?.filter((id) => !matches(id));
  const servers = removedRelayServers?.filter((item) => item.relayUrl !== relayUrl);
  return {
    ...rest,
    ...(removed?.length ? { removedEnvironmentIds: removed } : {}),
    ...(unlisted?.length ? { unlistedEnvironmentIds: unlisted } : {}),
    ...(servers?.length ? { removedRelayServers: servers } : {}),
  };
}

export function signOutOfCatalog(document: ConnectionCatalogDocument, relayUrl?: string | null) {
  let next = document;
  const affected: Array<EnvironmentId> = [];
  const candidates = new Set<EnvironmentId>();
  for (const target of document.targets) {
    if (target._tag === "RelayConnectionTarget") candidates.add(target.environmentId);
  }
  for (const profile of document.profiles) {
    if (profile._tag === "BearerConnectionProfile" && profile.pairedOver === "t3-connect") {
      candidates.add(profile.environmentId);
    }
  }
  for (const id of candidates) {
    const saved = savedRoutes(document, id);
    const remaining = routesAfterSignOut(saved, relayUrl);
    if (remaining.length === saved.length) continue;
    affected.push(id);
    next =
      remaining.length === 0
        ? removeConnectionFromCatalog(next, id)
        : setRoutesInCatalog(
            next,
            id,
            remaining.map(({ target }) => target as PersistedConnectionTarget),
          );
  }
  return {
    affected,
    catalog: {
      ...forgetRemovedConnectionsInCatalog(next, relayUrl),
      relayGeneration: (document.relayGeneration ?? 0) + 1,
      remoteDpopEvictions: [],
    },
  };
}

export function setConnectionPinnedInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  pinned: boolean,
): ConnectionCatalogDocument {
  const alreadyPinned = document.pinnedEnvironmentIds.includes(environmentId);
  if (alreadyPinned === pinned) {
    return document;
  }
  const without = removeCatalogValue(
    document.pinnedEnvironmentIds,
    (value) => value,
    environmentId,
  );
  return {
    ...document,
    pinnedEnvironmentIds: pinned ? [...without, environmentId] : without,
  };
}

export function lastConnectedRoutesFromCatalog(
  document: ConnectionCatalogDocument,
): ReadonlyMap<EnvironmentId, string> {
  return new Map(
    (document.lastConnectedRoutes ?? []).map((entry) => [entry.environmentId, entry.routeId]),
  );
}

export function setLastConnectedRouteInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  routeId: string | null,
): ConnectionCatalogDocument {
  const existing = document.lastConnectedRoutes ?? [];
  const current = existing.find((entry) => entry.environmentId === environmentId)?.routeId ?? null;
  if (current === routeId) return document;
  if (routeId === null) {
    return {
      ...document,
      lastConnectedRoutes: removeCatalogValue(
        existing,
        (value) => value.environmentId,
        environmentId,
      ),
    };
  }
  const hasRoute = document.targets.some(
    (target) => target.environmentId === environmentId && connectionRouteId(target) === routeId,
  );
  if (!hasRoute) return document;
  return {
    ...document,
    lastConnectedRoutes: replaceCatalogValue(existing, (value) => value.environmentId, {
      environmentId,
      routeId,
    }),
  };
}

export function putRemoteDpopTokenInCatalog(
  document: ConnectionCatalogDocument,
  token: TokenStore.RemoteDpopAccessToken,
): ConnectionCatalogDocument {
  const registered = document.targets.some(
    (target) =>
      target._tag === "RelayConnectionTarget" &&
      target.environmentId === token.environmentId &&
      target.relayUrl === token.relayUrl,
  );
  if (!registered) {
    return document;
  }
  return {
    ...document,
    remoteDpopTokens: replaceCatalogValue(
      document.remoteDpopTokens,
      (value) => value.environmentId,
      token,
    ),
  };
}
