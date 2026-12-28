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
export const settingsMarkerRecovery = (markerPath: string) =>
  `Cannot verify the owner of ${markerPath}. Close all T3 servers and CLIs using this folder. Only after confirming no active or paused writer remains, move this lock file aside and retry. Leave the .sqlite file in place.`;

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
    markerPath: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    if (this.markerPath !== undefined) return settingsMarkerRecovery(this.markerPath);
    return this.reason === "failed"
      ? `Could not lock ${this.settingsPath} for writing.`
      : `Another writer changed or is updating ${this.settingsPath}. Try again.`;
  }
}

export const sameSettingsEntry = (before: FileSystem.File.Info, after: FileSystem.File.Info) =>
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
    if (
      !sameSettingsEntry(parent, yield* directoryInfo) ||
      !sameSettingsEntry(file, yield* lockInfo)
    ) {
      return yield* changed();
    }
  }).pipe(
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.fail(changed()),
    ),
  );
  yield* assertHeld;
  // A new database at the same path can be locked while this owner is still between
  // its last check and rename. Only the original database can reclaim this marker.
  const markerText = `t3-settings-sqlite:${parent.dev}:${parent.ino.valueOrUndefined}:${file.dev}:${file.ino.valueOrUndefined}\n`;
  return { assertHeld, legacyPath, markerText };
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
  const retryBusy = {
    times: SETTINGS_LOCK_RETRIES,
    schedule: retryDelay,
    while: (error: SettingsFileLockError | PlatformError.PlatformError) => error.reason === "busy",
  };
  const { assertHeld, legacyPath, markerText } = yield* tryLockSettingsTarget(targetPath).pipe(
    Effect.retry(retryBusy),
  );
  const busy = () => new SettingsFileLockError({ settingsPath, reason: "busy" });
  const markerInfo = fs.lstat(legacyPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
  // Older CLIs use mkdir and can reclaim stale directories with rmdir. Never steal
  // their directory, or let an expired lease remove our suspended writer's file.
  const existing = yield* markerInfo.pipe(
    Effect.filterOrFail((entry) => entry === undefined || entry.type === "File", busy),
    Effect.retry(retryBusy),
  );
  const claim = Effect.gen(function* () {
    if (existing) {
      // The old unversioned marker and markers from a replaced database may still
      // have live owners. An exclusive lock on today's database cannot prove otherwise.
      if (existing.size > 128n) return yield* busy();
      const text = yield* fs.readFileString(legacyPath);
      if (text === markerText) return existing;
      if (text !== "t3-settings-sqlite\n" && !/^t3-settings-sqlite(?::-?\d+){4}\n$/.test(text)) {
        return yield* busy();
      }
      return yield* new SettingsFileLockError({
        settingsPath,
        reason: "busy",
        markerPath: legacyPath,
      });
    }
    // Publish without replacement only after the marker is complete. A crash before
    // link leaves no lock, and a crash after it leaves a recoverable marker.
    const staging = yield* fs.makeTempFileScoped({
      directory: path.dirname(legacyPath),
      prefix: ".t3-settings-lock-",
    });
    const file = yield* fs.open(staging, { flag: "w", mode: 0o600 });
    yield* file.writeAll(new TextEncoder().encode(markerText));
    yield* file.sync;
    const info = yield* file.stat;
    yield* fs.link(staging, legacyPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.fail(busy()),
      ),
    );
    return info;
  }).pipe(Effect.scoped);
  const verifyMarker = Effect.fnUntraced(function* (marker: FileSystem.File.Info) {
    const current = yield* markerInfo;
    if (!current || !sameSettingsEntry(marker, current)) {
      return yield* new SettingsFileLockError({ settingsPath, reason: "changed" });
    }
  });
  // The original owner must retire its own marker even when the database was replaced.
  const marker = yield* Effect.acquireRelease(claim, (held) =>
    verifyMarker(held).pipe(Effect.andThen(fs.remove(legacyPath)), Effect.ignore({ log: true })),
  );
  const verify = verifyMarker(marker).pipe(Effect.andThen(assertHeld));
  yield* verify;

  // Editors can ignore the lock, and the link can change while a write is staged.
  const assertTarget = Effect.gen(function* () {
    if ((yield* resolveTarget(false)) !== targetPath) {
      return yield* new SettingsFileLockError({ settingsPath, reason: "changed" });
    }
  });
  const assertUnchanged = Effect.fnUntraced(function* (expected: string | undefined) {
    yield* assertTarget;
    const current = yield* fs.readFileString(targetPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (current !== expected) {
      return yield* new SettingsFileLockError({ settingsPath, reason: "changed" });
    }
    yield* verify;
  });
  return { targetPath, assertTarget: assertTarget.pipe(Effect.andThen(verify)), assertUnchanged };
});
