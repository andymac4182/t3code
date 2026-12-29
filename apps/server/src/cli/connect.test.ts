// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises Node HTTP and Windows directory junctions.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ServerSettings, ServerSettingsError } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestConsole from "effect/testing/TestConsole";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { runCliWith } from "../binCli.ts";
import { CLOUD_CLI_DESIRED_LINK_SECRET } from "../cloud/CliState.ts";
import { CLOUD_ENDPOINT_RUNTIME_CONFIG } from "../cloud/config.ts";
import * as SealedConnections from "../cloud/SealedConnections.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { tryLockSettingsTarget } from "../settingsFileLock.ts";
import { DirectoryWatchBackend } from "../watchDirectoryReplacements.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { acquireRelayClientForLink } from "./connect.ts";
import { resolveHostCliCommand } from "./invocation.ts";

const decodeSettings = Schema.decodeEffect(Schema.fromJsonString(ServerSettings));
const isSettingsError = Schema.is(ServerSettingsError);

const managedExecutable = {
  status: "available",
  executablePath: "/tmp/cloudflared",
  source: "managed",
  version: RelayClient.CLOUDFLARED_VERSION,
} as const;

it.effect("does not install the relay client when the user declines the managed download", () =>
  Effect.gen(function* () {
    let installCalls = 0;
    const result = yield* acquireRelayClientForLink(
      {
        resolve: Effect.succeed({
          status: "missing",
          version: RelayClient.CLOUDFLARED_VERSION,
        }),
        install: Effect.sync(() => {
          installCalls += 1;
          return managedExecutable;
        }),
        installWithProgress: () =>
          Effect.sync(() => {
            installCalls += 1;
            return managedExecutable;
          }),
        pruneManagedVersions: Effect.void,
      },
      () => Effect.succeed(false),
      () => Effect.void,
    );

    assert.isTrue(Option.isNone(result));
    assert.equal(installCalls, 0);
  }),
);

it.effect("asks for no cloudflared download when a relay connector is configured", () =>
  Effect.gen(function* () {
    const prompts: Array<string> = [];
    const result = yield* acquireRelayClientForLink(
      {
        resolve: Effect.succeed({ status: "missing", version: RelayClient.CLOUDFLARED_VERSION }),
        install: Effect.succeed(managedExecutable),
        installWithProgress: () => Effect.succeed(managedExecutable),
        pruneManagedVersions: Effect.void,
      },
      (version) => Effect.sync(() => prompts.push(version)).pipe(Effect.as(true)),
      () => Effect.void,
    ).pipe(
      Effect.provideService(HostProcess.Environment, {
        T3CODE_RELAY_CONNECTOR_PATH: "/opt/t3-relay-connector",
      }),
    );

    assert.equal(Option.getOrThrow(result).executablePath, "/opt/t3-relay-connector");
    assert.deepEqual(prompts, []);
  }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer))(
  "t3 connect encryption",
  (it) => {
    const settingsDependencies = Layer.mergeAll(
      ServerSecretStore.layer,
      ManagedPolicy.layerTest(),
      Layer.fresh(SqlitePersistence.layerMemory),
    );
    const settingsLayer = ServerSettingsModule.layer.pipe(Layer.provide(settingsDependencies));
    const invitation = (beforeReply: Effect.Effect<void>) =>
      Layer.mergeAll(
        Layer.succeed(SpawnExecutableResolution, () => "test-connector"),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("pipeline");
              assert.deepEqual(command.args.slice(0, 2), ["apps", "invite"]);
              yield* beforeReply;
              const code = ChildProcessSpawner.ExitCode(0);
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(code),
                exitStatus: Effect.succeed({ _tag: "Exited", code }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.make(new TextEncoder().encode("test-invitation")),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            }),
          ),
        ),
      );
    const setup = Effect.fnUntraced(function* (
      location: "canonical" | "linked" | "default" = "default",
    ) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-settings-" });
      const baseDir = location === "canonical" ? yield* fs.realPath(root) : root;
      const directory = path.join(baseDir, "userdata");
      const settingsPath = path.join(directory, "settings.json");
      const policyPath = path.join(baseDir, "policy.json");
      if (location === "linked") {
        const storage = path.join(root, "storage");
        yield* fs.makeDirectory(storage);
        NodeFS.symlinkSync(
          storage,
          directory,
          (yield* HostProcess.Platform) === "win32" ? "junction" : "dir",
        );
      } else {
        yield* fs.makeDirectory(directory);
      }
      const run = (...args: ReadonlyArray<string>) =>
        runCliWith(["connect", "encryption", ...args, "--base-dir", baseDir], {
          version: "0.0.0",
          cloudEnabled: true,
        }).pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unexpected network request")),
          ),
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: { T3CODE_DEV_MANAGED_POLICY_PATH: policyPath },
              }),
            ),
          ),
        );
      return { fs, baseDir, directory, settingsPath, policyPath, run };
    });

    it.effect("opts into listen ask only with encryption enabled and can turn it off", () =>
      Effect.gen(function* () {
        const { fs, settingsPath, run } = yield* setup();
        const saved = fs.readFileString(settingsPath).pipe(Effect.flatMap(decodeSettings));
        assert.isTrue(yield* Effect.isFailure(run("listen", "ask")));
        assert.isFalse(yield* fs.exists(settingsPath));
        yield* run("set", "only");
        assert.equal((yield* saved).sealedConnectionsListen, "");
        yield* run("listen", "ask");
        assert.equal((yield* saved).sealedConnectionsListen, "ask");
        assert.isTrue(yield* Effect.isFailure(run("listen", "ask:7443")));
        assert.equal((yield* saved).sealedConnectionsListen, "ask");
        yield* run("listen", "off");
        assert.equal((yield* saved).sealedConnectionsListen, "off");
        assert.equal((yield* saved).sealedConnections, "only");
        yield* run("set", "on");
        yield* run("listen", "127.0.0.1:7443");
        assert.equal((yield* saved).sealedConnectionsListen, "127.0.0.1:7443");
        yield* run("set", "off");
        assert.equal((yield* saved).sealedConnections, "off");
      }),
    );

    it.effect.each(["off", "deleted"] as const)(
      "withholds a pending invitation after a settings change (%s)",
      (state) =>
        Effect.gen(function* () {
          const { fs, baseDir, settingsPath, run } = yield* setup();
          yield* fs.writeFileString(settingsPath, '{"sealedConnections":"only"}');
          yield* ServerSecretStore.ServerSecretStore.pipe(
            Effect.flatMap((secrets) =>
              secrets.set(
                CLOUD_ENDPOINT_RUNTIME_CONFIG,
                new TextEncoder().encode(
                  JSON.stringify({ providerKind: "t3_relay", connectorToken: "test-connector" }),
                ),
              ),
            ),
            Effect.provide(
              ServerSecretStore.layer.pipe(
                Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
              ),
            ),
          );
          const started = yield* Deferred.make<boolean>();
          const resume = yield* Deferred.make<void>();
          const pending = yield* run("link").pipe(
            Effect.provide(
              invitation(
                Deferred.succeed(started, true).pipe(Effect.andThen(Deferred.await(resume))),
              ),
            ),
            Effect.ensuring(Deferred.succeed(started, false)),
            Effect.forkChild,
          );
          assert.isTrue(yield* Deferred.await(started));
          const change = state === "off" ? run("set", "off") : fs.remove(settingsPath);
          yield* change.pipe(Effect.ensuring(Deferred.succeed(resume, undefined)));
          const error = yield* Effect.flip(Fiber.join(pending));
          if (state === "off") assert.include(String(error), "Encrypted connections are off");
          else assert.isTrue(isSettingsError(error));
          assert.notInclude((yield* TestConsole.logLines).join("\n"), "test-invitation");
        }),
    );

    it.effect.each(["off", "unreadable", "enabled"] as const)(
      "rechecks pending pairing before publication (%s)",
      (state) =>
        Effect.gen(function* () {
          const { fs, baseDir, settingsPath, run } = yield* setup();
          yield* fs.writeFileString(settingsPath, '{"sealedConnections":"only"}');
          const issued = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          const server = Layer.mergeAll(
            settingsLayer,
            EnvironmentAuth.layer.pipe(
              Layer.provide(settingsDependencies),
              Layer.provide(ServerEnvironment.layerIdentity),
            ),
            ProcessRunner.layer,
          ).pipe(
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
            Layer.provideMerge(invitation(Effect.void)),
          );
          yield* Effect.gen(function* () {
            const settings = yield* ServerSettingsModule.ServerSettingsService;
            const auth = yield* EnvironmentAuth.EnvironmentAuth;
            const pending = yield* SealedConnections.createLink({
              readMode: SealedConnections.chosenMode(settings),
            }).pipe(
              Effect.provideService(EnvironmentAuth.EnvironmentAuth, {
                ...auth,
                createPairingLink: (input) =>
                  auth.createPairingLink(input).pipe(
                    Effect.tap(() => Deferred.succeed(issued, undefined)),
                    Effect.tap(() => Deferred.await(resume)),
                  ),
              }),
              Effect.ensuring(Deferred.succeed(issued, undefined)),
              Effect.forkChild,
            );
            yield* Deferred.await(issued);
            yield* Effect.gen(function* () {
              assert.lengthOf(yield* auth.listPairingLinks(), 1);
              if (state === "off") yield* run("set", "off");
              if (state === "unreadable") yield* fs.writeFileString(settingsPath, "{");
            }).pipe(Effect.ensuring(Deferred.succeed(resume, undefined)));
            if (state === "unreadable") {
              assert.equal((yield* Effect.flip(Fiber.join(pending)))._tag, "ServerSettingsError");
            } else {
              const result = yield* Fiber.join(pending);
              if (state === "off") assert.deepEqual(result, { type: "unavailable", reason: "off" });
              else assert.equal(result.type, "link");
            }
            assert.lengthOf(yield* auth.listPairingLinks(), state === "enabled" ? 1 : 0);
          }).pipe(Effect.provide(server));
        }),
    );

    it.effect.each(["canonical", "linked"] as const)(
      "rechecks the file under the lock and after concurrent changes (%s)",
      (location) =>
        Effect.gen(function* () {
          const { fs, directory, settingsPath, run } = yield* setup(location);
          const canonicalDirectory = yield* fs.realPath(directory);
          for (const [replacement, listener] of [
            ["", "127.0.0.1:7443"],
            ['{"sealedConnections":"only","usageHistoryRetentionDays":0}', "127.0.0.1:7443"],
            ['{"sealedConnections":"off"}', "ask"],
          ] as const) {
            yield* fs.writeFileString(settingsPath, '{"sealedConnections":"only"}');
            let changed = false;
            const replace = Effect.suspend(() => {
              if (changed) return Effect.void;
              changed = true;
              return fs.writeFileString(settingsPath, replacement);
            });
            const racingFs = FileSystem.FileSystem.of({
              ...fs,
              realPath: (path) =>
                fs
                  .realPath(path)
                  .pipe(
                    Effect.tap((resolved) =>
                      resolved === canonicalDirectory && replacement === "" ? replace : Effect.void,
                    ),
                  ),
              makeTempDirectory: (options) =>
                fs
                  .makeTempDirectory(options)
                  .pipe(
                    Effect.tap(() =>
                      options?.directory === canonicalDirectory && replacement !== ""
                        ? replace
                        : Effect.void,
                    ),
                  ),
            });
            const failed = yield* run("listen", listener).pipe(
              Effect.provideService(FileSystem.FileSystem, racingFs),
              Effect.isFailure,
            );
            assert.isTrue(changed);
            assert.isTrue(failed);
            assert.equal(yield* fs.readFileString(settingsPath), replacement);
          }
        }),
    );

    const links = ["userdata", "target ancestor"] as const;
    it.effect.each(links)("follows a repointed %s link and a later listen off edit", (kind) =>
      Effect.gen(function* () {
        const fileLink = kind === "target ancestor";
        const { fs, baseDir, directory, settingsPath, run } = yield* setup(
          fileLink ? "default" : "linked",
        );
        const path = yield* Path.Path;
        const link = fileLink ? path.join(baseDir, "active") : directory;
        const first = path.join(baseDir, "storage");
        const second = path.join(baseDir, "second");
        const config = (root: string) => (fileLink ? path.join(root, "config") : root);
        const linkType = (yield* HostProcess.Platform) === "win32" ? "junction" : "dir";
        if (fileLink) {
          yield* fs.makeDirectory(config(first), { recursive: true });
          NodeFS.symlinkSync(first, link, linkType);
          yield* fs.symlink(path.join(config(link), "settings.json"), settingsPath);
        }
        yield* fs.makeDirectory(path.join(config(second), "secrets"), { recursive: true });
        const original = '{"sealedConnections":"only","sealedConnectionsListen":"ask"}';
        yield* fs.writeFileString(settingsPath, original);
        yield* fs.writeFileString(
          path.join(config(second), "settings.json"),
          '{"sealedConnections":"only","sealedConnectionsListen":"127.0.0.1:7443"}',
        );
        const canonical = yield* fs.realPath(config(second));
        const watchingSecond = yield* Deferred.make<void>();
        const ready = yield* Deferred.make<void>();
        const edited = yield* Deferred.make<void>();
        const deliver = Effect.fnUntraced(function* (signal: Deferred.Deferred<void>) {
          yield* Deferred.succeed(signal, undefined).pipe(
            Effect.delay(1),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* TestClock.adjust(200);
        });
        const silentFs = FileSystem.FileSystem.of({
          ...fs,
          watch: (folder, options) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const current = yield* fs.realPath(folder);
                if (current === canonical) {
                  yield* Deferred.succeed(watchingSecond, undefined);
                  yield* Deferred.await(ready);
                }
                options?.onReady?.();
                if (current !== canonical) return Stream.never;
                return Stream.fromEffect(Deferred.await(edited)).pipe(
                  Stream.as({ _tag: "Update", path: "settings.json" } as const),
                  Stream.concat(Stream.never),
                );
              }),
            ),
        });
        const server = settingsLayer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
        );
        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          yield* service.start;
          const changes = yield* service.subscribeConnectionChanges;
          assert.equal((yield* service.getSettings).sealedConnectionsListen, "ask");
          NodeFS.unlinkSync(link);
          NodeFS.symlinkSync(second, link, linkType);
          yield* TestClock.adjust("1 second");
          yield* Deferred.await(watchingSecond);
          yield* deliver(ready);
          yield* Stream.runHead(changes);
          assert.equal((yield* service.getSettings).sealedConnectionsListen, "127.0.0.1:7443");

          yield* run("listen", "off");
          yield* deliver(edited);
          yield* Stream.runHead(changes);
          assert.equal((yield* service.getSettings).sealedConnectionsListen, "off");
          assert.equal((yield* service.getConnectionSettings).sealedConnections, "only");
          const saved = yield* decodeSettings(
            yield* fs.readFileString(path.join(canonical, "settings.json")),
          );
          assert.equal(saved.sealedConnectionsListen, "off");
          assert.equal(
            yield* fs.readFileString(path.join(config(first), "settings.json")),
            original,
          );
          if (fileLink) {
            assert.equal(
              yield* fs.readLink(settingsPath),
              path.join(config(link), "settings.json"),
            );
          }
        }).pipe(
          Effect.provide(server),
          Effect.provideService(FileSystem.FileSystem, silentFs),
          Effect.provideService(DirectoryWatchBackend, {
            ...DirectoryWatchBackend.defaultValue(),
            watch: () => ({ on: () => undefined, close: () => undefined }),
          }),
        );
      }),
    );

    it.effect.each([
      { first: "server", operation: "update" },
      { first: "CLI", operation: "update" },
      { first: "server", operation: "migration" },
      { first: "CLI", operation: "migration" },
      { first: "server", operation: "update with migration" },
      { first: "CLI", operation: "update with migration" },
    ] as const)(
      "preserves both edits through linked paths during a server $operation ($first first)",
      ({ first, operation }) =>
        Effect.gen(function* () {
          const linkFile =
            operation === "update with migration" && (yield* HostProcess.Platform) !== "win32";
          const { fs, baseDir, directory, settingsPath, run } = yield* setup(
            linkFile ? "canonical" : "linked",
          );
          const path = yield* Path.Path;
          const canonical = yield* fs.realPath(directory);
          const target = path.join(canonical, "settings.json");
          const serverPath = linkFile ? path.join(baseDir, "linked-settings.json") : target;
          const probe = Effect.scoped(tryLockSettingsTarget(target)).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.asVoid,
          );
          const config = yield* ServerConfig.ServerConfig.pipe(
            Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
          );
          yield* fs.writeFileString(
            target,
            operation === "update"
              ? '{"sealedConnections":"on"}'
              : '{"sealedConnections":"on","projectAutoPullOverrides":{"legacy":true}}',
          );
          if (linkFile) yield* fs.symlink(target, serverPath);
          const paused = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          const competing = yield* Deferred.make<boolean>();
          const racingFs = FileSystem.FileSystem.of({
            ...fs,
            rename: (from, to) =>
              Effect.gen(function* () {
                if (to === target && (yield* Deferred.succeed(paused, undefined))) {
                  yield* Deferred.await(resume);
                }
                yield* fs.rename(from, to);
              }),
            realPath: (file) =>
              fs.realPath(file).pipe(
                Effect.tap((resolved) =>
                  Effect.gen(function* () {
                    if (
                      resolved === canonical &&
                      (yield* Deferred.isDone(paused)) &&
                      !(yield* Deferred.isDone(competing))
                    ) {
                      const result = yield* Effect.result(probe);
                      yield* Deferred.succeed(
                        competing,
                        result._tag === "Failure" && result.failure.reason === "busy",
                      );
                    }
                  }),
                ),
              ),
          });
          const server = settingsLayer.pipe(
            Layer.provide(ServerConfig.layer({ ...config, settingsPath: serverPath })),
          );
          yield* Effect.gen(function* () {
            const settings = yield* ServerSettingsModule.ServerSettingsService;
            const write = Effect.fnUntraced(function* (writer: "server" | "CLI") {
              if (writer === "CLI") yield* run("set", "only");
              else if (operation === "migration") yield* settings.getSettings;
              else yield* settings.updateSettings({ defaultAutoPull: true });
            });
            const firstWrite = yield* Effect.forkChild(
              write(first).pipe(Effect.ensuring(Deferred.succeed(paused, undefined))),
            );
            yield* Deferred.await(paused);
            const secondWrite = yield* Effect.forkChild(
              write(first === "server" ? "CLI" : "server").pipe(
                Effect.ensuring(Deferred.succeed(competing, false)),
              ),
            );
            const held = yield* Deferred.await(competing);
            yield* Deferred.succeed(resume, undefined);
            yield* Fiber.join(firstWrite);
            yield* TestClock.adjust("1 second");
            yield* Fiber.join(secondWrite);
            const saved = yield* decodeSettings(yield* fs.readFileString(settingsPath));
            assert.equal(saved.sealedConnections, "only");
            if (operation !== "migration") assert.isTrue(saved.defaultAutoPull);
            if (operation !== "update") {
              assert.isTrue(saved.projectSettingsFolded);
              assert.isTrue(
                saved.projectSettingsOverrides[ProjectId.make("legacy")]?.defaultAutoPull,
              );
            }
            assert.isTrue(held);
            yield* probe;
            if (linkFile) assert.equal(yield* fs.readLink(serverPath), target);
          }).pipe(Effect.provide(server), Effect.provideService(FileSystem.FileSystem, racingFs));
        }),
    );

    it.effect("leaves the stored choice untouched for matching and conflicting locks", () =>
      Effect.gen(function* () {
        const { fs, settingsPath, policyPath, run } = yield* setup();
        const raw = '{ "sealedConnections": "on" }\n';
        yield* fs.writeFileString(settingsPath, raw);
        yield* fs.writeFileString(
          policyPath,
          JSON.stringify({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: { sealedConnections: { value: "only", locked: true } },
          }),
        );
        assert.isTrue(yield* Effect.isFailure(run("set", "off")));
        assert.equal(yield* fs.readFileString(settingsPath), raw);
        yield* run("set", "only");
        assert.equal(yield* fs.readFileString(settingsPath), raw);
      }),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect unlink and status",
  (it) => {
    const runConnect = (recordedPid: number, command: "unlink" | "status" = "unlink") =>
      Effect.gen(function* () {
        const requests: Array<string> = [];
        const warnings: Array<string> = [];
        const server = yield* Effect.acquireRelease(
          Effect.callback<NodeHttp.Server>((resume) => {
            const listening = NodeHttp.createServer((request, response) => {
              requests.push(`${request.method} ${request.url}`);
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify({ ok: true, endpointRuntimeStatus: null }));
            });
            listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
          }),
          (listening) => Effect.sync(() => listening.close()),
        );
        const address = server.address();
        if (address === null || typeof address === "string") {
          return yield* Effect.die(new Error("Expected a TCP address"));
        }

        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-unlink-test-" });
        const state = yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: address.port,
        });
        yield* persistServerRuntimeState({
          path: `${baseDir}/userdata/server-runtime.json`,
          state: { ...state, pid: recordedPid },
        });
        if (command === "status") {
          // Status asks the server for reachability only for a managed link.
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${CLOUD_CLI_DESIRED_LINK_SECRET}.bin`,
            "managed",
          );
        }

        yield* runCliWith(["connect", command, "--base-dir", baseDir], {
          version: "0.0.0",
          cloudEnabled: true,
        }).pipe(
          // TestConsole has no reader for Console.warn.
          Effect.updateService(Console.Console, (console) => ({
            ...console,
            warn: (...args: ReadonlyArray<unknown>) => {
              warnings.push(args.join(" "));
            },
          })),
        );

        return { baseDir, requests, warnings, printed: (yield* TestConsole.logLines).join("\n") };
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
            FetchHttpClient.layer,
          ),
        ),
      );

    // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
    const deadPid = 4_194_305;

    it.effect("does not send a token to whatever took over a dead server's port", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(deadPid);

        assert.deepEqual(requests, []);
      }),
    );

    it.effect("status does not send a token to whatever took over a dead server's port", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(deadPid, "status");

        assert.deepEqual(requests, []);
      }),
    );

    it.effect("status asks a running server to check reachability", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(process.pid, "status");

        assert.deepEqual(requests, ["POST /api/connect/reachability"]);
      }),
    );

    it.effect("asks a running server to stop its tunnel", () =>
      Effect.gen(function* () {
        const { baseDir, requests, printed, warnings } = yield* runConnect(process.pid);

        assert.deepEqual(requests, ["POST /api/connect/unlink"]);
        assert.include(printed, "T3 Connect is disabled locally.");
        assert.notInclude(warnings.join("\n"), "cloudflared process");
        const { command } = yield* resolveHostCliCommand("connect login", ["--base-dir", baseDir]);
        assert.include(warnings.join("\n"), command);
      }),
    );
  },
);
