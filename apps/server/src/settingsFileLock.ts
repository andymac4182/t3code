import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { lock } from "proper-lockfile";

export const SETTINGS_LOCK_RETRIES = 20;

export class SettingsFileLockError extends Schema.TaggedError<SettingsFileLockError>()(
  "SettingsFileLockError",
  {
    settingsPath: Schema.String,
    reason: Schema.Literals(["busy", "changed", "failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.reason === "failed"
      ? `Could not lock ${this.settingsPath} for writing.`
      : `Another writer changed or is updating ${this.settingsPath}. Try again.`;
  }
}

/** Lock the directory entry replaced by rename, including when the file does not exist yet. */
export const acquireSettingsFileLock = Effect.fn("SettingsFile.acquireLock")(function* (
  settingsPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolveTarget = Effect.fnUntraced(function* (prepareDirectory: boolean) {
    const target = yield* resolveSymlinkTarget(settingsPath).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    const directory = path.dirname(target);
    if (prepareDirectory) yield* fs.makeDirectory(directory, { recursive: true });
    return path.join(yield* fs.realPath(directory), path.basename(target));
  });
  const targetPath = yield* resolveTarget(true);
  const lockfilePath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.lock`);
  let compromised = false;
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        lock(targetPath, {
          realpath: false,
          lockfilePath,
          stale: 30_000,
          retries: { retries: SETTINGS_LOCK_RETRIES, factor: 1.5, minTimeout: 20, maxTimeout: 200 },
          onCompromised: () => {
            compromised = true;
          },
        }),
      catch: (cause) =>
        new SettingsFileLockError({
          settingsPath,
          reason: (cause as { code?: unknown } | null)?.code === "ELOCKED" ? "busy" : "failed",
          cause,
        }),
    }),
    (release) => Effect.promise(() => release().catch(() => undefined)),
  );

  // Editors can ignore the lock, and the link or the lease can change while a write is staged.
  const assertUnchanged = Effect.fnUntraced(function* (expected: string | undefined) {
    if ((yield* resolveTarget(false)) !== targetPath) {
      return yield* new SettingsFileLockError({ settingsPath, reason: "changed" });
    }
    const current = yield* fs.readFileString(targetPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (current !== expected || compromised) {
      return yield* new SettingsFileLockError({ settingsPath, reason: "changed" });
    }
  });
  return { targetPath, assertUnchanged };
});
