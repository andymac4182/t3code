import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopConnectServerStore from "./DesktopConnectServerStore.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const RECORD = '{"server":{"url":"https://home.t3.example.test"},"account":null}';

const withStore = <A, E, R>(
  effect: Effect.Effect<A, E, R | DesktopConnectServerStore.DesktopConnectServerStore>,
  encryptionAvailable = true,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-connect-server-" });
    const layerEnvironment = DesktopEnvironment.layer({
      dirname: "/repo/apps/desktop/src",
      homeDirectory: baseDir,
      platform: "darwin",
      processArch: "arm64",
      appVersion: "1.2.3",
      appPath: "/repo",
      isPackaged: true,
      resourcesPath: "/missing/resources",
      runningUnderArm64Translation: false,
    }).pipe(Layer.provide(DesktopConfig.layerTest({ T3CODE_HOME: baseDir })));
    const layerSafeStorage = Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
      isEncryptionAvailable: Effect.succeed(encryptionAvailable),
      encryptString: (value) => Effect.succeed(Buffer.from(value).reverse()),
      decryptString: (value) => Effect.succeed(Buffer.from(value).reverse().toString()),
      selectedStorageBackend: Effect.succeedNone,
    } satisfies ElectronSafeStorage.ElectronSafeStorage["Service"]);
    return yield* effect.pipe(
      Effect.provide(
        DesktopConnectServerStore.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(layerEnvironment, layerSafeStorage)),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

describe("DesktopConnectServerStore", () => {
  it.effect("reads back an encrypted record, and nothing once it is removed", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* DesktopConnectServerStore.DesktopConnectServerStore;
        const fileSystem = yield* FileSystem.FileSystem;
        const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
        assert.deepStrictEqual(yield* store.get, Option.none());

        assert.isTrue(yield* store.set(RECORD));
        assert.deepStrictEqual(yield* store.get, Option.some(RECORD));
        for (const name of yield* fileSystem.readDirectory(stateDir)) {
          assert.notInclude(yield* fileSystem.readFileString(`${stateDir}/${name}`), "example");
        }

        assert.isTrue(yield* store.set(null));
        assert.deepStrictEqual(yield* store.get, Option.none());
      }),
    ),
  );

  it.effect("saves no token without secure storage", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* DesktopConnectServerStore.DesktopConnectServerStore;
        assert.isFalse(yield* store.set(RECORD));
        assert.deepStrictEqual(yield* store.get, Option.none());
      }),
      false,
    ),
  );
});
