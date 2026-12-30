// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises the filesystem boundary.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { isWindowsRenameLock } from "@t3tools/shared/atomicWrite";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestConsole from "effect/testing/TestConsole";
import { lockSync } from "proper-lockfile";

import { runCliWith } from "../binCli.ts";
import { tryLockSettingsTarget } from "../settingsFileLock.ts";
import { resolveHostCliCommand } from "./invocation.ts";
import { updateSettingsFile } from "./theme.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

// Windows chmod cannot force these directory or file permission failures.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const runCli = (args: ReadonlyArray<string>) =>
  runCliWith(args, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        TestConsole.layer,
      ),
    ),
  );

const makeBaseDir = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3code-theme-cli-" })),
  Effect.provide(NodeServices.layer),
);

const settingsPathFor = (baseDir: string) => NodePath.join(baseDir, "userdata", "settings.json");

const NIGHTFALL_THEME_JSON = `${JSON.stringify({
  name: "Nightfall",
  appearance: "dark",
  canvas: "#1a1b26",
  accent: "#7aa2f7",
})}\n`;
const JUNK_THEME_JSON = `${JSON.stringify({ name: "Junk" })}\n`;

const readSettings = (baseDir: string): Record<string, unknown> => {
  const raw = NodeFS.readFileSync(settingsPathFor(baseDir), "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
};

const writeSettings = (baseDir: string, settings: Record<string, unknown>) => {
  NodeFS.mkdirSync(NodePath.dirname(settingsPathFor(baseDir)), { recursive: true });
  NodeFS.writeFileSync(settingsPathFor(baseDir), `${JSON.stringify(settings, null, 2)}\n`);
};

const pausedWriter = Effect.fnUntraced(function* (owner: "current" | "legacy" = "current") {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-owner-" });
  writeSettings(baseDir, { existing: true });
  const settingsPath = settingsPathFor(baseDir);
  const targetPath = yield* fs.realPath(settingsPath);
  const lockfilePath = NodePath.join(NodePath.dirname(targetPath), ".settings.json.lock");
  const child = yield* spawner.spawn(
    ChildProcess.make(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import * as NodeServices from "@effect/platform-node/NodeServices";
        import * as Effect from "effect/Effect";
        import * as FileSystem from "effect/FileSystem";
        import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
        import { lock as legacyLock } from "proper-lockfile";
        const { acquireSettingsFileLock } = await import(process.argv[1]);
        await Effect.runPromise(Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const [, , targetPath, lockfilePath, owner] = process.argv;
          const lock = owner === "legacy" ? undefined : yield* acquireSettingsFileLock(targetPath);
          if (!lock) {
            yield* Effect.acquireRelease(
              Effect.promise(() => legacyLock(targetPath, {
                realpath: false, lockfilePath, stale: 30_000, onCompromised: () => {}
              })),
              release => Effect.promise(() => release())
            );
          }
          const raw = yield* fs.readFileString(targetPath);
          const check = lock ? lock.assertUnchanged(raw) : fs.readFileString(targetPath).pipe(
            Effect.flatMap(current => current === raw ? Effect.void : Effect.die("settings changed"))
          );
          yield* writeFileStringAtomically({
            filePath: targetPath,
            contents: JSON.stringify({ ...JSON.parse(raw), defaultTheme: "ocean" }),
            beforeRename: check.pipe(Effect.andThen(Effect.promise(() =>
              new Promise(resolve => {
                process.stdin.once("data", resolve);
                process.stdout.write("staged");
              })
            )))
          });
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));
      `,
        new URL("../settingsFileLock.ts", import.meta.url).href,
        targetPath,
        lockfilePath,
        owner,
      ],
      {
        cwd: NodePath.resolve(import.meta.dirname, "../.."),
        detached: false,
        stdin: "pipe",
        stderr: "inherit",
        killSignal: "SIGKILL",
      },
    ),
  );
  assert.equal(Option.getOrThrow(yield* Stream.runHead(Stream.decodeText(child.stdout))), "staged");
  return { baseDir, settingsPath, targetPath, lockfilePath, child };
});

it.live.each(["current", "legacy"] as const)(
  "keeps a suspended writer's lock through the final rename (%s)",
  (owner) =>
    Effect.gen(function* () {
      const { baseDir, settingsPath, targetPath, lockfilePath, child } = yield* pausedWriter(owner);
      const tryLegacy = () =>
        lockSync(targetPath, { realpath: false, lockfilePath, stale: 30_000 })();
      if (!windowsHost) process.kill(child.pid, "SIGSTOP");
      NodeFS.utimesSync(lockfilePath, 1, 1);
      if (owner === "current") {
        NodeFS.utimesSync(lockfilePath + ".sqlite", 1, 1);
        assert.throws(tryLegacy);
      }
      const competing = yield* updateSettingsFile(settingsPath, (settings) => ({
        ...settings,
        environmentName: "Alpha",
      })).pipe(Effect.result);
      if (!windowsHost) process.kill(child.pid, "SIGCONT");
      yield* Stream.run(Stream.encodeText(Stream.make("resume")), child.stdin);
      assert.equal(yield* child.exitCode, 0);
      assert.deepEqual(readSettings(baseDir), { existing: true, defaultTheme: "ocean" });
      assert.equal(competing._tag, "Failure");
      if (competing._tag === "Failure")
        assert.equal(competing.failure._tag, "ThemeSettingsBusyError");
      tryLegacy();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("can save immediately after the settings lock owner dies", () =>
  Effect.gen(function* () {
    const { baseDir, settingsPath, lockfilePath, child } = yield* pausedWriter();
    yield* child.kill({ killSignal: "SIGKILL" });
    yield* updateSettingsFile(settingsPath, (settings) => ({
      ...settings,
      environmentName: "Alpha",
    }));
    assert.deepEqual(readSettings(baseDir), { existing: true, environmentName: "Alpha" });
    assert.isFalse(NodeFS.existsSync(lockfilePath));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

describe("t3 theme", () => {
  it.effect("preserves settings it does not recognise", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      writeSettings(baseDir, {
        enableProviderUpdateChecks: false,
        somethingFromANewerBuild: { nested: true },
      });

      yield* runCli(["theme", "set", "ocean", "--base-dir", baseDir]);

      const settings = readSettings(baseDir);
      assert.equal(settings.defaultTheme, "ocean");
      assert.equal(settings.enableProviderUpdateChecks, false);
      assert.deepEqual(settings.somethingFromANewerBuild, { nested: true });
    }),
  );

  it.effect("publishes a .json theme file under its filename and sets it", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const themeFile = NodePath.join(baseDir, "nightfall.json");
      NodeFS.writeFileSync(themeFile, NIGHTFALL_THEME_JSON);

      yield* runCli(["theme", "set", themeFile, "--base-dir", baseDir]);

      const published = NodePath.join(baseDir, "userdata", "themes", "nightfall.json");
      assert.equal(NodeFS.readFileSync(published, "utf8"), NIGHTFALL_THEME_JSON);
      assert.equal(readSettings(baseDir).defaultTheme, "nightfall");
      const residue = NodeFS.readdirSync(NodePath.dirname(published)).filter(
        (entry) => !entry.endsWith(".json"),
      );
      assert.deepEqual(residue, []);
    }),
  );

  it.effect("names the clear command for the same home when no theme is given", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;

      const failure = yield* runCli(["theme", "set", "  ", "--base-dir", baseDir]).pipe(
        Effect.flip,
      );

      const { command } = yield* resolveHostCliCommand("theme clear", ["--base-dir", baseDir]);
      assert.include(String(failure), `run \`${command}\` to remove the theme`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a file that is not a theme and sets nothing", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const themeFile = NodePath.join(baseDir, "junk.json");
      NodeFS.writeFileSync(themeFile, JUNK_THEME_JSON);

      const failure = yield* runCli(["theme", "set", themeFile, "--base-dir", baseDir]).pipe(
        Effect.flip,
      );

      assert.include(String(failure), "not a valid theme file");
      assert.equal(NodeFS.existsSync(NodePath.join(baseDir, "userdata", "themes")), false);
      assert.equal(NodeFS.existsSync(settingsPathFor(baseDir)), false);
    }),
  );

  it.effect("rejects a theme whose CSS loads remote files and sets nothing", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const themeFile = NodePath.join(baseDir, "remote-css.json");
      NodeFS.writeFileSync(
        themeFile,
        `${JSON.stringify({
          name: "Remote CSS",
          appearance: "dark",
          canvas: "#1a1b26",
          accent: "#7aa2f7",
          css: '@import url("https://example.com/theme.css");',
        })}\n`,
      );

      const failure = yield* runCli(["theme", "set", themeFile, "--base-dir", baseDir]).pipe(
        Effect.flip,
      );

      assert.include(
        String(failure),
        'Theme "remote-css" has CSS that loads files. Remove @import, image-set(), and url() that is not data: or #id.',
      );
      assert.equal(NodeFS.existsSync(NodePath.join(baseDir, "userdata", "themes")), false);
      assert.equal(NodeFS.existsSync(settingsPathFor(baseDir)), false);
    }),
  );

  it.effect("creates missing settings but leaves a truncated file untouched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-write-" });
      const settingsPath = settingsPathFor(baseDir);
      const update = updateSettingsFile(settingsPath, (settings) => ({
        ...settings,
        environmentName: "Alpha",
      }));
      yield* update;
      assert.deepEqual(readSettings(baseDir), { environmentName: "Alpha" });
      for (const raw of ["", " \t\r\n"]) {
        yield* fs.writeFileString(settingsPath, raw);
        const failed = yield* Effect.isFailure(update);
        assert.equal(yield* fs.readFileString(settingsPath), raw);
        assert.isTrue(failed);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps an update that lands while the new settings are being written", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* makeBaseDir;
      writeSettings(baseDir, { existing: true });
      let interrupted = false;
      const racingFs = FileSystem.FileSystem.of({
        ...fs,
        makeTempDirectory: (options) =>
          Effect.suspend(() => {
            if (!interrupted) {
              interrupted = true;
              writeSettings(baseDir, { existing: true, environmentName: "Alpha" });
            }
            return fs.makeTempDirectory(options);
          }),
      });

      yield* updateSettingsFile(settingsPathFor(baseDir), (settings) => ({
        ...settings,
        defaultTheme: "ocean",
      })).pipe(Effect.provideService(FileSystem.FileSystem, racingFs));

      assert.deepEqual(readSettings(baseDir), {
        existing: true,
        environmentName: "Alpha",
        defaultTheme: "ocean",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["directory", "lock file"] as const)(
    "does not commit under a replacement settings %s with identical contents",
    (entry) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-swap-" });
        writeSettings(baseDir, { existing: true });
        const settingsPath = settingsPathFor(baseDir);
        const directory = yield* fs.realPath(NodePath.dirname(settingsPath));
        const database = NodePath.join(directory, ".settings.json.lock.sqlite");
        const original = NodePath.join(baseDir, "original");
        const saveSecond = yield* Effect.cached(
          updateSettingsFile(settingsPath, (settings) => ({
            ...settings,
            environmentName: "Alpha",
          })).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, yield* Path.Path),
          ),
        );
        let replaced = false;
        const racingFs = FileSystem.FileSystem.of({
          ...fs,
          makeTempDirectory: (options) =>
            Effect.gen(function* () {
              if (!replaced) {
                if (entry === "directory") {
                  yield* fs.rename(directory, original);
                  yield* fs.makeDirectory(directory);
                  yield* fs.copyFile(NodePath.join(original, "settings.json"), settingsPath);
                } else {
                  yield* fs.rename(database, original);
                  yield* fs.writeFileString(database, "");
                }
                replaced = true;
              }
              return yield* fs.makeTempDirectory(options);
            }),
          // If the stale writer passes its final check, let the other writer commit first.
          rename: (from, to) => saveSecond.pipe(Effect.orDie, Effect.andThen(fs.rename(from, to))),
        });
        const first = yield* updateSettingsFile(settingsPath, (settings) => ({
          ...settings,
          defaultTheme: "ocean",
        })).pipe(Effect.provideService(FileSystem.FileSystem, racingFs), Effect.result);
        yield* saveSecond;
        assert.deepEqual(readSettings(baseDir), { existing: true, environmentName: "Alpha" });
        assert.equal(first._tag, "Failure");
        // Windows may already prevent moving the open database or its containing directory.
        if (!windowsHost || replaced) {
          assert.isTrue(replaced);
          if (first._tag === "Failure") assert.equal(first.failure._tag, "ThemeSettingsBusyError");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("blocks a replacement database owner after the final settings check", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-owner-" });
      writeSettings(baseDir, { existing: true });
      const target = yield* fs.realPath(settingsPathFor(baseDir));
      const database = NodePath.join(NodePath.dirname(target), ".settings.json.lock.sqlite");
      const second = updateSettingsFile(target, (settings) => ({
        ...settings,
        environmentName: "Alpha",
      })).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, yield* Path.Path),
      );
      let protectedByOs = false;
      let blocked = false;
      const racingFs = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          Effect.gen(function* () {
            if (to === target) {
              const moved = yield* Effect.result(
                fs.rename(database, NodePath.join(baseDir, "original")),
              );
              if (moved._tag === "Failure") {
                if (!windowsHost || !isWindowsRenameLock(moved.failure))
                  return yield* moved.failure;
                protectedByOs = true;
                return yield* fs.rename(from, to);
              }
              yield* fs.writeFileString(database, "");
              const result = yield* Effect.result(second);
              blocked =
                result._tag === "Failure" && result.failure._tag === "ThemeSettingsBusyError";
            }
            yield* fs.rename(from, to);
          }),
      });
      const first = yield* updateSettingsFile(target, (settings) => ({
        ...settings,
        defaultTheme: "ocean",
      })).pipe(Effect.provideService(FileSystem.FileSystem, racingFs), Effect.result);
      assert.isTrue(protectedByOs || blocked);
      assert.equal(first._tag, "Success");
      yield* second;
      assert.deepEqual(readSettings(baseDir), {
        existing: true,
        defaultTheme: "ocean",
        environmentName: "Alpha",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["before", "after"] as const)(
    "can save after an interruption immediately %s marker publication",
    (when) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-marker-" });
        writeSettings(baseDir, { existing: true });
        const target = yield* fs.realPath(settingsPathFor(baseDir));
        const marker = NodePath.join(NodePath.dirname(target), ".settings.json.lock");
        const interrupted = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "link",
        });
        const failingFs = FileSystem.FileSystem.of({
          ...fs,
          link: (from, to) =>
            to === marker
              ? (when === "after" ? fs.link(from, to) : Effect.void).pipe(
                  Effect.andThen(Effect.fail(interrupted)),
                )
              : fs.link(from, to),
        });
        const save = updateSettingsFile(target, (settings) => ({
          ...settings,
          defaultTheme: "ocean",
        }));
        const failed = yield* save.pipe(
          Effect.provideService(FileSystem.FileSystem, failingFs),
          Effect.isFailure,
        );
        assert.isTrue(failed);
        assert.equal(yield* fs.exists(marker), when === "after");
        assert.deepEqual(readSettings(baseDir), { existing: true });
        yield* save;
        assert.isFalse(yield* fs.exists(marker));
        assert.deepEqual(readSettings(baseDir), { existing: true, defaultTheme: "ocean" });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["older writer", "replaced database"] as const)(
    "requires offline recovery for an unverifiable settings lock (%s)",
    (source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-recover-" });
        writeSettings(base, { existing: true });
        const target = yield* fs.realPath(settingsPathFor(base));
        const { legacyPath, markerText } = yield* Effect.scoped(tryLockSettingsTarget(target));
        const database = legacyPath + ".sqlite";
        const text = source === "older writer" ? "t3-settings-sqlite\n" : markerText;
        yield* fs.writeFileString(legacyPath, text);
        if (source === "replaced database") yield* fs.rename(database, database + ".old");

        const save = updateSettingsFile(target, (settings) => ({
          ...settings,
          defaultTheme: "ocean",
        }));
        const error = yield* Effect.flip(save);
        assert.equal(error._tag, "ThemeSettingsBusyError");
        assert.include(error.message, legacyPath);
        assert.include(error.message, "no active or paused writer");
        assert.include(error.message, "move this lock file aside");
        assert.equal(yield* fs.readFileString(legacyPath), text);
        assert.deepEqual(readSettings(base), { existing: true });

        // The fixture has no other writer. Follow the recovery guidance without replacing SQLite.
        const preserved = legacyPath + ".old";
        const before = yield* fs.stat(database);
        yield* fs.rename(legacyPath, preserved);
        yield* save;
        assert.equal((yield* fs.stat(database)).ino.valueOrUndefined, before.ino.valueOrUndefined);
        assert.equal(yield* fs.readFileString(preserved), text);
        assert.deepEqual(readSettings(base), { existing: true, defaultTheme: "ocean" });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("holds one lock through the rename for every path to the same settings file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* makeBaseDir;
      writeSettings(baseDir, { existing: true });
      const settingsPath = settingsPathFor(baseDir);
      const probe = Effect.scoped(tryLockSettingsTarget(settingsPath)).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, yield* Path.Path),
        Effect.asVoid,
      );
      const linkedDir = NodePath.join(baseDir, "linked");
      NodeFS.symlinkSync(
        NodePath.dirname(settingsPath),
        linkedDir,
        windowsHost ? "junction" : "dir",
      );
      const heldAtRename: boolean[] = [];
      const observedFs = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          Effect.result(probe).pipe(
            Effect.tap((result) =>
              Effect.sync(() =>
                heldAtRename.push(result._tag === "Failure" && result.failure.reason === "busy"),
              ),
            ),
            Effect.andThen(fs.rename(from, to)),
          ),
      });

      for (const path of [settingsPath, NodePath.join(linkedDir, "settings.json")]) {
        yield* updateSettingsFile(path, (settings) => settings).pipe(
          Effect.provideService(FileSystem.FileSystem, observedFs),
        );
        yield* probe;
      }
      assert.deepEqual(heldAtRename, [true, true]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(windowsHost)("restores the previous theme when a re-publish fails to set", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      writeSettings(baseDir, {});
      const userdataDir = NodePath.dirname(settingsPathFor(baseDir));
      const themesDir = NodePath.join(userdataDir, "themes");
      NodeFS.mkdirSync(themesDir, { recursive: true });
      const publishedPath = NodePath.join(themesDir, "nightfall.json");
      const previous =
        '{ "name": "Old Nightfall", "appearance": "dark", "canvas": "#000000", "accent": "#ffffff" }\n';
      NodeFS.writeFileSync(publishedPath, previous);
      const themeFile = NodePath.join(baseDir, "nightfall.json");
      NodeFS.writeFileSync(themeFile, NIGHTFALL_THEME_JSON);

      NodeFS.chmodSync(userdataDir, 0o555);
      try {
        yield* runCli(["theme", "set", themeFile, "--base-dir", baseDir]).pipe(Effect.flip);
        assert.equal(NodeFS.readFileSync(publishedPath, "utf8"), previous);
      } finally {
        NodeFS.chmodSync(userdataDir, 0o755);
      }
    }),
  );
});
