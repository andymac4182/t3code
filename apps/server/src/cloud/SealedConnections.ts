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
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RelayConnector from "./RelayConnector.ts";

/**
 * Connections that the T3 Connect server carries and cannot read. The relay connector ends them on
 * this machine and keeps its key and the devices it let in; T3 asks it to make links and lists.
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

const choiceIn = (
  settings: Pick<Settings, "sealedConnections" | "sealedConnectionsListen">,
): RelayConnector.SealedChoice => ({
  mode: settings.sealedConnections,
  listen:
    settings.sealedConnections !== "off" && isDirectListener(settings.sealedConnectionsListen)
      ? settings.sealedConnectionsListen
      : null,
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
}) {
  if ((yield* input.readMode) === "off") return unavailable("off");
  const invite = yield* apps(["invite"]);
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

export const listDevices = apps(["list"]).pipe(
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
export const removeDevice = (id: string) =>
  apps(["remove", id]).pipe(Effect.map((removed) => Result.isSuccess(removed)));
