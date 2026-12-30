import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type CloudMachine,
  CloudMachine as CloudMachineSchema,
  CloudMachineChanges,
  CloudMachineList,
  CloudMachineOptions,
  type CloudMachineSettingsRequest,
  CloudMachineSizing,
  type CloudMachineSizeValues,
  type CloudMachineStartRequest,
  CloudMachineTeam,
} from "@t3tools/contracts/cloudMachines";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { type AtomCommandScheduler, createRuntimeCommand } from "../state/runtime.ts";
import type { CloudMachineTarget } from "./discovery.ts";
import { CloudMachinesRefusedError } from "./cloudMachinesError.ts";
import * as ManagedRelay from "./managedRelay.ts";
import {
  type ManagedRelaySessionError,
  managedRelaySessionsAtom,
  requireSessionForAccount,
} from "./managedRelayState.ts";

/** The server answers a wait for changes within 25 seconds. */
const CHANGES_TIMEOUT_MS = 40_000;
const MIN_EMPTY_POLL_MS = 1_000;
/** Before a machine is deleted or paused, the server has it look for unsaved work. */
const CHANGE_TIMEOUT_MS = 35_000;
const OPTIONS_STALE_MS = 60_000;
const LONGEST_RETRY_SECONDS = 30;
/** A machine names its environment about a second before the environment is linked. */
const LINK_CHECKS = 20;
/** Well within the half hour after which an idle machine is paused. */
const CLOUD_MACHINE_EXTEND_MS = 10 * 60_000;

export type CloudMachinesError =
  | ManagedRelay.ManagedRelayClientError
  | CloudMachinesRefusedError
  | ManagedRelaySessionError;

const call = Effect.fn("clientRuntime.cloudMachines.call")(function* <A>(
  registry: AtomRegistry.AtomRegistry,
  accountId: string,
  request: ManagedRelay.CloudMachinesCall<A>,
) {
  const { session, clerkToken } = yield* requireSessionForAccount(
    registry,
    accountId,
    "use-cloud-machines",
  );
  const relay = yield* ManagedRelay.resolveManagedRelayClient(
    yield* ManagedRelay.ManagedRelayClient,
    session.relayUrl,
  );
  return yield* relay.requestCloudMachines({ ...request, clerkToken });
});

/** A server without cloud machines knows none of their addresses. */
const readOptions = (registry: AtomRegistry.AtomRegistry, accountId: string) =>
  call(registry, accountId, {
    method: "GET",
    path: "/v1/machine-options",
    schema: CloudMachineOptions,
  }).pipe(
    Effect.catchTags({
      CloudMachinesRefusedError: (error) =>
        error.code === "not_found"
          ? Effect.succeed<CloudMachineOptions>({ available: false })
          : error,
    }),
  );

const readList = (registry: AtomRegistry.AtomRegistry, accountId: string) =>
  call(registry, accountId, { method: "GET", path: "/v1/machines", schema: CloudMachineList });

export interface CloudMachinesState {
  /** The newest first. Null until the first answer. */
  readonly machines: ReadonlyArray<CloudMachine> | null;
  /** Why the list may be out of date. It is asked for again until the server answers. */
  readonly error: CloudMachinesError | null;
}

export function mergeCloudMachines(
  known: ReadonlyArray<CloudMachine>,
  changed: ReadonlyArray<CloudMachine>,
): ReadonlyArray<CloudMachine> {
  if (changed.length === 0) return known;
  const byId = new Map(known.map((machine) => [machine.id, machine]));
  for (const machine of changed) {
    if (machine.state === "deleted") byId.delete(machine.id);
    else byId.set(machine.id, machine);
  }
  return [...byId.values()].sort(
    (one, other) => other.createdAt.localeCompare(one.createdAt) || other.id.localeCompare(one.id),
  );
}

/** One list for all of the account's apps: each hears of a change as it happens. */
export const followCloudMachines = (registry: AtomRegistry.AtomRegistry, accountId: string) => {
  interface Step {
    readonly state: CloudMachinesState;
    readonly cursor: number | null;
    readonly failures: number;
  }
  const first: Step = { state: { machines: null, error: null }, cursor: null, failures: 0 };
  const list = readList(registry, accountId).pipe(
    Effect.map(({ machines, cursor }) => ({ machines: mergeCloudMachines([], machines), cursor })),
  );
  const next = Effect.fnUntraced(function* ({ state, cursor, failures }: Step) {
    if (failures > 0) {
      yield* Effect.sleep(Duration.seconds(Math.min(2 ** (failures - 1), LONGEST_RETRY_SECONDS)));
    }
    if (cursor === null) return yield* list;
    const [elapsed, changes] = yield* call(registry, accountId, {
      method: "GET",
      path: `/v1/machines/changes?after=${cursor}`,
      schema: CloudMachineChanges,
      timeoutMs: CHANGES_TIMEOUT_MS,
    }).pipe(Effect.timed);
    // Some servers answer immediately even with nothing to report. Count time
    // already spent waiting so a regular long poll never pays an extra delay.
    if (changes.machines.length === 0 && (!changes.reset || changes.cursor === cursor)) {
      const remaining = MIN_EMPTY_POLL_MS - Duration.toMillis(elapsed);
      if (remaining > 0) yield* Effect.sleep(remaining);
    }
    if (changes.reset) return yield* list;
    return {
      machines: mergeCloudMachines(state.machines ?? [], changes.machines),
      cursor: changes.cursor,
    };
  });
  return Stream.unfold(first, (step) =>
    next(step).pipe(
      Effect.map(({ machines, cursor }): Step => ({
        state: { machines, error: null },
        cursor,
        failures: 0,
      })),
      Effect.catch((error) =>
        Effect.succeed<Step>({
          state: { machines: step.state.machines, error },
          cursor: step.cursor,
          failures: step.failures + 1,
        }),
      ),
      Effect.map((after) => [after.state, after] as const),
    ),
  );
};

/**
 * Waits until the environment of a new machine is linked. A connection made before that is
 * refused as not linked, which is final for any other environment and so is not tried again.
 */
export const waitForCloudMachineLink = Effect.fn("clientRuntime.cloudMachines.waitForLink")(
  function* (registry: AtomRegistry.AtomRegistry, accountId: string, environmentId: EnvironmentId) {
    const { session, clerkToken } = yield* requireSessionForAccount(
      registry,
      accountId,
      "use-cloud-machines",
    );
    const relay = yield* ManagedRelay.resolveManagedRelayClient(
      yield* ManagedRelay.ManagedRelayClient,
      session.relayUrl,
    );
    for (let check = 0; check < LINK_CHECKS; check++) {
      if (check > 0) yield* Effect.sleep(Duration.seconds(1));
      const linked = yield* relay.listEnvironments({ clerkToken });
      if (linked.some((environment) => environment.environmentId === environmentId)) {
        const current = yield* requireSessionForAccount(registry, accountId, "use-cloud-machines");
        if (current.session !== session) break;
        return { relayUrl: session.relayUrl };
      }
    }
    return yield* new CloudMachinesRefusedError({ code: "not_linked_yet", work: [] });
  },
);

/** Hosted Connect does not serve the optional cloud machines API. */
export const cloudMachineAccountsAtom = Atom.make((get) =>
  get(managedRelaySessionsAtom).flatMap(({ accountId, relayUrl }) =>
    relayUrl === undefined ? [] : [{ accountId, server: new URL(relayUrl).host }],
  ),
);

const machineKey = ({ accountId, machineId }: CloudMachineTarget) =>
  JSON.stringify([accountId, machineId]);

export interface CloudMachineChange extends CloudMachineTarget {
  /** What the person was told, and wants all the same. */
  readonly confirmed?: ReadonlyArray<"busy" | "unsaved_work">;
  /** The version they saw when they were told. A newer one is refused with `changed`. */
  readonly version?: number;
}

export interface CloudMachineSetupAnswer extends CloudMachineTarget {
  /** As it was shown. Another one is refused with `changed`. */
  readonly command: string;
  readonly run: boolean;
  /** Also for this person's next machines with this repository and command. */
  readonly remember?: boolean;
}

/** What an admin changes for the whole team. A key goes to the server, and never comes back. */
export type CloudMachineTeamChange =
  | { readonly what: "settings"; readonly payload: CloudMachineSettingsRequest }
  | {
      readonly what: "provider";
      readonly payload: { readonly driver: string; readonly key?: string };
    }
  | {
      readonly what: "github";
      readonly payload: {
        readonly clientId: string;
        readonly privateKey: string;
        readonly write: boolean;
      };
    }
  | { readonly what: "ai"; readonly name: string; readonly payload: { readonly key: string } }
  | { readonly what: "provider" | "github"; readonly payload: null }
  | { readonly what: "ai"; readonly name: string; readonly payload: null };

const teamPath = (change: CloudMachineTeamChange): string => {
  switch (change.what) {
    case "settings":
      return "/v1/machine-settings";
    case "provider":
      return "/v1/machine-provider";
    case "github":
      return "/v1/machine-github";
    case "ai":
      return `/v1/machine-ai-keys/${encodeURIComponent(change.name)}`;
  }
};

type CloudMachineAction = "pause" | "resume" | "extend" | "delete";

const change =
  (action: CloudMachineAction) =>
  (input: CloudMachineChange, registry: AtomRegistry.AtomRegistry) => {
    const query = new URLSearchParams();
    if (input.version !== undefined) query.set("version", String(input.version));
    if (input.confirmed?.length) query.set("confirm", input.confirmed.join(","));
    const target = `/v1/machines/${encodeURIComponent(input.machineId)}`;
    const path = action === "delete" ? target : `${target}/${action}`;
    return call(registry, input.accountId, {
      method: action === "delete" ? "DELETE" : "POST",
      path: query.size === 0 ? path : `${path}?${query}`,
      schema: CloudMachineSchema,
      timeoutMs: CHANGE_TIMEOUT_MS,
    });
  };

/** The person's cloud machines on their server, and what they can do with them. */
export function createCloudMachinesManager<R, E>(
  runtime: Atom.AtomRuntime<ManagedRelay.ManagedRelayClient | R, E>,
  scheduler?: AtomCommandScheduler,
) {
  const command = (action: CloudMachineAction) =>
    createRuntimeCommand(runtime, {
      label: `cloud-machines:${action}`,
      ...(scheduler === undefined ? {} : { scheduler }),
      concurrency: { mode: "serial", key: machineKey },
      execute: change(action),
    });
  const optionsAtom = Atom.family((accountId: string) =>
    runtime
      .atom((get) => readOptions(get.registry, accountId))
      .pipe(
        Atom.swr({ staleTime: OPTIONS_STALE_MS, revalidateOnMount: true }),
        Atom.withLabel(`cloud-machines:options:${accountId}`),
      ),
  );
  /** Only for an admin. Anyone else is refused. */
  const teamAtom = Atom.family((accountId: string) =>
    runtime
      .atom((get) =>
        call(get.registry, accountId, {
          method: "GET",
          path: "/v1/machine-settings",
          schema: CloudMachineTeam,
        }),
      )
      .pipe(Atom.withLabel(`cloud-machines:team:${accountId}`)),
  );
  return {
    optionsAtom,
    teamAtom,
    changeTeam: createRuntimeCommand(runtime, {
      label: "cloud-machines:change-team",
      ...(scheduler === undefined ? {} : { scheduler }),
      concurrency: {
        mode: "serial",
        key: (input: { readonly accountId: string }) => input.accountId,
      },
      execute: (
        {
          accountId,
          change,
        }: { readonly accountId: string; readonly change: CloudMachineTeamChange },
        registry,
      ) =>
        call(registry, accountId, {
          method: change.payload === null ? "DELETE" : "PUT",
          path: teamPath(change),
          ...(change.payload === null ? {} : { payload: change.payload }),
          schema: Schema.Unknown,
          timeoutMs: CHANGE_TIMEOUT_MS,
        }).pipe(
          // Also after a refusal, which often means that someone else changed something.
          Effect.ensuring(
            Effect.sync(() => {
              registry.refresh(teamAtom(accountId));
              registry.refresh(optionsAtom(accountId));
            }),
          ),
        ),
    }),
    /** Asks the server for as long as something reads it. */
    machinesAtom: Atom.family((accountId: string) =>
      runtime
        .atom((get) => followCloudMachines(get.registry, accountId))
        .pipe(Atom.withLabel(`cloud-machines:list:${accountId}`)),
    ),
    start: createRuntimeCommand(runtime, {
      label: "cloud-machines:start",
      ...(scheduler === undefined ? {} : { scheduler }),
      execute: (
        { accountId, ...payload }: CloudMachineStartRequest & { readonly accountId: string },
        registry,
      ) =>
        call(registry, accountId, {
          method: "POST",
          path: "/v1/machines",
          payload,
          schema: CloudMachineSchema,
        }),
    }),
    /** Before a machine is opened. */
    waitForLink: createRuntimeCommand(runtime, {
      label: "cloud-machines:wait-for-link",
      ...(scheduler === undefined ? {} : { scheduler }),
      execute: (
        input: { readonly accountId: string; readonly environmentId: EnvironmentId },
        registry,
      ) => waitForCloudMachineLink(registry, input.accountId, input.environmentId),
    }),
    /** The provider's inputs for a size, as they are after these values. */
    size: createRuntimeCommand(runtime, {
      label: "cloud-machines:size",
      ...(scheduler === undefined ? {} : { scheduler }),
      execute: (
        {
          accountId,
          ...payload
        }: {
          readonly accountId: string;
          readonly values: CloudMachineSizeValues;
          /** Only an admin can ask about another image than the team's. */
          readonly image?: { readonly kind: string; readonly ref: string };
        },
        registry,
      ) =>
        call(registry, accountId, {
          method: "POST",
          path: "/v1/machine-size",
          payload,
          schema: CloudMachineSizing,
        }),
    }),
    /** The person's answer to what a repository wants to run, for the command that they saw. */
    answerSetup: createRuntimeCommand(runtime, {
      label: "cloud-machines:setup",
      ...(scheduler === undefined ? {} : { scheduler }),
      concurrency: { mode: "serial", key: machineKey },
      execute: ({ accountId, machineId, ...payload }: CloudMachineSetupAnswer, registry) =>
        call(registry, accountId, {
          method: "POST",
          path: `/v1/machines/${encodeURIComponent(machineId)}/setup`,
          payload,
          schema: CloudMachineSchema,
        }),
    }),
    pause: command("pause"),
    resume: command("resume"),
    /** Someone uses the machine although no agent works, so it must not be paused as idle. */
    extend: command("extend"),
    remove: command("delete"),
  };
}

/**
 * A machine on which no agent works is paused as idle, also under someone who reads or types
 * there. Tell this of every use, and it tells the server once in a while.
 */
export function createCloudMachineKeeper(options: {
  readonly extend: (target: CloudMachineTarget) => Promise<unknown>;
  readonly now: () => number;
}): (target: CloudMachineTarget) => void {
  const told = new Map<string, number>();
  return (target) => {
    const key = machineKey(target);
    const now = options.now();
    if (now - (told.get(key) ?? Number.NEGATIVE_INFINITY) < CLOUD_MACHINE_EXTEND_MS) return;
    told.set(key, now);
    void options.extend(target);
  };
}
