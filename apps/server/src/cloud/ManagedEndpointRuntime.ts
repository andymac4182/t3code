import {
  isManagedTunnelProvider,
  type RelayManagedEndpointRuntimeConfig,
  type RelayManagedTunnelProviderKind,
} from "@t3tools/contracts/relay";
import { RotatingFileSink, RotatingFileSinkError } from "@t3tools/shared/logging";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as RelayClientLedger from "./RelayClientLedger.ts";
import * as RelayConnector from "./RelayConnector.ts";
import * as SealedConnections from "./SealedConnections.ts";

export type CloudManagedEndpointRuntimeStatus =
  | {
      readonly status: "disabled";
    }
  | {
      readonly status: "failed";
      readonly providerKind: RelayManagedEndpointRuntimeConfig["providerKind"];
      readonly failure: "unsupported-platform" | "not-installed" | "spawn-failed";
      readonly reason: string;
      readonly tunnelId?: string;
      readonly tunnelName?: string;
    }
  | {
      readonly status: "running";
      readonly providerKind: RelayManagedTunnelProviderKind;
      readonly pid: number;
      readonly tunnelId?: string;
      readonly tunnelName?: string;
    }
  | {
      readonly status: "unsupported";
      readonly providerKind: RelayManagedEndpointRuntimeConfig["providerKind"];
    };

/** What the running connector reports about itself. `null` fields are not known yet. */
export interface ConnectorFacts {
  readonly providerKind: RelayManagedTunnelProviderKind;
  readonly pid: number;
  readonly readyConnections: number | null;
  /** The public tunnel hostname, which the connector learns once it connects. */
  readonly hostname: string | null;
  /** The local origin the relay routes the public hostname to. */
  readonly origin: string | null;
  readonly protocol: string | null;
  /** When this tunnel last connected, or was configured if later. Restarts alone keep it. */
  readonly connectedOrConfiguredAt: Effect.Effect<number>;
}

export interface CloudManagedEndpointRecoveryRequest {
  readonly config: RelayManagedEndpointRuntimeConfig;
  /** The edge rejected the tunnel itself, so recovery can replace it instead of retrying a local failure. */
  readonly tunnelRejected: boolean;
  /** Public DNS lost the tunnel's hostname, so the relay must not trust its stored record. */
  readonly dnsMissing: boolean;
  /** Nothing else asked, so the connector is up and a failed repair can wait for the next request. */
  readonly dnsOnly: boolean;
  /** Wakes a long cooldown if the edge rejects the tunnel while this request is waiting. */
  readonly nextRejection: Effect.Effect<void>;
}

export class CloudManagedEndpointRuntime extends Context.Service<
  CloudManagedEndpointRuntime,
  {
    readonly applyConfig: (
      config: RelayManagedEndpointRuntimeConfig | null,
    ) => Effect.Effect<CloudManagedEndpointRuntimeStatus>;
    /** `null` when no connector is running. */
    readonly inspectConnector: Effect.Effect<ConnectorFacts | null>;
    /** Emits when a connector registers a connection or its readiness changes. */
    readonly readinessChanged: Stream.Stream<void>;
    readonly recoveryRequests: Stream.Stream<CloudManagedEndpointRecoveryRequest>;
    readonly requestRecovery: (
      config: RelayManagedEndpointRuntimeConfig,
      reason?: { readonly dnsMissing: boolean },
    ) => Effect.Effect<void>;
    /**
     * Restarts the connector if it still runs as `pid` and `stillDead` holds once it has
     * the lock. Returns whether it sent the restart.
     */
    readonly restartConnector: (
      pid: number,
      stillDead: Effect.Effect<boolean>,
    ) => Effect.Effect<boolean>;
    readonly tunnelConnected: Stream.Stream<void>;
    /** Whether T3 Connect serves this machine, even while its connector is down; current first. */
    readonly tunnelWanted: Stream.Stream<boolean>;
    readonly withLinkStateLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }
>()("t3/cloud/ManagedEndpointRuntime/CloudManagedEndpointRuntime") {}

/** What supervising a connector needs, whichever program it runs. */
interface ConnectorProcess {
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly scope: Scope.Closeable;
  readonly configKey: string;
  readonly config: RelayManagedEndpointRuntimeConfig;
  readonly startedAtMillis: number;
  readonly registered: Deferred.Deferred<void>;
}

interface CloudflaredConnector extends ConnectorProcess {
  readonly providerKind: "cloudflare_tunnel";
  readonly executable: RelayClient.AvailableRelayClient;
  readonly metricsAddress: Deferred.Deferred<string>;
  readonly protocol: Ref.Ref<string | null>;
  /** `--protocol http2` came from the automatic fallback, so it rolls back if it never registers. */
  readonly automaticHttp2: boolean;
  readonly superseded: Ref.Ref<CloudflaredConnector | null>;
}

interface StructuredConnector extends ConnectorProcess {
  readonly providerKind: "t3_relay";
  readonly report: Ref.Ref<RelayConnector.ConnectorReport>;
  readonly sealed: RelayConnector.SealedChoice;
}

type ActiveConnector = CloudflaredConnector | StructuredConnector;

interface ConnectorLaunchFailure {
  readonly failure: "unsupported-platform" | "not-installed" | "spawn-failed";
  readonly reason: string;
}

/** A program that is ready to start, and how to watch it once it runs. */
interface ConnectorLaunch {
  readonly command: ChildProcess.Command;
  readonly logAttributes: Readonly<Record<string, unknown>>;
  readonly onStartFailure: Effect.Effect<void>;
  /** Runs before anything else sees the connector. Each watcher ends with the connector's scope. */
  readonly attach: (process: ConnectorProcess) => Effect.Effect<{
    readonly connector: ActiveConnector;
    readonly watchers: ReadonlyArray<Effect.Effect<unknown>>;
  }>;
}

// An instantly failing relay client otherwise respawns ~100 times/sec and exhausts V8 via tracing.
const isRotatingFileSinkError = Schema.is(RotatingFileSinkError);

const RELAY_RESTART_STABLE_UPTIME_MS = 30_000;
const RELAY_RESTART_BACKOFF_BASE_MS = 1_000;
const RELAY_RESTART_BACKOFF_MAX_MS = 60_000;
// Newly created tunnels can fail authorization briefly while Cloudflare propagates their token.
const TUNNEL_AUTHORIZATION_FAILURES_BEFORE_RECOVERY = 4;
// Unknown rejection wording can leave a dead tunnel unconnected; periodically request recovery.
const CONNECTOR_REGISTRATION_TIMEOUT = Duration.minutes(3);
// cloudflared resolves edges only at startup and can keep dialing stale addresses after a network change.
const CONNECTOR_READINESS_INTERVAL = Duration.seconds(30);
const CONNECTOR_READINESS_REQUEST_TIMEOUT = Duration.seconds(5);
const CONNECTOR_NOT_READY_CHECKS_BEFORE_RESTART = 6;
const CONNECTOR_NOT_READY_CHECKS_MAX = 60;
// cloudflared stuck on a dead HTTP/2 socket can ignore SIGTERM for minutes.
const RELAY_CLIENT_FORCE_KILL_AFTER = Duration.seconds(5);
const RELAY_CLIENT_METRICS_LINE = /\bStarting metrics server on (127\.0\.0\.1:\d+)\/metrics\b/u;
const RELAY_CLIENT_PROTOCOL = /\bprotocol=(\w+)/u;
const RELAY_CLIENT_CONN_INDEX = /\bconnIndex=(\d+)/u;
// cloudflared's metrics server: `/ready` answers 200 or 503 with this body, and
// `/config` holds the ingress rules the edge pushed after the first connection.
const ConnectorReadyBody = Schema.Struct({ readyConnections: Schema.Number });
const ConnectorConfigBody = Schema.Struct({
  config: Schema.Struct({
    ingress: Schema.optional(
      Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            hostname: Schema.optional(Schema.String),
            service: Schema.optional(Schema.String),
          }),
        ),
      ),
    ),
  }),
});
// cloudflared never leaves QUIC after one success. One UDP stall times out every connection
// at once, so timeouts within QUIC_OUTAGE_SPAN_MS of an outage's start are one outage; a
// registered connector also needs two connIndex values and a re-registration in between.
const QUIC_STALLS_BEFORE_HTTP2 = 30;
const QUIC_OUTAGES_BEFORE_HTTP2 = 3;
const QUIC_OUTAGE_SPAN_MS = 10_000;
const QUIC_STALL_WINDOW_MS = 5 * 60_000;
// cloudflared exits when its first QUIC registration times out, before its own fallback runs.
const QUIC_STARTUP_FAILURES_BEFORE_HTTP2 = 3;
// Retry QUIC on a later startup after transient failures or network changes; reuse never renews this hint.
const HTTP2_FALLBACK_TTL_MS = 24 * 60 * 60_000;
const HTTP2_FALLBACK_STATE = "cloud-endpoint-http2-fallback";
const Http2Fallback = Schema.fromJsonString(Schema.Struct({ fellBackAt: Schema.Number }));
const decodeHttp2Fallback = Schema.decodeUnknownOption(Http2Fallback);
const encodeHttp2Fallback = Schema.encodeSync(Http2Fallback);
// A failed background install of the pinned relay client is retried no sooner
// than this, so a crash-looping connector or an offline host does not redownload
// on every reconcile.
const RELAY_CLIENT_INSTALL_RETRY_INTERVAL_MS = 10 * 60_000;
export const RELAY_CLIENT_LOG_FILE = "relay-client.ndjson";

/** Preserve user-chosen PATH binaries and overrides; CLI downloads require consent. */
function needsPinnedRelayClient(executable: RelayClient.RelayClientStatus): boolean {
  return (
    executable.status === "missing" ||
    (executable.status === "available" &&
      executable.source === "managed" &&
      !RelayClient.isPinnedManagedRelayClient(executable))
  );
}

function classifyRelayClientOutput(
  line: string,
): "connected" | "unregistered" | "warning" | "debug" {
  if (/\bRegistered tunnel connection\b/iu.test(line)) {
    return "connected";
  }
  // cloudflared logs a browser closing its request mid-stream as ERR; the tunnel itself is fine.
  if (
    /\bERR\s+(?:Request failed\s+)?error="(?:Incoming request ended abruptly: context canceled|stream \d+ canceled by remote with error code 0)"(?:\s|$)/u.test(
      line,
    )
  ) {
    return "debug";
  }
  // cloudflared uses zerolog FTL/PNC for fatal/panic; classify them above debug too.
  if (/\b(?:ERR|WRN|FTL|PNC)\b/u.test(line)) {
    return "warning";
  }
  return /\bINF\b.*\bUnregistered tunnel connection\b/u.test(line) ? "unregistered" : "debug";
}

/** Edge rejection wording varies; any Unauthorized registration error counts. */
export function isRejectedRelayClientTunnelOutput(line: string): boolean {
  return (
    /\bRegister tunnel error from server side\b/iu.test(line) &&
    /error="(?:Unauthorized:[^"]*|Failed to get tunnel|Tunnel not found|Record for tunnel not found|Invalid tunnel secret)"/iu.test(
      line,
    )
  );
}

/** QUIC idle and handshake timeouts; other dial errors such as an unreachable network do not count. */
function isQuicTimeoutOutput(line: string): boolean {
  return /\btimeout: (?:no recent network activity|handshake did not complete in time)\b/u.test(
    line,
  );
}

function isQuicRegistrationTimeoutOutput(line: string): boolean {
  return (
    line.includes("initial tunnel connection failed") &&
    /context deadline exceeded|rpc: connection closed/u.test(line)
  );
}

export function isRetryableManagedEndpointRuntimeStatus(status: unknown): boolean {
  if (typeof status !== "object" || status === null || !("status" in status)) {
    return false;
  }
  if (status.status !== "failed" || !("failure" in status)) {
    return false;
  }
  return status.failure === "not-installed" || status.failure === "spawn-failed";
}

function runtimeConfigKey(config: RelayManagedEndpointRuntimeConfig): string {
  return JSON.stringify({
    providerKind: config.providerKind,
    connectorToken: config.connectorToken,
    tunnelId: config.tunnelId ?? null,
    tunnelName: config.tunnelName ?? null,
  });
}

const tunnelIdentity = (config: RelayManagedEndpointRuntimeConfig) => ({
  ...(config.tunnelId ? { tunnelId: config.tunnelId } : {}),
  ...(config.tunnelName ? { tunnelName: config.tunnelName } : {}),
});

const stopConnector = (connector: ActiveConnector | null) =>
  connector
    ? Scope.close(connector.scope, Exit.void).pipe(
        Effect.tap(() =>
          Effect.logInfo("Relay client stopped", {
            pid: Number(connector.child.pid),
          }),
        ),
        Effect.ignore,
      )
    : Effect.void;

const stopSuperseded = (connector: CloudflaredConnector) =>
  Effect.uninterruptible(
    Ref.getAndSet(connector.superseded, null).pipe(Effect.flatMap(stopConnector)),
  );

/** @public */
export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const relayClient = yield* RelayClient.RelayClient;
  const relayClientLedger = yield* RelayClientLedger.RelayClientLedger;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  // Without T3 Connect no connector ever runs, whoever asks for one.
  const connectAllowed = ManagedLimits.allowsConnect(yield* ManagedPolicy.ManagedPolicy);
  const activeRef = yield* Ref.make<ActiveConnector | null>(null);
  const desiredConfigRef = yield* Ref.make<RelayManagedEndpointRuntimeConfig | null>(null);
  const connectedOrConfiguredAtRef = yield* Ref.make(0);
  const tunnelWanted = yield* SubscriptionRef.make(false);
  const recoveryRequests = yield* Queue.sliding<CloudManagedEndpointRecoveryRequest>(1);
  let nextRejection = yield* Deferred.make<void>();
  let pending: CloudManagedEndpointRecoveryRequest | undefined;
  const offerRecovery = (
    config: RelayManagedEndpointRuntimeConfig,
    { rejected = false, dnsMissing = false } = {},
  ) =>
    Effect.sync(() => {
      if (rejected) {
        Deferred.doneUnsafe(nextRejection, Effect.void);
        nextRejection = Deferred.makeUnsafe<void>();
      }
      // An exit or watchdog can replace the queued request before the consumer catches up.
      const replaced =
        pending && runtimeConfigKey(pending.config) === runtimeConfigKey(config)
          ? pending
          : undefined;
      pending = {
        config,
        tunnelRejected: rejected || replaced?.tunnelRejected === true,
        dnsMissing: dnsMissing || replaced?.dnsMissing === true,
        dnsOnly: dnsMissing && replaced?.dnsOnly !== false,
        nextRejection: Deferred.await(nextRejection),
      };
      Queue.offerUnsafe(recoveryRequests, pending);
    });
  const tunnelConnections = yield* Queue.sliding<void>(1);
  const readinessChanges = yield* Queue.sliding<void>(1);
  const reconcileSemaphore = yield* Semaphore.make(1);
  const restartDelayRef = yield* Ref.make(0);
  const linkStateSemaphore = yield* Semaphore.make(1);
  const runtimeScope = yield* Effect.scope;
  const installInFlightRef = yield* Ref.make(false);
  const lastInstallFailureAtRef = yield* Ref.make<number | null>(null);
  const prunedRef = yield* Ref.make(false);
  const retryLoopRunningRef = yield* Ref.make(false);
  const notReadyChecksBeforeRestartRef = yield* Ref.make(CONNECTOR_NOT_READY_CHECKS_BEFORE_RESTART);
  // Except on Linux, the relay client shares the server's process group, so it exits on these signals before the finalizer runs.
  let shutdownSignalReceived = false;
  const onShutdownSignal = () => {
    shutdownSignalReceived = true;
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.on("SIGINT", onShutdownSignal);
      process.on("SIGTERM", onShutdownSignal);
    }),
    () =>
      Effect.sync(() => {
        process.off("SIGINT", onShutdownSignal);
        process.off("SIGTERM", onShutdownSignal);
      }),
  );
  // An explicit cloudflared transport in the environment is the user's choice.
  const env = yield* HostProcess.Environment;
  const transportChosenByUser = Option.isSome(
    yield* Config.String("TUNNEL_TRANSPORT_PROTOCOL").pipe(Config.option),
  );
  const previousFallback = transportChosenByUser
    ? Option.none()
    : yield* secrets.get(HTTP2_FALLBACK_STATE).pipe(
        Effect.map(Option.flatMap((bytes) => decodeHttp2Fallback(new TextDecoder().decode(bytes)))),
        Effect.orElseSucceed(() => Option.none()),
      );
  const now = yield* Clock.currentTimeMillis;
  const hasLiveFallback =
    Option.isSome(previousFallback) &&
    now >= previousFallback.value.fellBackAt &&
    now - previousFallback.value.fellBackAt < HTTP2_FALLBACK_TTL_MS;
  const http2Ref = yield* Ref.make(hasLiveFallback);
  // The hint is written at most once per process, so reuse never renews its lifetime.
  // "suspect": its HTTP/2 connector did not register, and a QUIC registration next proves it stale.
  const savedHintRef = yield* Ref.make<"none" | "saved" | "suspect">(
    hasLiveFallback ? "saved" : "none",
  );
  const quicStallsRef = yield* Ref.make<ReadonlyArray<number>>([]);
  const quicStartupFailuresRef = yield* Ref.make(0);
  const sealedConnections = yield* SealedConnections.SealedConnectionsChoice;
  const readSealedChoice = Effect.result(sealedConnections.current);
  let reconcileConfig: (
    config: RelayManagedEndpointRuntimeConfig | null,
    superseded?: CloudflaredConnector | null,
    settingsChange?: {
      readonly choice: Effect.Success<typeof readSealedChoice>;
      readonly running: ActiveConnector | null;
    },
  ) => Effect.Effect<CloudManagedEndpointRuntimeStatus>;

  const { logsDir, port, stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const relayClientLogPath = path.join(logsDir, RELAY_CLIENT_LOG_FILE);
  // Synchronous appends avoid a flush timer for this low-volume log.
  const fallbackLoggers = yield* Effect.service(Logger.CurrentLoggers);
  let writeFailureReported = false;
  const relayClientLog = yield* Effect.try({
    try: () =>
      new RotatingFileSink({
        filePath: relayClientLogPath,
        maxBytes: 1024 * 1024,
        maxFiles: 2,
        throwOnError: true,
      }),
    catch: (cause) =>
      isRotatingFileSinkError(cause)
        ? cause
        : new RotatingFileSinkError({
            operation: "initialize",
            filePath: relayClientLogPath,
            cause,
          }),
  }).pipe(
    Effect.map((sink) =>
      Logger.make((options) => {
        try {
          const entry = Logger.formatJson.log(options);
          const bytes = Buffer.byteLength(entry) + 1;
          sink.write(
            bytes <= 1024 * 1024
              ? `${entry}\n`
              : `${JSON.stringify({
                  timestamp: options.date.toISOString(),
                  level: options.logLevel.toUpperCase(),
                  message: ["Relay client log entry omitted: exceeds 1 MiB", { bytes }],
                })}\n`,
          );
        } catch {
          if (!writeFailureReported) {
            writeFailureReported = true;
            for (const logger of fallbackLoggers) {
              logger.log({
                ...options,
                logLevel: "Warn",
                message: ["Relay client log unavailable", { filePath: relayClientLogPath }],
              });
            }
          }
        }
      }),
    ),
    Effect.catch((error) =>
      Effect.logWarning("Relay client log unavailable", {
        filePath: relayClientLogPath,
        cause: error,
      }).pipe(Effect.as(undefined)),
    ),
  );
  // Forked connector fibers inherit this logger after the applyConfig span ends.
  const withRelayClientLog = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    relayClientLog ? Effect.withLogger(effect, relayClientLog) : effect;

  const stopActive = Effect.uninterruptible(
    Effect.gen(function* () {
      const active = yield* Ref.getAndSet(activeRef, null);
      yield* stopConnector(active);
    }),
  );

  // Restore ownership before probing so the supervisor cannot miss an exit.
  const restorePreviousConnector = Effect.fnUntraced(function* (
    previous: ActiveConnector | null,
    fallback: ActiveConnector | null,
  ) {
    if (!previous) return false;
    yield* Ref.set(activeRef, previous);
    const previousRunning = yield* previous.child.isRunning.pipe(Effect.orElseSucceed(() => false));
    if (previousRunning) {
      yield* Queue.offer(readinessChanges, undefined);
      return true;
    }
    yield* Ref.update(activeRef, (current) => (current === previous ? fallback : current));
    return false;
  });

  const restoreSupersededConnector = Effect.fnUntraced(function* (connector: CloudflaredConnector) {
    if (yield* Deferred.isDone(connector.registered)) return null;
    const previous = yield* Ref.getAndSet(connector.superseded, null);
    if (!previous) return null;
    if (yield* restorePreviousConnector(previous, connector)) {
      const previousUsesHttp2 =
        previous.automaticHttp2 || (yield* Ref.get(previous.protocol)) === "http2";
      if (connector.automaticHttp2 && !previousUsesHttp2) {
        yield* rollBackHttp2("exited before registering");
        yield* Ref.update(savedHintRef, (hint) => (hint === "saved" ? "suspect" : hint));
      }
      yield* stopConnector(connector);
      return previous;
    }
    yield* stopConnector(previous);
    return null;
  }, Effect.uninterruptible);

  const handoffConnector = (
    config: RelayManagedEndpointRuntimeConfig,
    detachPrevious: Effect.Effect<CloudflaredConnector | null>,
    onStartFailure: (status: CloudManagedEndpointRuntimeStatus) => Effect.Effect<void> = () =>
      Effect.void,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const previous = yield* detachPrevious;
        const status = yield* restore(reconcileConfig(config, previous)).pipe(
          Effect.onInterrupt(() =>
            Ref.get(activeRef).pipe(
              Effect.flatMap((current) =>
                current === null ? stopConnector(previous) : Effect.void,
              ),
            ),
          ),
        );
        const next = yield* Ref.get(activeRef);
        if (!next) {
          yield* onStartFailure(status);
          if (yield* restorePreviousConnector(previous, null)) {
            return;
          }
          yield* stopConnector(previous);
          yield* offerRecovery(config);
        }
      }),
    );

  // Lives until connector exit and starts replacements; avoid nested lifetime spans.
  const superviseConnector = Effect.fnUntraced(
    function* (connector: ActiveConnector) {
      const result = yield* Effect.result(connector.child.exitCode);
      const activeAtExit = yield* Ref.get(activeRef);
      if (
        activeAtExit?.child.pid !== connector.child.pid ||
        activeAtExit.configKey !== connector.configKey
      ) {
        return;
      }
      let registered = yield* Deferred.isDone(connector.registered);
      if (
        connector.providerKind === "cloudflare_tunnel" &&
        !registered &&
        (yield* Ref.get(connector.superseded)) !== null
      ) {
        const handled = yield* reconcileSemaphore.withPermits(1)(
          Effect.gen(function* () {
            const active = yield* Ref.get(activeRef);
            if (
              active?.child.pid !== connector.child.pid ||
              active.configKey !== connector.configKey
            ) {
              return true;
            }
            const desiredConfig = yield* Ref.get(desiredConfigRef);
            if (
              shutdownSignalReceived ||
              !desiredConfig ||
              runtimeConfigKey(desiredConfig) !== connector.configKey
            ) {
              yield* Ref.set(activeRef, null);
              yield* stopConnector(connector);
              return true;
            }
            const previous = yield* restoreSupersededConnector(connector);
            if (!previous) {
              return false;
            }
            yield* Effect.logWarning(
              "Updated relay client exited before registering; keeping previous connector",
              {
                pid: Number(connector.child.pid),
                previousPid: Number(previous.child.pid),
                ...(Result.isSuccess(result)
                  ? { exitCode: Number(result.success) }
                  : { cause: result.failure }),
                tunnelId: connector.config.tunnelId,
                tunnelName: connector.config.tunnelName,
              },
            );
            return true;
          }),
        );
        if (handled) {
          return;
        }
        registered = yield* Deferred.isDone(connector.registered);
      }
      if (connector.providerKind === "cloudflare_tunnel" && !registered) {
        yield* noteUnregisteredExit(connector);
      }
      const uptimeMillis = (yield* Clock.currentTimeMillis) - connector.startedAtMillis;
      // Uptime alone is not stability: on a dead resolver cloudflared retries edge discovery past the threshold.
      const stable = uptimeMillis >= RELAY_RESTART_STABLE_UPTIME_MS && registered;
      // Back off outside the semaphore so config changes remain responsive; recheck config afterwards.
      const restartDelayMillis = yield* Ref.modify(restartDelayRef, (current) => {
        if (stable) {
          return [0, RELAY_RESTART_BACKOFF_BASE_MS];
        }
        return [
          current,
          current === 0
            ? RELAY_RESTART_BACKOFF_BASE_MS
            : Math.min(current * 2, RELAY_RESTART_BACKOFF_MAX_MS),
        ];
      });
      if (restartDelayMillis > 0) {
        yield* Effect.logWarning("Relay client is crash-looping; delaying restart", {
          pid: Number(connector.child.pid),
          uptimeMillis,
          restartDelayMillis,
          tunnelId: connector.config.tunnelId,
          tunnelName: connector.config.tunnelName,
        });
        yield* Effect.sleep(Duration.millis(restartDelayMillis));
      }
      yield* reconcileSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const active = yield* Ref.get(activeRef);
          if (
            active?.child.pid !== connector.child.pid ||
            active.configKey !== connector.configKey
          ) {
            return;
          }
          yield* Ref.set(activeRef, null);
          yield* stopConnector(connector);

          const desiredConfig = yield* Ref.get(desiredConfigRef);
          if (
            shutdownSignalReceived ||
            !desiredConfig ||
            runtimeConfigKey(desiredConfig) !== connector.configKey
          ) {
            return;
          }

          yield* Effect.logWarning("Relay client exited; restarting", {
            pid: Number(connector.child.pid),
            ...(Result.isSuccess(result)
              ? { exitCode: Number(result.success) }
              : { cause: result.failure }),
            tunnelId: connector.config.tunnelId,
            tunnelName: connector.config.tunnelName,
          });
          yield* offerRecovery(connector.config);
          yield* reconcileConfig(desiredConfig);
        }),
      );
    },
    Effect.catchCause((cause) => Effect.logWarning("Relay client supervisor failed", { cause })),
  );

  const activeCloudflared = Ref.get(activeRef).pipe(
    Effect.map((active) => (active?.providerKind === "cloudflare_tunnel" ? active : null)),
  );

  // Keep the old connector until its replacement registers, preserving the relay connection.
  const installPinnedRelayClient = Effect.acquireUseRelease(
    Ref.getAndSet(installInFlightRef, true),
    (alreadyInFlight) =>
      alreadyInFlight
        ? Effect.void
        : Effect.logInfo("Installing the pinned relay client", {
            version: RelayClient.CLOUDFLARED_VERSION,
          }).pipe(
            Effect.andThen(
              relayClient.install.pipe(
                Effect.tap(() => Ref.set(lastInstallFailureAtRef, null)),
                Effect.flatMap((installed) =>
                  reconcileSemaphore.withPermits(1)(
                    Effect.gen(function* () {
                      const desiredConfig = yield* Ref.get(desiredConfigRef);
                      if (!desiredConfig || desiredConfig.providerKind !== "cloudflare_tunnel")
                        return;
                      const active = yield* activeCloudflared;
                      // Self-updated binaries share the pinned path; compare versions to detect replacements.
                      if (
                        active?.executable.executablePath === installed.executablePath &&
                        active.executable.version === installed.version
                      ) {
                        return;
                      }
                      // A scanner can block a fresh binary's probe; retry instead of restarting onto the older binary.
                      const resolved = yield* relayClient.resolve;
                      if (
                        resolved.status !== "available" ||
                        resolved.executablePath !== installed.executablePath ||
                        resolved.version !== installed.version
                      ) {
                        return;
                      }
                      yield* Effect.logInfo("Relay client installed; moving the connector to it", {
                        version: installed.version,
                        previousVersion: active?.executable.version,
                      });
                      yield* handoffConnector(
                        desiredConfig,
                        Ref.set(activeRef, null).pipe(Effect.as(active)),
                        (status) =>
                          Effect.logWarning("Relay client did not start after the update", status),
                      );
                    }),
                  ),
                ),
                Effect.catchTags({
                  RelayClientInstallError: (error) =>
                    Clock.currentTimeMillis.pipe(
                      Effect.flatMap((failedAt) => Ref.set(lastInstallFailureAtRef, failedAt)),
                      Effect.andThen(
                        Effect.logWarning("Could not install the pinned relay client", {
                          reason: error.reason,
                          message: error.message,
                          cause: error.cause,
                        }),
                      ),
                    ),
                }),
              ),
            ),
          ),
    (alreadyInFlight) => (alreadyInFlight ? Effect.void : Ref.set(installInFlightRef, false)),
  );

  const ensurePinnedRelayClient = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const lastFailureAt = yield* Ref.get(lastInstallFailureAtRef);
    if (lastFailureAt !== null && now - lastFailureAt < RELAY_CLIENT_INSTALL_RETRY_INTERVAL_MS) {
      return;
    }
    yield* installPinnedRelayClient;
  }).pipe(Effect.forkIn(runtimeScope), Effect.asVoid);

  // Retry installs skipped by applyConfig without the failure gate.
  const retryPinnedRelayClientInstall = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(Duration.millis(RELAY_CLIENT_INSTALL_RETRY_INTERVAL_MS));
      const desiredConfig = yield* Ref.get(desiredConfigRef);
      if (!desiredConfig || desiredConfig.providerKind !== "cloudflare_tunnel") return;
      // An installed pin still needs activation after a failed probe or while an older connector runs.
      const active = yield* activeCloudflared;
      if (active && !needsPinnedRelayClient(active.executable)) {
        if ((yield* Ref.get(active.superseded)) === null) return;
        continue;
      }
      yield* installPinnedRelayClient;
    }
  }).pipe(Effect.ensuring(Ref.set(retryLoopRunningRef, false)));

  const startPinnedRelayClientRetries = Effect.gen(function* () {
    if (yield* Ref.getAndSet(retryLoopRunningRef, true)) return;
    yield* Effect.forkIn(retryPinnedRelayClientInstall, runtimeScope);
  });

  // Registration retries can last for the connector lifetime; keep this loop untraced.
  const watchConnectorRegistration = Effect.fnUntraced(
    function* (connector: CloudflaredConnector) {
      yield* Effect.sleep(CONNECTOR_REGISTRATION_TIMEOUT);
      if (yield* Deferred.isDone(connector.registered)) return true;
      if (connector.automaticHttp2) {
        yield* Effect.logWarning("Relay client has not registered over HTTP/2; restarting it", {
          pid: Number(connector.child.pid),
          tunnelId: connector.config.tunnelId,
          tunnelName: connector.config.tunnelName,
        });
        // The supervisor rolls back to automatic transport and restarts it.
        yield* connector.child
          .kill({ forceKillAfter: RELAY_CLIENT_FORCE_KILL_AFTER })
          .pipe(Effect.ignore);
        return true;
      }
      yield* Effect.logWarning(
        "Relay client has not registered a tunnel connection; requesting recovery",
        {
          pid: Number(connector.child.pid),
          tunnelId: connector.config.tunnelId,
          tunnelName: connector.config.tunnelName,
        },
      );
      yield* offerRecovery(connector.config);
      return false;
    },
    Effect.repeat({ until: (connected) => connected }),
  );

  // Only an explicit 503 counts: a failed request says nothing about the
  // Readiness polling runs for the connector lifetime; keep this loop untraced.
  const watchConnectorReadiness = Effect.fnUntraced(function* (connector: CloudflaredConnector) {
    const readyUrl = `http://${yield* Deferred.await(connector.metricsAddress)}/ready`;
    let notReadyChecks = 0;
    let lastReady: boolean | null = null;
    while (true) {
      yield* Effect.sleep(CONNECTOR_READINESS_INTERVAL);
      const status = yield* httpClient.get(readyUrl).pipe(
        Effect.map((response) => response.status),
        Effect.scoped,
        Effect.withTracerEnabled(false),
        Effect.timeoutOption(CONNECTOR_READINESS_REQUEST_TIMEOUT),
        Effect.orElseSucceed(() => Option.none<number>()),
      );
      if (Option.isNone(status)) continue;
      if (status.value === 200 || status.value === 503) {
        const ready = status.value === 200;
        if (ready !== lastReady) yield* Queue.offer(readinessChanges, undefined);
        lastReady = ready;
      }
      if (status.value === 200) {
        notReadyChecks = 0;
        yield* Ref.set(notReadyChecksBeforeRestartRef, CONNECTOR_NOT_READY_CHECKS_BEFORE_RESTART);
        continue;
      }
      if (status.value !== 503) continue;
      notReadyChecks += 1;
      const threshold = yield* Ref.get(notReadyChecksBeforeRestartRef);
      if (notReadyChecks < threshold) continue;
      notReadyChecks = 0;
      yield* Ref.set(
        notReadyChecksBeforeRestartRef,
        Math.min(threshold * 2, CONNECTOR_NOT_READY_CHECKS_MAX),
      );
      yield* Effect.logWarning("Relay client has no tunnel connection; restarting it", {
        pid: Number(connector.child.pid),
        notReadyChecks: threshold,
        tunnelId: connector.config.tunnelId,
        tunnelName: connector.config.tunnelName,
      });
      yield* connector.child
        .kill({ forceKillAfter: RELAY_CLIENT_FORCE_KILL_AFTER })
        .pipe(Effect.ignore);
    }
  });

  // QUIC also failing is an outage, not proof that the hint is stale.
  const keepSuspectHint = Ref.update(savedHintRef, (hint) => (hint === "suspect" ? "saved" : hint));

  const forgetStaleHttp2Fallback = Effect.fnUntraced(function* () {
    if ((yield* Ref.get(savedHintRef)) !== "suspect") return;
    yield* Ref.set(savedHintRef, "none");
    yield* secrets
      .remove(HTTP2_FALLBACK_STATE)
      .pipe(
        Effect.catch(() => Effect.logWarning("Could not remove the relay client HTTP/2 fallback")),
      );
  });

  const noteUnregisteredExit = Effect.fnUntraced(function* (connector: CloudflaredConnector) {
    if (!connector.automaticHttp2) return yield* keepSuspectHint;
    yield* rollBackHttp2("exited before registering");
    yield* Ref.update(savedHintRef, (hint) => (hint === "saved" ? "suspect" : hint));
  });

  // New QUIC evidence is required before another automatic switch.
  const rollBackHttp2 = Effect.fnUntraced(function* (reason: string) {
    yield* Ref.set(http2Ref, false);
    yield* Ref.set(quicStallsRef, []);
    yield* Ref.set(quicStartupFailuresRef, 0);
    yield* Effect.logWarning("Relay client did not connect over HTTP/2; returning to auto", {
      reason,
    });
  });

  const rememberHttp2Fallback = Effect.fnUntraced(function* () {
    yield* Ref.set(http2Ref, true);
    if ((yield* Ref.getAndSet(savedHintRef, "saved")) !== "none") return;
    yield* secrets
      .set(
        HTTP2_FALLBACK_STATE,
        new TextEncoder().encode(
          encodeHttp2Fallback({ fellBackAt: yield* Clock.currentTimeMillis }),
        ),
      )
      .pipe(
        Effect.catch(() => Effect.logWarning("Could not persist the relay client HTTP/2 fallback")),
      );
  });

  const switchToHttp2 = Effect.fnUntraced(function* (
    connector: CloudflaredConnector,
    onlyIfUnregistered = false,
  ) {
    // A registration that won the race for the lock proves QUIC works after all.
    if (onlyIfUnregistered && (yield* Deferred.isDone(connector.registered))) return;
    const active = yield* Ref.get(activeRef);
    const desiredConfig = yield* Ref.get(desiredConfigRef);
    if ((yield* Ref.get(http2Ref)) || active !== connector || !desiredConfig) return;
    yield* Ref.set(http2Ref, true);
    yield* Effect.logWarning("Relay client keeps losing QUIC connections; switching to HTTP/2", {
      pid: Number(connector.child.pid),
      tunnelId: connector.config.tunnelId,
      tunnelName: connector.config.tunnelName,
    });
    // Shutdown must not interrupt cleanup after active ownership is cleared.
    yield* handoffConnector(
      desiredConfig,
      Ref.getAndSet(connector.superseded, null).pipe(Effect.tap(() => stopActive)),
    );
  }, reconcileSemaphore.withPermits(1));

  const noteQuicStartupFailure = Effect.fnUntraced(function* (connector: CloudflaredConnector) {
    if (transportChosenByUser || (yield* Ref.get(http2Ref))) return;
    if ((yield* Ref.get(activeRef)) !== connector) return;
    yield* keepSuspectHint;
    const failures = yield* Ref.updateAndGet(quicStartupFailuresRef, (count) => count + 1);
    if (failures < QUIC_STARTUP_FAILURES_BEFORE_HTTP2) return;
    yield* Ref.set(quicStartupFailuresRef, 0);
    // The exiting connector is restarted by its supervisor, which now picks HTTP/2.
    yield* Ref.set(http2Ref, true);
    yield* Effect.logWarning("Relay client keeps failing QUIC registration; switching to HTTP/2", {
      pid: Number(connector.child.pid),
      tunnelId: connector.config.tunnelId,
      tunnelName: connector.config.tunnelName,
    });
  });

  // A connector being replaced can still register, which says nothing about the active one.
  const noteConnected = Effect.fnUntraced(function* (connector: ActiveConnector) {
    if ((yield* Ref.get(activeRef)) !== connector) return;
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.update(connectedOrConfiguredAtRef, (at) => Math.max(at, now));
  });

  const observeConnectorOutput = (connector: CloudflaredConnector) => {
    let rejectedRegistrations = 0;
    let quicOutages: ReadonlyArray<{
      readonly start: number;
      readonly indexes: ReadonlySet<string>;
    }> = [];
    // A timeout came after the last registration, so later timeouts continue that outage.
    let quicOutageOpen = false;

    const noteQuicStall = Effect.fnUntraced(function* (line: string) {
      if (transportChosenByUser || (yield* Ref.get(http2Ref))) return;
      const now = yield* Clock.currentTimeMillis;
      if ((yield* Ref.get(activeRef)) !== connector) return;
      const registered = yield* Deferred.isDone(connector.registered);
      const stalls = yield* Ref.updateAndGet(quicStallsRef, (previous) => [
        ...previous.filter((at) => now - at < QUIC_STALL_WINDOW_MS),
        now,
      ]);
      const index = RELAY_CLIENT_CONN_INDEX.exec(line)?.[1];
      const added = index === undefined ? [] : [index];
      const recent = quicOutages.filter((outage) => now - outage.start < QUIC_STALL_WINDOW_MS);
      const newest = recent.at(-1);
      const joinsNewest =
        newest !== undefined &&
        (now - newest.start < QUIC_OUTAGE_SPAN_MS || (registered && quicOutageOpen));
      quicOutages = joinsNewest
        ? [...recent.slice(0, -1), { ...newest, indexes: new Set([...newest.indexes, ...added]) }]
        : [...recent, { start: now, indexes: new Set(added) }];
      quicOutageOpen = true;
      // Before registration only connIndex=0 dials, so each startup outage counts.
      const outages = quicOutages.filter((outage) => !registered || outage.indexes.size >= 2);
      const repeated = outages.length >= QUIC_OUTAGES_BEFORE_HTTP2;
      if (!repeated && stalls.length < QUIC_STALLS_BEFORE_HTTP2) return;
      quicOutages = [];
      yield* Ref.set(quicStallsRef, []);
      yield* Effect.logWarning("Relay client QUIC connections keep timing out; requesting HTTP/2", {
        reason: repeated ? "repeated-outages" : "sustained-stall",
        outages: outages.length,
        stalls: stalls.length,
        windowMs: QUIC_STALL_WINDOW_MS,
        pid: Number(connector.child.pid),
        tunnelId: connector.config.tunnelId,
        tunnelName: connector.config.tunnelName,
      });
      // Stopping the connector interrupts the output observer that called this.
      yield* Effect.forkIn(switchToHttp2(connector, !registered), runtimeScope);
    });

    return connector.child.all.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.map((line) => line.trim()),
      Stream.filter((line) => line.length > 0),
      Stream.runForEach((line) => {
        const output = line.replaceAll(connector.config.connectorToken, "<redacted>");
        const attributes = {
          pid: Number(connector.child.pid),
          tunnelId: connector.config.tunnelId,
          tunnelName: connector.config.tunnelName,
          output,
        };
        switch (classifyRelayClientOutput(line)) {
          case "connected": {
            rejectedRegistrations = 0;
            const protocol = RELAY_CLIENT_PROTOCOL.exec(line)?.[1] ?? null;
            return Deferred.succeed(connector.registered, undefined).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  quicOutageOpen = false;
                }),
              ),
              Effect.andThen(Ref.set(quicStartupFailuresRef, 0)),
              Effect.andThen(Ref.set(connector.protocol, protocol)),
              Effect.andThen(noteConnected(connector)),
              // Covers our forced HTTP/2 and cloudflared's own fallback under `auto`. A connector
              // detached during an upgrade still reports output but must not change the fallback.
              Effect.andThen(
                Ref.get(activeRef).pipe(
                  Effect.flatMap((active) =>
                    transportChosenByUser || active !== connector
                      ? Effect.void
                      : protocol === "http2"
                        ? rememberHttp2Fallback()
                        : protocol === "quic"
                          ? forgetStaleHttp2Fallback()
                          : Effect.void,
                  ),
                ),
              ),
              Effect.andThen(
                Effect.logInfo("Relay client tunnel connection registered", attributes),
              ),
              Effect.andThen(Queue.offer(tunnelConnections, undefined)),
              Effect.andThen(Queue.offer(readinessChanges, undefined)),
              Effect.andThen(
                RelayClient.isPinnedManagedRelayClient(connector.executable)
                  ? Ref.getAndSet(prunedRef, true).pipe(
                      Effect.flatMap((pruned) =>
                        pruned ? Effect.void : relayClient.pruneManagedVersions,
                      ),
                    )
                  : Effect.void,
              ),
              Effect.asVoid,
            );
          }
          case "unregistered":
            return Effect.logInfo("Relay client tunnel connection unregistered", attributes);
          case "warning":
            if (isQuicTimeoutOutput(line)) {
              return noteQuicStall(line).pipe(
                Effect.andThen(
                  Effect.logWarning("Relay client reported a transport warning", attributes),
                ),
              );
            }
            if (isQuicRegistrationTimeoutOutput(line)) {
              return noteQuicStartupFailure(connector).pipe(
                Effect.andThen(
                  Effect.logWarning("Relay client reported a transport warning", attributes),
                ),
              );
            }
            if (isRejectedRelayClientTunnelOutput(line)) {
              return Effect.gen(function* () {
                // The previous connector can still emit lines during a binary upgrade.
                if ((yield* Ref.get(activeRef)) === connector) rejectedRegistrations += 1;
                if (rejectedRegistrations < TUNNEL_AUTHORIZATION_FAILURES_BEFORE_RECOVERY) {
                  yield* Effect.logWarning("Relay client reported a transport warning", attributes);
                  return;
                }
                rejectedRegistrations = 0;
                yield* offerRecovery(connector.config, { rejected: true });
                yield* Effect.logWarning(
                  "Relay client tunnel was rejected; requesting recovery",
                  attributes,
                );
              });
            }
            return Effect.logWarning("Relay client reported a transport warning", attributes);
          case "debug": {
            const metricsAddress = RELAY_CLIENT_METRICS_LINE.exec(line)?.[1];
            return metricsAddress
              ? Deferred.succeed(connector.metricsAddress, metricsAddress).pipe(
                  Effect.andThen(Effect.logDebug("Relay client output", attributes)),
                )
              : Effect.logDebug("Relay client output", attributes);
          }
        }
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("Relay client output observer failed", {
          cause,
          pid: Number(connector.child.pid),
          tunnelId: connector.config.tunnelId,
          tunnelName: connector.config.tunnelName,
        }),
      ),
    );
  };

  const launchCloudflared = Effect.fnUntraced(function* (
    config: RelayManagedEndpointRuntimeConfig,
    superseded: CloudflaredConnector | null,
  ): Effect.fn.Return<ConnectorLaunch | ConnectorLaunchFailure> {
    const executable = yield* relayClient.resolve;
    if (needsPinnedRelayClient(executable)) {
      yield* ensurePinnedRelayClient;
      yield* startPinnedRelayClientRetries;
    }
    if (executable.status !== "available") {
      return {
        failure: executable.status === "unsupported" ? "unsupported-platform" : "not-installed",
        reason:
          executable.status === "unsupported"
            ? `Relay client is unsupported on ${executable.platform}-${executable.arch}.`
            : "The relay client is not installed.",
      };
    }

    const http2 = yield* Ref.get(http2Ref);
    return {
      command: ChildProcess.make(
        executable.executablePath,
        [
          "tunnel",
          "--no-autoupdate",
          "--loglevel",
          "info",
          "--output",
          "default",
          "--metrics",
          "127.0.0.1:0",
          ...(http2 ? ["--protocol", "http2"] : []),
          "run",
        ],
        {
          detached: false,
          forceKillAfter: RELAY_CLIENT_FORCE_KILL_AFTER,
          env: {
            ...env,
            // cloudflared otherwise still offers the edge classical P-256 key agreement. The
            // user's own value wins; reading it finds any spelling on Windows, where a second
            // spelling of the name would lose to this one.
            ...(env.TUNNEL_POST_QUANTUM?.trim() ? {} : { TUNNEL_POST_QUANTUM: "true" }),
            // cloudflared exits at startup when GODEBUG names a setting its Go version removed.
            // Empty rather than absent: on Windows it also replaces any other spelling.
            GODEBUG: "",
            TUNNEL_TOKEN: config.connectorToken,
          },
          shell: false,
          stderr: "pipe",
          stdout: "pipe",
        },
      ),
      logAttributes: {
        source: executable.source,
        version: executable.version,
        protocol: http2 ? "http2" : "auto",
      },
      onStartFailure: http2 ? rollBackHttp2("failed to start") : Effect.void,
      attach: Effect.fnUntraced(function* (process: ConnectorProcess) {
        const connector: CloudflaredConnector = {
          ...process,
          providerKind: "cloudflare_tunnel",
          executable,
          metricsAddress: yield* Deferred.make<string>(),
          protocol: yield* Ref.make<string | null>(null),
          automaticHttp2: http2,
          superseded: yield* Ref.make<CloudflaredConnector | null>(superseded),
        };
        const stopPrevious = stopSuperseded(connector);
        if (superseded) yield* Scope.addFinalizer(connector.scope, stopPrevious);
        return {
          connector,
          watchers: [
            ...(superseded
              ? [Deferred.await(connector.registered).pipe(Effect.andThen(stopPrevious))]
              : []),
            observeConnectorOutput(connector),
            watchConnectorRegistration(connector),
            watchConnectorReadiness(connector),
          ],
        };
      }),
    };
  });

  const launchRelayConnector = Effect.fnUntraced(function* (
    config: RelayManagedEndpointRuntimeConfig,
    sealed: RelayConnector.SealedChoice,
  ): Effect.fn.Return<ConnectorLaunch | ConnectorLaunchFailure> {
    const executablePath = yield* RelayConnector.resolveExecutable(env);
    if (executablePath === null) {
      return { failure: "not-installed", reason: RelayConnector.NOT_INSTALLED_REASON };
    }
    const connectorStateDir = path.join(stateDir, RelayConnector.STATE_DIRECTORY);
    const prepared = yield* fileSystem
      .makeDirectory(connectorStateDir, { recursive: true, mode: 0o700 })
      .pipe(
        // The mode above does not apply to a directory that already exists.
        Effect.andThen(fileSystem.chmod(connectorStateDir, 0o700)),
        Effect.result,
      );
    if (Result.isFailure(prepared)) {
      return { failure: "spawn-failed", reason: String(prepared.failure) };
    }
    return {
      command: RelayConnector.command({
        sealed: { ...sealed, port },
        executablePath,
        token: config.connectorToken,
        stateDir: connectorStateDir,
        env,
        forceKillAfter: RELAY_CLIENT_FORCE_KILL_AFTER,
      }),
      logAttributes: { executablePath },
      onStartFailure: Effect.void,
      attach: Effect.fnUntraced(function* (process: ConnectorProcess) {
        const connector: StructuredConnector = {
          ...process,
          providerKind: "t3_relay",
          sealed,
          report: yield* Ref.make(RelayConnector.emptyReport),
        };
        const heartbeats = yield* Queue.sliding<void>(1);
        const onReadinessChanged = Queue.offer(readinessChanges, undefined).pipe(Effect.asVoid);
        return {
          connector,
          watchers: [
            RelayConnector.observe({
              child: connector.child,
              config,
              report: connector.report,
              onConnected: Effect.gen(function* () {
                yield* Deferred.succeed(connector.registered, undefined);
                yield* noteConnected(connector);
                yield* Queue.offer(tunnelConnections, undefined);
                yield* onReadinessChanged;
              }),
              onReadinessChanged,
              onRejected: offerRecovery(config, { rejected: true }),
              onHeartbeat: Queue.offer(heartbeats, undefined).pipe(Effect.asVoid),
              sealed: sealed.mode,
              onUnsealed: Effect.logError(
                "The relay connector does not take sealed connections as set; update it",
                { path: executablePath, setting: sealed.mode },
              ).pipe(
                Effect.andThen(
                  sealed.mode === "only"
                    ? connector.child
                        .kill({ forceKillAfter: RELAY_CLIENT_FORCE_KILL_AFTER })
                        .pipe(Effect.ignore)
                    : Effect.void,
                ),
              ),
            }),
            RelayConnector.awaitHang(heartbeats).pipe(
              Effect.andThen(
                Effect.logWarning("Relay connector stopped reporting; restarting it", {
                  pid: Number(connector.child.pid),
                  tunnelId: config.tunnelId,
                  tunnelName: config.tunnelName,
                }),
              ),
              Effect.andThen(
                connector.child.kill({ forceKillAfter: RELAY_CLIENT_FORCE_KILL_AFTER }),
              ),
              Effect.ignore,
            ),
          ],
        };
      }),
    };
  });

  reconcileConfig = Effect.fn("CloudManagedEndpointRuntime.reconcileConfig")(function* (
    config,
    superseded = null,
    settingsChange,
  ) {
    if (!config || !isManagedTunnelProvider(config.providerKind)) {
      yield* stopActive;
      return config
        ? { status: "unsupported", providerKind: config.providerKind }
        : { status: "disabled" };
    }
    const { providerKind } = config;

    const nextConfigKey = runtimeConfigKey(config);
    const active = yield* Ref.get(activeRef);
    const choice =
      providerKind === "t3_relay"
        ? (settingsChange?.choice ?? (yield* readSealedChoice))
        : Result.succeed(RelayConnector.UNSEALED);
    if (active?.configKey === nextConfigKey) {
      const isRunning =
        settingsChange?.running === active ||
        (yield* active.child.isRunning.pipe(Effect.orElseSucceed(() => false)));
      const restored =
        !isRunning && active.providerKind === "cloudflare_tunnel"
          ? yield* restoreSupersededConnector(active)
          : null;
      const kept = isRunning ? active : restored;
      // Until the supervisor clears the exited child it owns the restart and its delay.
      if (!kept) {
        return {
          status: "failed",
          providerKind,
          failure: "spawn-failed",
          reason: "Relay client exited. Waiting for its scheduled restart.",
          ...tunnelIdentity(config),
        } satisfies CloudManagedEndpointRuntimeStatus;
      }
      if (
        kept.providerKind !== "t3_relay" ||
        (Result.isSuccess(choice) &&
          kept.sealed.mode === choice.success.mode &&
          kept.sealed.listen === choice.success.listen)
      ) {
        return {
          status: "running",
          providerKind,
          pid: Number(kept.child.pid),
          ...tunnelIdentity(kept.config),
        } satisfies CloudManagedEndpointRuntimeStatus;
      }
    }
    if (Result.isFailure(choice)) {
      // Keep a running sealed-only connector for this tunnel, but don't certify a new start.
      if (
        active?.configKey !== nextConfigKey ||
        active.providerKind !== "t3_relay" ||
        active.sealed.mode !== "only"
      ) {
        yield* stopActive;
      }
      return {
        status: "failed",
        providerKind,
        failure: "spawn-failed",
        reason: "Could not read encrypted connection settings.",
        ...tunnelIdentity(config),
      } satisfies CloudManagedEndpointRuntimeStatus;
    }
    const sealed = choice.success;

    yield* stopActive;

    const launch = yield* providerKind === "t3_relay"
      ? launchRelayConnector(config, sealed)
      : launchCloudflared(config, superseded);
    if ("failure" in launch) {
      return {
        status: "failed",
        providerKind,
        ...launch,
        ...tunnelIdentity(config),
      } satisfies CloudManagedEndpointRuntimeStatus;
    }

    const connectorScope = yield* Scope.make("sequential");
    // Added before the spawn so it runs after the spawner's finalizer has stopped the client.
    let forgetRelayClient: Effect.Effect<void> = Effect.void;
    yield* Scope.addFinalizer(
      connectorScope,
      Effect.suspend(() => forgetRelayClient),
    );
    return yield* Effect.uninterruptibleMask((restore) =>
      restore(
        spawner.spawn(launch.command).pipe(
          Effect.provideService(Scope.Scope, connectorScope),
          Effect.tap((child) =>
            Effect.logInfo("Relay client process started; waiting for tunnel connection", {
              pid: Number(child.pid),
              ...launch.logAttributes,
              tunnelId: config.tunnelId,
              tunnelName: config.tunnelName,
            }),
          ),
        ),
      ).pipe(
        Effect.onInterrupt(() => Scope.close(connectorScope, Exit.void).pipe(Effect.ignore)),
        // Same region as the spawn: an interrupt before activeRef owns the connector would
        // leave its client open or unwatched.
        Effect.matchEffect({
          onFailure: Effect.fnUntraced(function* (cause) {
            yield* Effect.logWarning("Failed to start relay client", {
              cause,
              tunnelId: config.tunnelId,
              tunnelName: config.tunnelName,
            });
            yield* Scope.close(connectorScope, Exit.void).pipe(Effect.ignore);
            yield* launch.onStartFailure;
            return {
              status: "failed",
              providerKind,
              failure: "spawn-failed",
              reason: String(cause),
              ...tunnelIdentity(config),
            } satisfies CloudManagedEndpointRuntimeStatus;
          }),
          onSuccess: Effect.fnUntraced(function* (child) {
            forgetRelayClient = yield* relayClientLedger.track(Number(child.pid));
            const { connector, watchers } = yield* launch.attach({
              child,
              scope: connectorScope,
              configKey: nextConfigKey,
              config,
              startedAtMillis: yield* Clock.currentTimeMillis,
              registered: yield* Deferred.make<void>(),
            });
            yield* Ref.set(activeRef, connector);
            yield* Effect.forEach(
              [...watchers, superviseConnector(connector)],
              (watcher) => Effect.forkIn(restore(watcher), connectorScope),
              { discard: true },
            );
            return {
              status: "running",
              providerKind,
              pid: Number(child.pid),
              ...tunnelIdentity(config),
            } satisfies CloudManagedEndpointRuntimeStatus;
          }),
        }),
      ),
    );
  });

  const applyConfig = Effect.fn("CloudManagedEndpointRuntime.applyConfig")(
    (requested: RelayManagedEndpointRuntimeConfig | null) =>
      reconcileSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const config = connectAllowed ? requested : null;
          // Keep backoff when recovery returns the same tunnel/token, or every recovery respawns a crash loop.
          const desired = yield* Ref.get(desiredConfigRef);
          const unchanged =
            desired !== null &&
            config !== null &&
            runtimeConfigKey(desired) === runtimeConfigKey(config);
          if (!unchanged) {
            yield* Ref.set(restartDelayRef, 0);
            yield* Ref.set(connectedOrConfiguredAtRef, yield* Clock.currentTimeMillis);
          }
          yield* Ref.set(desiredConfigRef, config);
          yield* SubscriptionRef.set(tunnelWanted, config !== null);
          return yield* reconcileConfig(config);
        }),
      ),
    withRelayClientLog,
  );

  const restartConnector = Effect.fn("CloudManagedEndpointRuntime.restartConnector")(function* (
    pid: number,
    stillDead: Effect.Effect<boolean>,
  ) {
    const active = yield* Ref.get(activeRef);
    if (!active || Number(active.child.pid) !== pid || !(yield* stillDead)) return false;
    yield* Effect.logWarning(
      "The tunnel's edge has no live connection from the relay client; restarting it",
      { pid, tunnelId: active.config.tunnelId, tunnelName: active.config.tunnelName },
    );
    // The supervisor starts the replacement with its usual crash-loop backoff.
    return yield* active.child.kill({ forceKillAfter: RELAY_CLIENT_FORCE_KILL_AFTER }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  }, reconcileSemaphore.withPermits(1));

  // A repaired file can unblock a start even when there is no running connector to restart.
  yield* sealedConnections.changes.pipe(
    Stream.runForEach(() =>
      Effect.gen(function* () {
        const config = yield* Ref.get(desiredConfigRef);
        if (shutdownSignalReceived || config?.providerKind !== "t3_relay") return;
        // Check liveness after the read. A child that exited meanwhile belongs to its supervisor.
        const choice = yield* readSealedChoice;
        const active = yield* Ref.get(activeRef);
        if (active && !(yield* active.child.isRunning.pipe(Effect.orElseSucceed(() => false))))
          return;
        const status = yield* reconcileConfig(config, null, { choice, running: active });
        if (status.status === "failed") {
          if (!(yield* Ref.get(activeRef))) {
            yield* Queue.offer(readinessChanges, undefined);
            yield* offerRecovery(config);
          }
          yield* Effect.logWarning("Failed to apply relay connector settings", {
            failure: status.failure,
          });
        }
      }).pipe(reconcileSemaphore.withPermits(1)),
    ),
    Effect.forkIn(runtimeScope),
  );

  const readMetrics = <S extends Schema.Decoder<unknown>>(url: string, schema: S) =>
    httpClient.get(url).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      Effect.scoped,
      Effect.withTracerEnabled(false),
      Effect.timeoutOption(CONNECTOR_READINESS_REQUEST_TIMEOUT),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );

  const inspectCloudflared = Effect.fnUntraced(function* (connector: CloudflaredConnector) {
    const protocol = yield* Ref.get(connector.protocol);
    if (!(yield* Deferred.isDone(connector.metricsAddress))) {
      return { readyConnections: null, hostname: null, origin: null, protocol };
    }
    const metricsUrl = `http://${yield* Deferred.await(connector.metricsAddress)}`;
    const [ready, config] = yield* Effect.all(
      [
        readMetrics(`${metricsUrl}/ready`, ConnectorReadyBody),
        readMetrics(`${metricsUrl}/config`, ConnectorConfigBody),
      ],
      { concurrency: 2 },
    );
    const hostnameRule = config?.config.ingress?.find((rule) => rule.hostname);
    return {
      readyConnections: ready?.readyConnections ?? null,
      hostname: hostnameRule?.hostname ?? null,
      origin: hostnameRule?.service ?? null,
      protocol,
    };
  });

  const inspectRelayConnector = (connector: StructuredConnector) =>
    Ref.get(connector.report).pipe(
      Effect.map(({ connected, hostname, origin }) => ({
        readyConnections: connected === null ? null : Number(connected),
        hostname,
        origin,
        protocol: null,
      })),
    );

  const inspectConnector = Effect.gen(function* () {
    const active = yield* Ref.get(activeRef);
    if (!active || !(yield* active.child.isRunning.pipe(Effect.orElseSucceed(() => false)))) {
      return null;
    }
    const report = yield* active.providerKind === "t3_relay"
      ? inspectRelayConnector(active)
      : inspectCloudflared(active);
    return {
      providerKind: active.providerKind,
      pid: Number(active.child.pid),
      ...report,
      connectedOrConfiguredAt: Ref.get(connectedOrConfiguredAtRef),
    } satisfies ConnectorFacts;
  });

  const runtime = CloudManagedEndpointRuntime.of({
    applyConfig,
    inspectConnector,
    readinessChanged: Stream.fromQueue(readinessChanges),
    recoveryRequests: Stream.fromQueue(recoveryRequests).pipe(
      Stream.tap((request) =>
        Effect.sync(() => {
          if (pending === request) pending = undefined;
        }),
      ),
    ),
    requestRecovery: Effect.fn("CloudManagedEndpointRuntime.requestRecovery")(
      function (config, reason) {
        return offerRecovery(config, reason);
      },
    ),
    restartConnector,
    tunnelConnected: Stream.fromQueue(tunnelConnections),
    tunnelWanted: SubscriptionRef.changes(tunnelWanted),
    withLinkStateLock: linkStateSemaphore.withPermits(1),
  });

  yield* Effect.addFinalizer(() => runtime.applyConfig(null));
  return runtime;
});

export const layer = Layer.effect(CloudManagedEndpointRuntime, make);
