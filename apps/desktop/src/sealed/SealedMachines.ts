import type { ConnectionCatalogDocument } from "@t3tools/client-runtime/platform";
import type { OpenSealedMachineInput, OpenSealedMachineResult } from "@t3tools/contracts/ipc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { generateAppKey, SealedConnectionError } from "./sealedConnection.ts";
import { openSealedGateway, type SealedGateway } from "./sealedGateway.ts";
import { MachineLists } from "./machineLists.ts";
import { addressesOf, readKeptAddresses } from "./sealedAddresses.ts";
import { readTickets, ticketsOf } from "./sealedTickets.ts";

interface OpenMachine {
  readonly appKey: string;
  readonly inviteSecret: string | undefined;
  readonly owner: AbortSignal | undefined;
  readonly ready: Promise<SealedGateway>;
  readonly activate: () => void;
  readonly close: (failure?: unknown) => void;
}

interface Registration {
  readonly appKey: string;
  readonly registrationId: string | undefined;
  readonly direct: readonly string[] | undefined;
  readonly bearerToken: string | undefined;
  readonly enabled: boolean;
}

// A signed token can rotate while an invite with the saved key is still exchanging its code.
const registrationChanged = (previous: Registration, next: Registration) =>
  previous.appKey !== next.appKey ||
  previous.registrationId !== next.registrationId ||
  (next.registrationId === undefined &&
    (previous.bearerToken !== next.bearerToken || !Equal.equals(previous.direct, next.direct)));

interface Machine {
  current: OpenMachine | undefined;
  pending: OpenMachine | undefined;
  link: OpenMachine | undefined;
  readonly keysOfLinks: Map<string, string>;
}

// A saved gateway can have several waiters. Only its admission may try the other list once.
function withLegacyFallback(gateway: SealedGateway, switchList: () => boolean): SealedGateway {
  let pending: Promise<unknown> | undefined;
  const fallback = () => {
    if (!switchList()) return false;
    gateway.addressesChanged?.();
    return true;
  };
  const open = async () => {
    try {
      return await gateway.open();
    } catch (error) {
      if (
        !(error instanceof SealedConnectionError) ||
        error.failure !== "unreachable" ||
        !fallback()
      )
        throw error;
    }
    try {
      return await gateway.open();
    } catch (error) {
      fallback();
      throw error;
    }
  };
  return {
    ...gateway,
    open: () =>
      (pending ??= open().finally(() => {
        pending = undefined;
      })),
  };
}

/** A saved gateway survives renderer reloads. A pairing link owns a second one until it is saved. */
export class SealedMachines extends Context.Service<
  SealedMachines,
  {
    readonly open: (
      input: OpenSealedMachineInput,
      owner?: AbortSignal,
    ) => Effect.Effect<OpenSealedMachineResult>;
    readonly close: (
      machine: OpenSealedMachineInput["machine"],
      owner?: AbortSignal,
    ) => Effect.Effect<void>;
    readonly reconcile: (
      catalog: ConnectionCatalogDocument,
      initial?: boolean,
      owner?: AbortSignal,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/sealed/SealedMachines") {}

const make = Effect.fn("SealedMachines.make")(function* (listen: typeof openSealedGateway) {
  const deviceName = yield* HostProcess.Hostname;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const file = (name: string) => environment.path.join(environment.stateDir, name);
  const tickets = new MachineLists(file("sealed-tickets.json"), readTickets);
  const addresses = new MachineLists(file("sealed-addresses.json"), readKeptAddresses);
  const machines = new Map<string, Machine>();
  const id = ({ hostname, key }: OpenSealedMachineInput["machine"]) => `${hostname}/${key}`;
  let registered: Map<string, Registration> | undefined;
  let stopped = false;

  const start = (
    state: Machine,
    { machine: requested, inviteSecret }: OpenSealedMachineInput,
    appKey: string,
    owner: AbortSignal | undefined,
  ) => {
    const key = id(requested);
    const kept = ticketsOf(tickets, key);
    const slot = inviteSecret === undefined ? "pending" : "link";
    const directOnly = requested.hostname === "";
    // An old renderer can still know the saved app key after the link's addresses change.
    const saved = directOnly && slot === "pending" ? registered?.get(key)?.direct : undefined;
    const machine = saved === undefined ? requested : { ...requested, direct: saved };
    const known = addressesOf(
      addresses,
      key,
      machine.direct,
      slot === "link",
      directOnly,
      () => registered?.get(key)?.registrationId,
    );
    const { alternative, fallback } = known;
    const ready = Promise.withResolvers<SealedGateway>();
    let gateway: SealedGateway | undefined;
    let closed = false;
    let welcomed = false;
    // Either lane can report a welcome before open resolves. Only a saved gateway may publish it.
    let received: string[] = [];
    let direct = directOnly && slot === "link" ? known.get() : undefined;
    const abandon = () => opening.close();
    const opening: OpenMachine = {
      appKey,
      inviteSecret,
      owner,
      ready: ready.promise,
      activate: () => {
        if (closed || !welcomed || state[slot] !== opening) return;
        owner?.removeEventListener("abort", abandon);
        state.current?.close();
        state[slot] = undefined;
        state.current = opening;
        kept.put(received);
        received = [];
        if (direct !== undefined) known.put(direct);
        direct = undefined;
      },
      close: (failure) => {
        if (closed) return;
        closed = true;
        owner?.removeEventListener("abort", abandon);
        if (state[slot] === opening) state[slot] = undefined;
        if (state.current === opening) {
          state.current = undefined;
          if (inviteSecret !== undefined && state.keysOfLinks.get(inviteSecret) === appKey) {
            state.keysOfLinks.delete(inviteSecret);
          }
        }
        ready.reject(failure ?? new SealedConnectionError("unreachable"));
        gateway?.close();
      },
    };
    state[slot]?.close();
    state[slot] = opening;
    owner?.addEventListener("abort", abandon, { once: true });

    const connect = async () => {
      gateway = await listen({
        machine,
        appKey,
        tickets: {
          take: () => (closed ? undefined : kept.take()),
          put: (batch) => {
            if (closed) return;
            if (state.current === opening) kept.put(batch);
            else received = readTickets([...batch, ...received]);
          },
        },
        addresses: {
          get: () => (closed ? [] : (direct ?? known.get())),
          ...(alternative
            ? { alternative: () => (closed || direct !== undefined ? [] : alternative()) }
            : {}),
          put: (next) => {
            if (closed || (directOnly && next.length === 0)) return false;
            if (state.current === opening) return known.put(next);
            const changed = (direct ?? known.get()).join() !== next.join();
            // A prewarm repeating the learned list leaves the other legacy list available.
            if (changed || fallback === undefined) direct = next;
            return changed;
          },
        },
        ...(inviteSecret === undefined
          ? {}
          : { invite: { secret: inviteSecret, name: deviceName } }),
      });
      if (closed) return gateway.close();
      if (fallback) {
        gateway = withLegacyFallback(gateway, () => !closed && direct === undefined && fallback());
      }
      await gateway.open();
      if (closed) return;
      welcomed = true;
      if (slot === "pending") opening.activate();
      ready.resolve(gateway);
    };
    void connect().catch((error) => {
      if (!closed) opening.close(error);
    });
    return opening;
  };

  const open = async (
    input: OpenSealedMachineInput,
    owner: AbortSignal | undefined,
    onFailure: (error: unknown) => void,
  ): Promise<OpenSealedMachineResult> => {
    if (stopped || owner?.aborted) return { type: "failed", failure: "unreachable" };
    const { machine, inviteSecret } = input;
    const key = id(machine);
    if (inviteSecret === undefined && registered !== undefined) {
      const saved = registered.get(key);
      if (!saved?.enabled || saved.appKey !== input.appKey) {
        return { type: "failed", failure: "unreachable" };
      }
    }
    let state = machines.get(key);
    if (state === undefined) {
      state = { current: undefined, pending: undefined, link: undefined, keysOfLinks: new Map() };
      machines.set(key, state);
    }
    // If the machine let this app in but its answer was lost, a retry needs the same key.
    const appKey =
      input.appKey ??
      (inviteSecret === undefined ? undefined : state.keysOfLinks.get(inviteSecret)) ??
      generateAppKey();
    if (inviteSecret !== undefined) state.keysOfLinks.set(inviteSecret, appKey);
    const matches = (opening: OpenMachine | undefined): opening is OpenMachine =>
      opening !== undefined &&
      opening.appKey === appKey &&
      (inviteSecret === undefined || opening.inviteSecret === inviteSecret);
    try {
      const { current } = state;
      const pending = inviteSecret === undefined ? state.pending : state.link;
      const provisionalOwner = inviteSecret === undefined ? undefined : owner;
      const selected = matches(current)
        ? current
        : matches(pending) && pending.owner === provisionalOwner
          ? pending
          : start(state, input, appKey, provisionalOwner);
      const gateway = await selected.ready;
      if (selected === current && state.current === selected) await gateway.open();
      if (state.current !== selected && state.link !== selected) {
        return { type: "failed", failure: "unreachable" };
      }
      const address = `127.0.0.1:${gateway.port}`;
      return {
        type: "open",
        httpBaseUrl: `http://${address}/`,
        wsBaseUrl: `ws://${address}/`,
        appKey,
      };
    } catch (error) {
      onFailure(error);
      return {
        type: "failed",
        failure: error instanceof SealedConnectionError ? error.failure : "unreachable",
      };
    }
  };

  const suspend = (state: Machine) => {
    state.link?.close();
    state.pending?.close();
    state.current?.close();
  };

  const forget = (key: string) => {
    const state = machines.get(key);
    if (state !== undefined) suspend(state);
    machines.delete(key);
    tickets.forget(key);
    addresses.forget(key);
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopped = true;
      for (const state of machines.values()) suspend(state);
      registered = undefined;
      machines.clear();
    }),
  );

  return SealedMachines.of({
    open: Effect.fn("SealedMachines.open")(function* (input, owner) {
      let failure: unknown;
      const result = yield* Effect.promise(() => open(input, owner, (error) => (failure = error)));
      if (result.type === "failed") {
        // Nobody can look at the server between to see what went wrong.
        yield* Effect.logWarning("No sealed connection to a machine", {
          hostname: input.machine.hostname,
          failure: result.failure,
          cause: failure instanceof Error ? failure.cause : failure,
        });
      }
      return result;
    }),
    reconcile: Effect.fn("SealedMachines.reconcile")((catalog, initial, owner) =>
      Effect.sync(() => {
        if (stopped || (initial && registered !== undefined)) return;
        const next = new Map<string, Registration>();
        for (const profile of catalog.profiles) {
          if (profile._tag !== "BearerConnectionProfile" || !profile.sealed) continue;
          const { connectionId, environmentId } = profile;
          const credential = catalog.credentials.find(
            (entry) => entry.connectionId === connectionId,
          )?.credential;
          if (credential?.sealedAppKey === undefined) continue;
          const key = id(profile.sealed);
          const enabled = !catalog.disabledEnvironmentIds.includes(environmentId);
          if (enabled || !next.has(key)) {
            next.set(key, {
              appKey: credential.sealedAppKey,
              registrationId: credential.registrationId,
              direct: profile.sealed.direct,
              bearerToken:
                credential._tag === "BearerConnectionCredential" ? credential.token : undefined,
              enabled,
            });
          }
        }
        const prior = registered;
        registered = next;
        for (const key of prior?.keys() ?? []) {
          if (!next.has(key)) forget(key);
        }
        for (const [key, saved] of next) {
          const state = machines.get(key);
          if (state === undefined) continue;
          const previous = prior?.get(key);
          const { appKey } = saved;
          const replaced = previous !== undefined && registrationChanged(previous, saved);
          if (replaced || state.pending?.appKey !== appKey) state.pending?.close();
          if (replaced || state.current?.appKey !== appKey) state.current?.close();
          if (
            !initial &&
            state.link?.appKey === appKey &&
            state.link.owner === owner &&
            (previous === undefined || replaced)
          ) {
            state.pending?.close();
            state.link.activate();
          }
          if (!saved.enabled && (previous?.enabled !== false || state.current)) suspend(state);
        }
      }),
    ),
    close: Effect.fn("SealedMachines.close")((machine, owner) =>
      Effect.sync(() => {
        const key = id(machine);
        const state = machines.get(key);
        if (owner?.aborted || (owner && state?.link && state.link.owner !== owner)) return;
        // Failed pairing closes just the provisional listener. A retry still needs its app key.
        if (state?.link) state.link.close();
        else if (!registered?.has(key)) forget(key);
      }),
    ),
  });
});

export const layerWith = (listen: typeof openSealedGateway) =>
  Layer.effect(SealedMachines, make(listen));

export const layer = layerWith(openSealedGateway);
