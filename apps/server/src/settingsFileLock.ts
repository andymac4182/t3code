import * as NodeSqlite from "node:sqlite";

import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

export const SETTINGS_LOCK_RETRIES = 20;
const retryDelay = Schedule.exponential("20 millis", 1.5).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.millis(200))),
  ),
);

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

// A time lease can expire between the last comparison and rename. Keep this empty database
// in place so the OS holds the same lock through suspension and releases it on process exit.
export const tryLockSettingsTarget = Effect.fn("SettingsFile.tryLockTarget")(function* (
  targetPath: string,
) {
  const path = yield* Path.Path;
  const lockPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.lock.sqlite`);
  yield* Effect.acquireDisposable(
    Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(lockPath);
        try {
          db.exec("BEGIN EXCLUSIVE");
          return db;
        } catch (cause) {
          db.close();
          throw cause;
        }
      },
      catch: (cause) =>
        new SettingsFileLockError({
          settingsPath: targetPath,
          reason:
            cause instanceof Error && "errcode" in cause && cause.errcode === 5 ? "busy" : "failed",
          cause,
        }),
    }),
  );
});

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
  yield* tryLockSettingsTarget(targetPath).pipe(
    Effect.retry({
      times: SETTINGS_LOCK_RETRIES,
      schedule: retryDelay,
      while: (error) => error.reason === "busy",
    }),
  );

  // Editors can ignore the lock, and the link can change while a write is staged.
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
    if (current !== expected) {
      return yield* new SettingsFileLockError({ settingsPath, reason: "changed" });
    }
  });
  return { targetPath, assertUnchanged };
});
