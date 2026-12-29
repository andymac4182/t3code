import * as NodeNet from "node:net";

import type {
  SealedConnectionsMode,
  ServerSettings as Settings,
  ServerSettingsError,
} from "@t3tools/contracts/settings";
import type { SealedDevice, SealedLinkUnavailableReason } from "@t3tools/contracts/auth";
import { AuthStandardClientScopes, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { buildSealedPairingLink, isDirectAddress } from "@t3tools/shared/remote";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RelayConnector from "./RelayConnector.ts";
import { directAddresses } from "./SealedHostIngress.ts";
import { SealedHostStore } from "./SealedHostStore.ts";
import {
  CLOUD_ENDPOINT_PUBLIC_URL,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  decodeRuntimeConfig,
} from "./config.ts";

/**
 * Pairing management for the native sealed listener and existing custom relay hosts.
 */

/** What the user chose, for the connector to be started with. */
export class SealedConnectionsChoice extends Context.Reference<{
  readonly current: Effect.Effect<RelayConnector.SealedChoice, ServerSettingsError>;
  readonly changes: Stream.Stream<void>;
}>("t3/cloud/SealedConnections/SealedConnectionsChoice", {
  defaultValue: () => ({
    current: Effect.succeed(RelayConnector.UNSEALED),
    changes: Stream.empty,
  }),
}) {}

/** Nearby devices can reach the machine here when encryption is on and nobody chose otherwise. */
export const DEFAULT_DIRECT_LISTEN = "0.0.0.0:7443";

export const listenIn = (listen: string): string | null => {
  if (listen === "off") return null;
  if (listen === "") return DEFAULT_DIRECT_LISTEN;
  return isDirectListener(listen) ? listen : null;
};

const choiceIn = (
  settings: Pick<Settings, "sealedConnections" | "sealedConnectionsListen">,
): RelayConnector.SealedChoice => ({
  mode: settings.sealedConnections,
  listen: settings.sealedConnections !== "off" ? listenIn(settings.sealedConnectionsListen) : null,
});

/** The connector can take requests on demand or listen on a fixed local IP and port. */
export const isDirectListener = (value: string): boolean => {
  if (value === "ask") return true;
  const host = value.slice(0, value.lastIndexOf(":"));
  return isDirectAddress(value) && NodeNet.isIP(host.replace(/^\[(.+)\]$/, "$1")) !== 0;
};

export const chosenMode = (serverSettings: ServerSettings.ServerSettingsService["Service"]) =>
  Effect.map(serverSettings.getConnectionSettings, (settings) => settings.sealedConnections);

export const layerChoice = Layer.effect(
  SealedConnectionsChoice,
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    return {
      current: Effect.map(serverSettings.getConnectionSettings, choiceIn),
      changes: yield* serverSettings.subscribeConnectionChanges,
    };
  }),
);

const secretText = (bytes: Option.Option<Uint8Array>) =>
  Option.map(bytes, (value) => new TextDecoder().decode(value));

export const isLegacySealedProvider = Effect.gen(function* () {
  const secrets = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  if (Option.isNone(secrets)) return true;
  const runtime = secretText(yield* secrets.value.get(CLOUD_ENDPOINT_RUNTIME_CONFIG));
  return Option.exists(
    Option.flatMap(runtime, decodeRuntimeConfig),
    (config) => config.providerKind === "t3_relay",
  );
});

const nativeStore = Effect.map(
  ServerConfig.ServerConfig,
  ({ stateDir }) => new SealedHostStore(stateDir),
);

function parseHostedAuthority(value: string | undefined): string {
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

const nativeInvite = Effect.fn("SealedConnections.nativeInvite")(
  function* (input: { readonly listen: string; readonly hostname?: string }) {
    const secrets = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
    if (Option.isNone(secrets)) return Result.fail("not-serving" as const);
    const publicUrl =
      input.hostname ??
      Option.getOrUndefined(secretText(yield* secrets.value.get(CLOUD_ENDPOINT_PUBLIC_URL)));
    const store = yield* nativeStore;
    return yield* Effect.tryPromise({
      try: async () => {
        const hostname = parseHostedAuthority(publicUrl);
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

/** As long as the connector lets its own half of the link work. */
const LINK_LASTS = Duration.minutes(10);

const apps = Effect.fn("SealedConnections.apps")(function* (args: ReadonlyArray<string>) {
  const executable = yield* RelayConnector.resolveExecutable(yield* HostProcess.Environment);
  if (executable === null) return Result.fail("no-connector" as const);
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const output = yield* runner
    .run({
      command: executable,
      args: ["apps", ...args, "--state-dir", path.join(stateDir, RelayConnector.STATE_DIRECTORY)],
    })
    .pipe(Effect.result);
  return Result.isSuccess(output) && output.success.code === 0
    ? Result.succeed(output.success.stdout)
    : Result.fail("not-serving" as const);
});

/**
 * One link that lets a device in at the machine and pairs it with T3 Code. Whoever holds it can use
 * it, so callers must not hand it to a client that reaches them by way of the server between.
 */
export const createLink = Effect.fn("SealedConnections.createLink")(function* (input: {
  readonly readMode: Effect.Effect<SealedConnectionsMode, ServerSettingsError>;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly readListen?: Effect.Effect<string, ServerSettingsError>;
  readonly hostname?: string;
}) {
  if ((yield* input.readMode) === "off") return unavailable("off");
  const legacy = yield* isLegacySealedProvider.pipe(Effect.orElseSucceed(() => false));
  const invite =
    legacy || !input.readListen
      ? yield* apps(["invite"])
      : yield* nativeInvite({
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

const listLegacyDevices = apps(["list"]).pipe(
  Effect.map((listed) =>
    Result.isFailure(listed)
      ? []
      : listed.success.split("\n").flatMap((line): Array<SealedDevice> => {
          const [id, ...name] = line.trim().split("  ");
          return id ? [{ id, name: name.join("  ") }] : [];
        }),
  ),
);

/** Whether it was let in until now. What it has open ends within seconds. */
export const listDevices = Effect.gen(function* () {
  if (yield* isLegacySealedProvider) return yield* listLegacyDevices;
  const store = yield* nativeStore;
  return yield* Effect.promise(() => store.list().catch(() => []));
}).pipe(Effect.orElseSucceed(() => []));

export const removeDevice = Effect.fn("SealedConnections.removeDevice")(
  function* (id: string) {
    if (yield* isLegacySealedProvider) {
      return yield* apps(["remove", id]).pipe(Effect.map((removed) => Result.isSuccess(removed)));
    }
    const store = yield* nativeStore;
    return yield* Effect.promise(() => store.remove(id).catch(() => false));
  },
  Effect.orElseSucceed(() => false),
);
