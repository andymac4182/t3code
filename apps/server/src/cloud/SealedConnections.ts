import * as NodeNet from "node:net";

import type { SealedConnectionsMode, ServerSettingsError } from "@t3tools/contracts/settings";
import type { SealedDevice, SealedLinkUnavailableReason } from "@t3tools/contracts/auth";
import { AuthStandardClientScopes, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { buildSealedPairingLink, isDirectAddress } from "@t3tools/shared/remote";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { directAddresses } from "./SealedHostIngress.ts";
import { SealedHostStore } from "./SealedHostStore.ts";
import { CLOUD_ENDPOINT_PUBLIC_URL } from "./config.ts";

/** Nearby devices can reach the machine here when encryption is on and nobody chose otherwise. */
const DEFAULT_DIRECT_LISTEN = "0.0.0.0:7443";

export const listenIn = (listen: string): string | null => {
  if (listen === "off") return null;
  if (listen === "") return DEFAULT_DIRECT_LISTEN;
  return isDirectListener(listen) ? listen : null;
};

/** The host can listen on demand or on a fixed local IP and port. */
export const isDirectListener = (value: string): boolean => {
  if (value === "ask") return true;
  const host = value.slice(0, value.lastIndexOf(":"));
  return isDirectAddress(value) && NodeNet.isIP(host.replace(/^\[(.+)\]$/, "$1")) !== 0;
};

export const chosenMode = (serverSettings: ServerSettings.ServerSettingsService["Service"]) =>
  Effect.map(serverSettings.getConnectionSettings, (settings) => settings.sealedConnections);

const secretText = (bytes: Option.Option<Uint8Array>) =>
  Option.map(bytes, (value) => new TextDecoder().decode(value));

const nativeStore = Effect.map(
  ServerConfig.ServerConfig,
  ({ stateDir }) => new SealedHostStore(stateDir),
);

function parseRelayAuthority(value: string | undefined): string {
  if (value === undefined || value === "") return "";
  const address = URL.parse(value.includes("://") ? value : `https://${value}`);
  if (
    address?.protocol !== "https:" ||
    address.username ||
    address.password ||
    address.pathname !== "/" ||
    address.search ||
    address.hash ||
    !/^[a-z0-9.-]{1,253}(?::[0-9]{1,5})?$/i.test(address.host)
  )
    throw new Error("Invalid sealed host URL");
  return address.host;
}

const issueInvite = Effect.fn("SealedConnections.issueInvite")(
  function* (input: { readonly listen: string; readonly hostname?: string }) {
    const secrets = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
    const publicUrl =
      input.hostname ??
      (Option.isSome(secrets)
        ? Option.getOrUndefined(secretText(yield* secrets.value.get(CLOUD_ENDPOINT_PUBLIC_URL)))
        : undefined);
    const store = yield* nativeStore;
    return yield* Effect.tryPromise({
      try: async () => {
        const hostname = parseRelayAuthority(publicUrl);
        const addresses = directAddresses(listenIn(input.listen));
        if (!hostname && addresses.length === 0) return Result.fail("not-serving" as const);
        const { fingerprint } = await store.identity();
        const invite = await store.issueInvite();
        const suffix = addresses.length > 0 ? `?direct=${addresses.join(",")}` : "";
        return Result.succeed(
          `agentuplink-sealed-0://${hostname}/${fingerprint}.${invite}${suffix}`,
        );
      },
      catch: () => "not-serving" as const,
    }).pipe(Effect.catch((reason) => Effect.succeed(Result.fail(reason))));
  },
  Effect.catchIf(ServerSecretStore.isSecretStoreError, () =>
    Effect.succeed(Result.fail("not-serving" as const)),
  ),
);

const LINK_LASTS = Duration.minutes(10);

/**
 * One link that lets a device in at the machine and pairs it with T3 Code. Whoever holds it can use
 * it, so callers must not hand it to a client that reaches them by way of the server between.
 */
export const createLink = Effect.fn("SealedConnections.createLink")(function* (input: {
  readonly readMode: Effect.Effect<SealedConnectionsMode, ServerSettingsError>;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly readListen: Effect.Effect<string, ServerSettingsError>;
  readonly hostname?: string;
}) {
  if ((yield* input.readMode) === "off") return unavailable("off");
  const invite = yield* issueInvite({
    listen: yield* input.readListen,
    ...(input.hostname === undefined ? {} : { hostname: input.hostname }),
  });
  if (Result.isFailure(invite)) return unavailable(invite.failure);
  if ((yield* input.readMode) === "off") return unavailable("off");
  const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
  // An opt-out can also complete while the one-time credential is being stored.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const issued = yield* environmentAuth.createPairingLink({
        scopes: input.scopes ?? AuthStandardClientScopes,
        subject: "one-time-token",
        ttl: LINK_LASTS,
      });
      const current = yield* Effect.exit(restore(input.readMode));
      if (current._tag === "Failure" || current.value === "off") {
        yield* environmentAuth.revokePairingLink(issued.id);
        if (current._tag === "Failure") return yield* Effect.failCause(current.cause);
        return unavailable("off");
      }
      return {
        type: "link" as const,
        link: buildSealedPairingLink(invite.success, issued.credential),
        expiresAt: issued.expiresAt,
      };
    }),
  );
});

const unavailable = (reason: SealedLinkUnavailableReason) =>
  ({ type: "unavailable", reason }) as const;

export const listDevices = Effect.gen(function* () {
  const store = yield* nativeStore;
  return yield* Effect.promise((): Promise<readonly SealedDevice[]> =>
    store.list().catch(() => []),
  );
});

export const removeDevice = Effect.fn("SealedConnections.removeDevice")(
  function* (id: string) {
    const store = yield* nativeStore;
    return yield* Effect.promise(() => store.remove(id).catch(() => false));
  },
  Effect.orElseSucceed(() => false),
);
