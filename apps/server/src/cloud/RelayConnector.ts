import type { RelayManagedEndpointRuntimeConfig } from "@t3tools/contracts/relay";
import type { SealedConnectionsMode } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { RelayClientStatus } from "@t3tools/shared/relayClient";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * The connector for a `t3_relay` tunnel. It prints one JSON event a line on stdout, so nothing
 * here depends on log wording: stderr is only for people.
 */

const PATH_VARIABLE = "T3CODE_RELAY_CONNECTOR_PATH";
/** Under the server's state directory. */
export const STATE_DIRECTORY = "relay-connector";
const EXECUTABLE_NAME = "t3-relay-connector";
// Keep existing PATH installations working during the executable rename.
const LEGACY_EXECUTABLE_NAME = "tunnel-exit-node";
const HEARTBEAT_INTERVAL = Duration.seconds(15);
const MISSED_HEARTBEATS_BEFORE_RESTART = 3;

export const NOT_INSTALLED_REASON = `The relay connector was not found. Set ${PATH_VARIABLE} to its path, or put ${EXECUTABLE_NAME} on PATH.`;

// Codes stay open strings: every rejection means that only a new token helps, whatever its code.
const ConnectorEvent = Schema.Union([
  Schema.Struct({
    event: Schema.Literal("started"),
    protocol: Schema.Number,
    version: Schema.String,
  }),
  Schema.Struct({
    event: Schema.Literal("connected"),
    hostname: Schema.String,
    origin: Schema.String,
  }),
  Schema.Struct({
    event: Schema.Literal("disconnected"),
    code: Schema.String,
    retryInMs: Schema.Number,
  }),
  Schema.Struct({ event: Schema.Literal("origin"), origin: Schema.String }),
  Schema.Struct({ event: Schema.Literal("rejected"), code: Schema.String }),
  Schema.Struct({ event: Schema.Literal("heartbeat"), connected: Schema.Boolean }),
  Schema.Struct({ event: Schema.Literal("sealed"), key: Schema.String, only: Schema.Boolean }),
  Schema.Struct({ event: Schema.Literal("app_approved"), id: Schema.String, name: Schema.String }),
]);
const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(ConnectorEvent));

/** What the connector last said about itself. `null` fields are not known yet. */
export interface ConnectorReport {
  readonly connected: boolean | null;
  readonly hostname: string | null;
  readonly origin: string | null;
}

export const emptyReport: ConnectorReport = { connected: null, hostname: null, origin: null };

/** The connector this machine was told to use, or `null`. It may not exist. */
export const configuredPath = (env: NodeJS.ProcessEnv): string | null =>
  env[PATH_VARIABLE]?.trim() || null;

/**
 * The relay client a link needs, checked before the relay has said which kind of tunnel it runs.
 * A machine set up with a connector must not be asked to download cloudflared; a path that does
 * not exist is reported when the tunnel starts.
 */
export const relayClientForLink = Effect.fn("RelayConnector.relayClientForLink")(function* (
  cloudflared: Effect.Effect<RelayClientStatus>,
) {
  const executablePath = configuredPath(yield* HostProcess.Environment);
  if (executablePath === null) return yield* cloudflared;
  return {
    status: "available",
    executablePath,
    source: "override",
    version: "unknown",
  } satisfies RelayClientStatus;
});

/** The connector's path, or `null` when this machine has none. */
export const resolveExecutable = Effect.fn("RelayConnector.resolveExecutable")(function* (
  env: NodeJS.ProcessEnv,
) {
  const platform = yield* HostProcess.Platform;
  const resolve = yield* SpawnExecutableResolution;
  const override = configuredPath(env);
  return yield* Effect.promise(async () => {
    if (override !== null) return (await resolve(override, platform, env)) ?? null;
    return (
      (await resolve(EXECUTABLE_NAME, platform, env)) ??
      (await resolve(LEGACY_EXECUTABLE_NAME, platform, env)) ??
      null
    );
  });
});

/** Whether connections that the relay cannot read are taken, and where besides at the relay. */
export interface SealedChoice {
  readonly mode: SealedConnectionsMode;
  readonly listen: string | null;
}

export const UNSEALED: SealedChoice = { mode: "off", listen: null };

export interface SealedStart extends SealedChoice {
  /** What they lead to. */
  readonly port: number;
}

export const command = (input: {
  readonly executablePath: string;
  readonly token: string;
  readonly stateDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly forceKillAfter: Duration.Input;
  readonly sealed: SealedStart;
}) => {
  const env: NodeJS.ProcessEnv = {
    ...input.env,
    RELAY_CONNECTOR_TOKEN: input.token,
    RELAY_CONNECTOR_STATE_DIR: input.stateDir,
  };
  // An inherited listener must not survive an opt-out. Windows folds environment key case.
  for (const key of Object.keys(env)) {
    if (/^RELAY_CONNECTOR_(?:DIRECT|SEALED|SEALED_ORIGIN)$/i.test(key)) delete env[key];
  }
  if (input.sealed.mode !== "off") {
    env.RELAY_CONNECTOR_SEALED = input.sealed.mode;
    env.RELAY_CONNECTOR_SEALED_ORIGIN = `127.0.0.1:${input.sealed.port}`;
    if (input.sealed.listen !== null) env.RELAY_CONNECTOR_DIRECT = input.sealed.listen;
  }
  return ChildProcess.make(input.executablePath, ["connector"], {
    detached: false,
    forceKillAfter: input.forceKillAfter,
    env,
    shell: false,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
};

/**
 * Keeps `report` current and calls the hooks as the connector reports. Untraced: it lasts as long
 * as the connector's output.
 */
export const observe = Effect.fnUntraced(function* (input: {
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly config: RelayManagedEndpointRuntimeConfig;
  readonly report: Ref.Ref<ConnectorReport>;
  readonly onConnected: Effect.Effect<void>;
  readonly onReadinessChanged: Effect.Effect<void>;
  readonly onRejected: Effect.Effect<void>;
  readonly onHeartbeat: Effect.Effect<void>;
  readonly sealed: SealedConnectionsMode;
  /** The connector connects without taking sealed connections as it was told to. */
  readonly onUnsealed: Effect.Effect<void>;
}) {
  let sealed: SealedConnectionsMode = "off";
  const attributes = {
    pid: Number(input.child.pid),
    tunnelId: input.config.tunnelId,
    tunnelName: input.config.tunnelName,
  };
  const redact = (line: string) => line.replaceAll(input.config.connectorToken, "<redacted>");
  const setConnected = (connected: boolean) =>
    Ref.getAndUpdate(input.report, (report) => ({ ...report, connected })).pipe(
      Effect.flatMap((previous) =>
        previous.connected === connected ? Effect.void : input.onReadinessChanged,
      ),
    );

  const handleLine = Effect.fnUntraced(function* (line: string) {
    const decoded = decodeEvent(line);
    if (Option.isNone(decoded)) {
      yield* Effect.logDebug("Relay connector event ignored", {
        ...attributes,
        output: redact(line),
      });
      return;
    }
    const event = decoded.value;
    switch (event.event) {
      case "started":
        yield* setConnected(false);
        return yield* Effect.logInfo("Relay connector started", {
          ...attributes,
          protocol: event.protocol,
          version: event.version,
        });
      case "sealed":
        sealed = event.only ? "only" : "on";
        return;
      case "app_approved":
        return yield* Effect.logInfo("A device was let in over a sealed connection", {
          ...attributes,
          deviceName: event.name,
        });
      case "connected":
        // An older connector ignores what it does not know, and would serve in the clear.
        if (sealed !== input.sealed) yield* input.onUnsealed;
        yield* Ref.set(input.report, {
          connected: true,
          hostname: event.hostname,
          origin: event.origin,
        });
        yield* Effect.logInfo("Relay client tunnel connection registered", {
          ...attributes,
          hostname: event.hostname,
          origin: event.origin,
        });
        return yield* input.onConnected;
      case "disconnected":
        yield* Effect.logInfo("Relay client tunnel connection lost; the connector retries", {
          ...attributes,
          code: event.code,
          retryInMs: event.retryInMs,
        });
        return yield* setConnected(false);
      case "origin":
        return yield* Ref.update(input.report, (report) => ({ ...report, origin: event.origin }));
      case "rejected":
        yield* Effect.logWarning("Relay client tunnel was rejected; requesting recovery", {
          ...attributes,
          code: event.code,
        });
        yield* setConnected(false);
        return yield* input.onRejected;
      case "heartbeat":
        yield* setConnected(event.connected);
        return yield* input.onHeartbeat;
    }
  });

  const lines = (output: typeof input.child.stdout) =>
    output.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line.trim().length > 0),
    );
  yield* Effect.all(
    [
      Stream.runForEach(lines(input.child.stdout), handleLine),
      Stream.runForEach(lines(input.child.stderr), (line) =>
        Effect.logInfo("Relay connector output", { ...attributes, output: redact(line) }),
      ),
    ],
    { concurrency: 2, discard: true },
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Relay client output observer failed", { cause, ...attributes }),
    ),
  );
});

/**
 * Returns once the connector has missed enough heartbeats to count as hung. Waits are counted one
 * at a time, so a machine waking from sleep costs one miss instead of a restart.
 */
export const awaitHang = Effect.fnUntraced(function* (heartbeats: Queue.Dequeue<void>) {
  let missed = 0;
  while (missed < MISSED_HEARTBEATS_BEFORE_RESTART) {
    const beat = yield* Queue.take(heartbeats).pipe(Effect.timeoutOption(HEARTBEAT_INTERVAL));
    missed = Option.isSome(beat) ? 0 : missed + 1;
  }
});
