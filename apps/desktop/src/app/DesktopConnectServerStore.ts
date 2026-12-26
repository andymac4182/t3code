import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";

export class DesktopConnectServerStoreWriteError extends Schema.TaggedError<DesktopConnectServerStoreWriteError>()(
  "DesktopConnectServerStoreWriteError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not save the T3 Connect server at ${this.path}.`;
  }
}

/** Keeps the T3 Connect server the user chose, with its tokens, encrypted by the operating system. */
export class DesktopConnectServerStore extends Context.Service<
  DesktopConnectServerStore,
  {
    /** Synchronous: the renderer needs the server before its first module runs. */
    readonly get: Effect.Effect<Option.Option<string>>;
    /** False without secure storage, because a token must not be written in plain text. */
    readonly set: (
      record: string | null,
    ) => Effect.Effect<
      boolean,
      | DesktopConnectServerStoreWriteError
      | ElectronSafeStorage.ElectronSafeStorageAvailabilityError
      | ElectronSafeStorage.ElectronSafeStorageEncryptError
    >;
  }
>()("@t3tools/desktop/app/DesktopConnectServerStore") {}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const writes = yield* Semaphore.make(1);
  const recordPath = path.join(environment.stateDir, "connect-server");
  const writeError = (cause: unknown) =>
    new DesktopConnectServerStoreWriteError({ path: recordPath, cause });

  return DesktopConnectServerStore.of({
    get: DesktopPreReadyFileSystem.make.readFileString(recordPath).pipe(
      Effect.flatMap((encoded) => Effect.fromResult(Base64.decode(encoded))),
      Effect.flatMap(safeStorage.decryptString),
      Effect.asSome,
      Effect.catch((error) =>
        // A missing file is the usual case: the app uses the server it was built with.
        error._tag === "PlatformError" && error.reason._tag === "NotFound"
          ? Effect.succeedNone
          : Effect.logWarning("Could not read the saved T3 Connect server.", error).pipe(
              Effect.as(Option.none<string>()),
            ),
      ),
      Effect.withSpan("desktop.connectServerStore.get"),
    ),
    set: Effect.fn("desktop.connectServerStore.set")(function* (record) {
      if (record === null) {
        yield* fileSystem.remove(recordPath, { force: true }).pipe(Effect.mapError(writeError));
        return true;
      }
      if (!(yield* safeStorage.isEncryptionAvailable)) return false;
      const encrypted = Base64.encode(yield* safeStorage.encryptString(record));
      const temporaryPath = `${recordPath}.tmp`;
      yield* fileSystem
        .makeDirectory(environment.stateDir, { recursive: true })
        .pipe(
          Effect.andThen(fileSystem.writeFileString(temporaryPath, encrypted)),
          Effect.andThen(fileSystem.rename(temporaryPath, recordPath)),
          Effect.mapError(writeError),
        );
      return true;
    }, writes.withPermits(1)),
  });
});

export const layer = Layer.effect(DesktopConnectServerStore, make);
