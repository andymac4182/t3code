import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type CloudMachine, CloudMachineTeam } from "@t3tools/contracts/cloudMachines";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, mSource } from "gt-i18n";

import { runAtomCommand, squashAtomCommandFailure } from "../state/runtime.ts";
import {
  cloudMachineAccountsAtom,
  createCloudMachinesManager,
  createCloudMachineKeeper,
  followCloudMachines,
  mergeCloudMachines,
  waitForCloudMachineLink,
} from "./cloudMachines.ts";
import { CloudMachinesRefusedError } from "./cloudMachinesError.ts";
import {
  cloudMachineStatusText,
  parseCloudMachineRepository,
} from "./cloudMachinesPresentation.ts";
import {
  type CloudMachineQuestion,
  deleteCloudMachine,
  pauseCloudMachine,
} from "./cloudMachinesQuestions.ts";
import * as ManagedRelay from "./managedRelay.ts";
import { removeManagedRelaySession, setManagedRelaySession } from "./managedRelayState.ts";

const decodeTeam = Schema.decodeSync(CloudMachineTeam);

const machine = (id: string, state = "running"): CloudMachine => ({
  id,
  version: 1,
  state,
  size: { name: "standard", cpus: 4, memoryGb: 8, diskGb: null },
  repository: "github.com/example/app",
  createdAt: `2026-12-26T00:00:0${id}.000Z`,
  updatedAt: "2026-12-26T00:00:00.000Z",
  busy: false,
  unsaved: null,
  work: [],
  estimatedCostUsd: 0,
});

const signer = Layer.succeed(
  ManagedRelay.ManagedRelayDpopSigner,
  ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("thumbprint"),
    createProof: ({ method, url }) => Effect.succeed(`${method} ${url}`),
  }),
);

/** A server that answers each machine call with the next of `answers`. */
function serverOf(answers: ReadonlyArray<readonly [number, unknown]>, relayUrl?: string) {
  const asked: string[] = [];
  const left = [...answers];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(relayUrl ?? "https://relay.test");
    if (url.pathname === "/v1/client/dpop-token") {
      return Response.json({
        access_token: "access",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "DPoP",
        expires_in: 3600,
        scope: "environment:connect environment:status",
      });
    }
    asked.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    const [status, body] = left.shift() ?? [500, {}];
    return Response.json(body, { status });
  };
  const registry = AtomRegistry.make();
  setManagedRelaySession(registry, {
    accountId: "a",
    readClerkToken: async () => "session",
    ...(relayUrl === undefined ? {} : { relayUrl }),
  });
  const relay = ManagedRelay.layer({ relayUrl: "https://relay.test", clientId: "t3-web" }).pipe(
    Layer.provide(signer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
  );
  return { asked, registry, relay };
}

describe("cloud machines", () => {
  it("lists custom machine providers alongside hosted sign-in and drops only the signed-out one", () => {
    const { registry } = serverOf([]);
    const first = "https://first.example.test";
    const second = "https://second.example.test:8443";
    try {
      expect(registry.get(cloudMachineAccountsAtom)).toEqual([]);
      for (const relayUrl of [first, second]) {
        setManagedRelaySession(registry, {
          accountId: relayUrl + "#sam",
          relayUrl,
          readClerkToken: async () => "opaque",
        });
      }
      const work = { accountId: first + "#sam", server: "first.example.test" };
      const home = { accountId: second + "#sam", server: "second.example.test:8443" };
      expect(registry.get(cloudMachineAccountsAtom)).toEqual([work, home]);
      removeManagedRelaySession(registry, first);
      expect(registry.get(cloudMachineAccountsAtom)).toEqual([home]);
    } finally {
      registry.dispose();
    }
  });

  it.effect("follows the account's list, and catches up after the server was away", () => {
    const { asked, registry, relay } = serverOf([
      [200, { machines: [machine("1"), machine("2")], cursor: 5 }],
      [200, { machines: [machine("1", "deleted"), machine("3")], cursor: 7, reset: false }],
      [503, { error: "unavailable", message: "Not now" }],
      [200, { machines: [], cursor: 9, reset: true }],
      [200, { machines: [machine("4")], cursor: 9 }],
    ]);
    return Effect.gen(function* () {
      const states = yield* followCloudMachines(registry, "a").pipe(
        Stream.take(4),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      const seen = (yield* Fiber.join(states)).map(({ machines, error }) => [
        machines?.map(({ id }) => id),
        error?._tag,
      ]);
      expect(seen).toEqual([
        [["2", "1"], undefined],
        [["3", "2"], undefined],
        [["3", "2"], "CloudMachinesRefusedError"],
        [["4"], undefined],
      ]);
      expect(asked).toEqual([
        "GET /v1/machines",
        "GET /v1/machines/changes?after=5",
        "GET /v1/machines/changes?after=7",
        "GET /v1/machines/changes?after=7",
        "GET /v1/machines",
      ]);
    }).pipe(Effect.provide(relay));
  });

  it.effect("paces a server that immediately returns an empty change list", () => {
    const { asked, registry, relay } = serverOf([
      [200, { machines: [machine("1")], cursor: 1 }],
      [200, { machines: [], cursor: 1, reset: false }],
      [200, { machines: [machine("2")], cursor: 2, reset: false }],
    ]);
    return Effect.gen(function* () {
      const states = yield* followCloudMachines(registry, "a").pipe(
        Stream.take(3),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* TestClock.adjust("900 millis");
      expect(asked).toEqual(["GET /v1/machines", "GET /v1/machines/changes?after=1"]);
      yield* TestClock.adjust("100 millis");
      const seen = yield* Fiber.join(states);
      expect(seen.at(-1)?.machines?.map(({ id }) => id)).toEqual(["2", "1"]);
    }).pipe(Effect.provide(relay));
  });

  it.each(["confirm", "cancel", "sign out"])(
    "only confirms a busy pause on the account that issued the warning (%s)",
    async (decision) => {
      const issuer = "https://work.example.test";
      const { asked, registry, relay } = serverOf(
        [
          [409, { error: "busy", message: "An agent is working" }],
          [200, machine("1", "paused")],
        ],
        issuer,
      );
      const manager = createCloudMachinesManager(Atom.runtime(relay));
      const questions: CloudMachineQuestion[] = [];
      let otherReads = 0;
      setManagedRelaySession(registry, {
        accountId: "b",
        relayUrl: "https://home.example.test",
        readClerkToken: async () => {
          otherReads++;
          return "home";
        },
      });
      try {
        const result = await pauseCloudMachine({
          attempt: async (change) => {
            const answer = await runAtomCommand(
              registry,
              manager.pause,
              { accountId: "a", machineId: "1", ...change },
              { reportFailure: false },
            );
            return answer._tag === "Success"
              ? { done: true }
              : { done: false, error: squashAtomCommandFailure(answer) };
          },
          ask: async (question) => {
            questions.push(question);
            if (decision === "sign out") removeManagedRelaySession(registry, issuer);
            return decision !== "cancel";
          },
        });
        expect(questions).toEqual([{ kind: "pause-busy" }]);
        const path = "POST /v1/machines/1/pause";
        if (decision === "confirm") {
          expect(result.outcome).toBe("done");
          expect(asked).toEqual([path, path + "?confirm=busy"]);
        } else {
          expect(result.outcome).toBe(decision === "cancel" ? "kept" : "failed");
          expect(asked).toEqual([path]);
        }
        expect(otherReads).toBe(0);
      } finally {
        registry.dispose();
      }
    },
  );

  it.effect("says what would be lost", () => {
    const { registry, relay } = serverOf([
      [409, { error: "unsaved_work", message: "No", unsaved: 1, work: ["app: 1 file"] }],
    ]);
    return Effect.gen(function* () {
      const [state] = yield* followCloudMachines(registry, "a").pipe(
        Stream.take(1),
        Stream.runCollect,
      );
      expect(state?.error).toMatchObject({ code: "unsaved_work", work: ["app: 1 file"] });
    }).pipe(Effect.provide(relay));
  });

  it.effect.each([undefined, "https://custom.example.test"])(
    "waits for a machine to join and returns the same relay (%s)",
    (relayUrl) => {
      const environment = {
        environmentId: "environment-1",
        label: "Machine",
        endpoint: {
          httpBaseUrl: "https://machine.relay.test/",
          wsBaseUrl: "wss://machine.relay.test/ws",
          providerKind: "t3_relay",
        },
        linkedAt: "2026-12-26T00:00:00.000Z",
      };
      const { asked, registry, relay } = serverOf(
        [
          [200, { environments: [] }],
          [200, { environments: [] }],
          [200, { environments: [environment] }],
        ],
        relayUrl,
      );
      return Effect.gen(function* () {
        const waiting = yield* waitForCloudMachineLink(
          registry,
          "a",
          EnvironmentId.make("environment-1"),
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("2 seconds");
        expect(yield* Fiber.join(waiting)).toEqual({ relayUrl });
        expect(asked).toHaveLength(3);
      }).pipe(Effect.provide(relay));
    },
  );

  it.effect("gives up on a machine that is never linked", () => {
    const { registry, relay } = serverOf(
      Array.from({ length: 30 }, () => [200, { environments: [] }] as const),
    );
    return Effect.gen(function* () {
      const waiting = yield* waitForCloudMachineLink(
        registry,
        "a",
        EnvironmentId.make("environment-1"),
      ).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("20 seconds");
      expect(yield* Fiber.join(waiting)).toMatchObject({ code: "not_linked_yet" });
    }).pipe(Effect.provide(relay));
  });

  it("shows an admin settings that an older server saved, and says what to do", () => {
    const settings = {
      image: { kind: "template" as const, ref: "team/t3" },
      sizes: {
        standard: { values: { cpus: 4 }, cpus: 4, memoryGb: 8, diskGb: null, usdPerHour: null },
      },
      ownSizes: false,
      repositories: ["github.com/example/*"],
      worktreesPerMachine: 1,
      limits: {
        runningPerUser: null,
        running: null,
        monthlyUsd: null,
        usdPerHour: null,
        monthlyAiTokens: null,
        monthlyAiTokensPerMachine: null,
      },
      idleMinutes: 30,
      keepDays: 7,
    };
    const team = decodeTeam({
      settings,
      needsSaving: true,
      provider: null,
      github: null,
      ai: {},
      aiTokensThisMonth: 0,
      bookedThisMonthUsd: 0,
      unknownMachines: 0,
      offers: { providers: [], ai: [] },
    });
    expect([team.needsSaving, team.settings?.sizes["standard"]?.usdPerHour]).toEqual([true, null]);
    const text = (code: string) => new CloudMachinesRefusedError({ code, work: [] }).message;
    expect(text("settings_outdated")).toMatch(/An admin has to open Machines and limits/);
    expect(text("size_gone")).toMatch(/Choose another one/);
  });

  it("keeps the list as it is when nothing changed", () => {
    const known = [machine("1")];
    expect(mergeCloudMachines(known, [])).toBe(known);
  });

  it("asks about the agent and then the work before a machine is deleted", async () => {
    const refuse = (code: string, work: ReadonlyArray<string> = []) =>
      new CloudMachinesRefusedError({ code, work });
    const run = async (refusals: ReadonlyArray<CloudMachinesRefusedError>, noTo?: string) => {
      const asked: CloudMachineQuestion["kind"][] = [];
      const tried: ReadonlyArray<string>[] = [];
      const { outcome } = await deleteCloudMachine(machine("1"), {
        ask: async ({ kind }) => {
          asked.push(kind);
          return kind !== noTo;
        },
        attempt: async ({ confirmed = [] }) => {
          const error = refusals[tried.length];
          tried.push(confirmed);
          return error === undefined ? { done: true } : { done: false, error };
        },
      });
      return { outcome, asked, tried };
    };
    const refusals = [refuse("busy"), refuse("unsaved_work", ["app: 1 file"])];

    expect(await run(refusals)).toEqual({
      outcome: "done",
      asked: ["delete", "delete-busy", "delete-work"],
      tried: [[], ["busy"], ["busy", "unsaved_work"]],
    });
    expect(await run(refusals, "delete-work")).toMatchObject({
      outcome: "kept",
      tried: [[], ["busy"]],
    });
    expect(await run([refuse("unsaved_work")])).toMatchObject({
      asked: ["delete", "delete-unchecked"],
    });
    expect(await run([refuse("changed")])).toMatchObject({ outcome: "failed", tried: [[]] });
  });

  it("tells what a pause found, and deletes that version alone", async () => {
    const run = async (unsaved: number | null, work: ReadonlyArray<string> = []) => {
      const asked: CloudMachineQuestion["kind"][] = [];
      const tried: unknown[] = [];
      const paused = { ...machine("1"), state: "paused", version: 7, unsaved, work };
      await deleteCloudMachine(paused, {
        ask: async ({ kind }) => {
          asked.push(kind);
          return true;
        },
        attempt: async (change) => {
          tried.push(change);
          return { done: true };
        },
      });
      expect(tried).toEqual([{ confirmed: ["busy", "unsaved_work"], version: 7 }]);
      return asked;
    };
    expect(await run(0)).toEqual(["delete-paused"]);
    expect(await run(null)).toEqual(["delete-unchecked"]);
    expect(await run(1, ["app: 1 file"])).toEqual(["delete-work"]);
  });

  it("says how far a running machine is with its repository", () => {
    const m: M = (message) => mSource(message) as never;
    const joined = { ...machine("1"), environmentId: EnvironmentId.make("one") };
    const text = (more: Partial<CloudMachine>) => cloudMachineStatusText({ ...joined, ...more }, m);
    expect(text({ checkout: "waiting" })).toContain("Fetching");
    expect(text({ checkout: "no_access" })).toContain("may not read");
    expect(text({ checkout: "ready" })).toBe(text({}));
    expect(text({ checkout: "waiting", busy: true })).toContain("agent");
  });

  it.each([
    ["Example/App", "github.com/Example/App"],
    ["https://GitHub.com/example/app.git", "github.com/example/app"],
    ["git@gitlab.com:group/sub/app.git", "gitlab.com/group/sub/app"],
    ["ssh://git@github.com/example/app/", "github.com/example/app"],
    ["app", null],
    ["github.com/../etc", null],
  ])("reads the repository %s", (typed, name) => {
    expect(parseCloudMachineRepository(typed)).toBe(name);
  });

  it("keeps each account's machine awake independently, even for the same machine id", () => {
    let now = 0;
    const told: Array<{ accountId: string; machineId: string }> = [];
    const used = createCloudMachineKeeper({
      now: () => now,
      extend: async (target) => told.push(target),
    });
    const work = { accountId: "work", machineId: "one" };
    const home = { accountId: "home", machineId: "one" };
    used(work);
    used({ ...work });
    used(home);
    now = 10 * 60_000 - 1;
    used(work);
    expect(told).toEqual([work, home]);
    now += 1;
    used(work);
    expect(told).toEqual([work, home, work]);
  });
});
