import * as NodeSqlite from "node:sqlite";

import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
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

const sameEntry = (before: FileSystem.File.Info, after: FileSystem.File.Info) =>
  before.type === after.type &&
  before.dev === after.dev &&
  before.ino.valueOrUndefined !== undefined &&
  before.ino.valueOrUndefined === after.ino.valueOrUndefined;

// A time lease can expire between the last comparison and rename. Keep this empty database
// in place so the OS holds the same lock through suspension and releases it on process exit.
export const tryLockSettingsTarget = Effect.fn("SettingsFile.tryLockTarget")(function* (
  targetPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(targetPath);
  const legacyPath = path.join(directory, `.${path.basename(targetPath)}.lock`);
  const lockPath = `${legacyPath}.sqlite`;
  const changed = () => new SettingsFileLockError({ settingsPath: targetPath, reason: "changed" });
  const lockError = (cause: unknown) =>
    new SettingsFileLockError({
      settingsPath: targetPath,
      reason:
        cause instanceof Error && "errcode" in cause && cause.errcode === 5 ? "busy" : "failed",
      cause,
    });
  const directoryInfo = fs.lstat(directory);
  const lockInfo = fs.lstat(lockPath);
  const parent = yield* directoryInfo;
  const file = yield* lockInfo.pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      // Closing a separate non-SQLite descriptor can drop another writer's process locks.
      () =>
        Effect.try({
          try: () => new NodeSqlite.DatabaseSync(lockPath).close(),
          catch: lockError,
        }).pipe(Effect.andThen(lockInfo)),
    ),
  );
  if (parent.type !== "Directory" || file.type !== "File") return yield* changed();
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
      catch: lockError,
    }),
  );
  // The same path and settings bytes can now belong to an independent writer's tree.
  const assertHeld = Effect.gen(function* () {
    if (!sameEntry(parent, yield* directoryInfo) || !sameEntry(file, yield* lockInfo)) {
      return yield* changed();
    }
  }).pipe(
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.fail(changed()),
    ),
  );
  yield* assertHeld;
  return { assertHeld, legacyPath };
});

// Older CLIs use mkdir here and may reclaim old directories with rmdir. A regular file
// survives that operation even if this process is suspended past their lease.
const legacyMarker = "t3-settings-sqlite\n";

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
  const retryBusy = {
    times: SETTINGS_LOCK_RETRIES,
    schedule: retryDelay,
    while: (error: SettingsFileLockError | PlatformError.PlatformError) => error.reason === "busy",
  };
  const { assertHeld, legacyPath } = yield* tryLockSettingsTarget(targetPath).pipe(
    Effect.retry(retryBusy),
  );
  const busy = () => new SettingsFileLockError({ settingsPath, reason: "busy" });
  const markerInfo = fs.lstat(legacyPath);
  const claim = Effect.gen(function* () {
    const info = yield* markerInfo.pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          fs.writeFileString(legacyPath, legacyMarker, { flag: "wx", mode: 0o600 }).pipe(
            Effect.catchIf(
              (error) => error.reason._tag === "AlreadyExists",
              () => Effect.fail(busy()),
            ),
            Effect.andThen(markerInfo),
          ),
      ),
    );
    // Only the SQLite owner may reuse a marker left by a crashed writer. An old
    // directory could still belong to a suspended writer, regardless of its age.
    if (
      info.type !== "File" ||
      info.size !== BigInt(legacyMarker.length) ||
      (yield* fs.readFileString(legacyPath)) !== legacyMarker
    ) {
      return yield* busy();
    }
    return info;
  });
  const verify = Effect.fnUntraced(function* (marker: FileSystem.File.Info) {
    const current = yield* markerInfo.pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (!current || !sameEntry(marker, current)) {
      return yield* new SettingsFileLockError({ settingsPath, reason: "changed" });
    }
    yield* assertHeld;
  });
  const marker = yield* Effect.acquireRelease(claim, (held) =>
    verify(held).pipe(Effect.andThen(fs.remove(legacyPath)), Effect.ignore({ log: true })),
  ).pipe(Effect.retry(retryBusy));
  yield* verify(marker);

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
    yield* verify(marker);
  });
  return { targetPath, assertUnchanged };
});
