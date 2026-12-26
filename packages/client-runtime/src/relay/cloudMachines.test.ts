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
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, mSource } from "gt-i18n";

import {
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
import { type CloudMachineQuestion, deleteCloudMachine } from "./cloudMachinesQuestions.ts";
import * as ManagedRelay from "./managedRelay.ts";
import { setManagedRelaySession } from "./managedRelayState.ts";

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
function serverOf(answers: ReadonlyArray<readonly [number, unknown]>) {
  const asked: string[] = [];
  const left = [...answers];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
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
  setManagedRelaySession(registry, { accountId: "a", readClerkToken: async () => "session" });
  const relay = ManagedRelay.layer({ relayUrl: "https://relay.test", clientId: "t3-web" }).pipe(
    Layer.provide(signer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
  );
  return { asked, registry, relay };
}

describe("cloud machines", () => {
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

  it.effect("waits for the link of a machine that has only just joined", () => {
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
    const { asked, registry, relay } = serverOf([
      [200, { environments: [] }],
      [200, { environments: [] }],
      [200, { environments: [environment] }],
    ]);
    return Effect.gen(function* () {
      const waiting = yield* waitForCloudMachineLink(
        registry,
        "a",
        EnvironmentId.make("environment-1"),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(waiting);
      expect(asked).toHaveLength(3);
    }).pipe(Effect.provide(relay));
  });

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

  it("tells the server of someone's use of a machine once in ten minutes", () => {
    let now = 0;
    const told: Array<string> = [];
    const used = createCloudMachineKeeper({
      now: () => now,
      extend: async (machineId) => told.push(machineId),
    });
    used("one");
    used("one");
    used("two");
    now = 10 * 60_000 - 1;
    used("one");
    expect(told).toEqual(["one", "two"]);
    now += 1;
    used("one");
    expect(told).toEqual(["one", "two", "one"]);
  });
});
