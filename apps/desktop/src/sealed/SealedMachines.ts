import type { OpenSealedMachineInput, OpenSealedMachineResult } from "@t3tools/contracts/ipc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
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
  readonly ready: Promise<SealedGateway>;
  readonly close: (failure?: unknown) => void;
}

interface Machine {
  current: OpenMachine | undefined;
  pending: OpenMachine | undefined;
  readonly keysOfLinks: Map<string, string>;
}

/** One loopback address per machine, kept until the app quits so that its windows can reload. */
export class SealedMachines extends Context.Service<
  SealedMachines,
  {
    readonly open: (input: OpenSealedMachineInput) => Effect.Effect<OpenSealedMachineResult>;
    readonly close: (machine: OpenSealedMachineInput["machine"]) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/sealed/SealedMachines") {}

const make = Effect.gen(function* () {
  const deviceName = yield* HostProcess.Hostname;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const file = (name: string) => environment.path.join(environment.stateDir, name);
  const tickets = new MachineLists(file("sealed-tickets.json"), readTickets);
  const addresses = new MachineLists(file("sealed-addresses.json"), readKeptAddresses);
  const machines = new Map<string, Machine>();
  const id = ({ hostname, key }: OpenSealedMachineInput["machine"]) => `${hostname}/${key}`;
  let stopped = false;

  const start = (
    state: Machine,
    { machine, inviteSecret }: OpenSealedMachineInput,
    appKey: string,
  ) => {
    const key = id(machine);
    const kept = ticketsOf(tickets, key);
    const known = addressesOf(addresses, key, machine.direct, inviteSecret !== undefined);
    const ready = Promise.withResolvers<SealedGateway>();
    let gateway: SealedGateway | undefined;
    let closed = false;
    const opening: OpenMachine = {
      appKey,
      inviteSecret,
      ready: ready.promise,
      close: (failure) => {
        closed = true;
        if (state.pending === opening) {
          state.pending = undefined;
          ready.reject(failure ?? new SealedConnectionError("unreachable"));
        }
        gateway?.close();
      },
    };
    state.pending?.close();
    state.pending = opening;

    // Either lane can report a welcome before open resolves. Only the winner may save its state.
    let received: string[] = [];
    let direct: readonly string[] | undefined;
    const connect = async () => {
      gateway = await openSealedGateway({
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
          put: (next) => {
            if (closed) return false;
            if (state.current === opening) return known.put(next);
            const changed = (direct ?? known.get()).join() !== next.join();
            direct = next;
            return changed;
          },
        },
        ...(inviteSecret === undefined
          ? {}
          : { invite: { secret: inviteSecret, name: deviceName } }),
      });
      if (closed) return gateway.close();
      await gateway.open();
      if (closed) return;
      state.current?.close();
      state.pending = undefined;
      state.current = opening;
      kept.put(received);
      received.length = 0;
      if (direct !== undefined) known.put(direct);
      direct = undefined;
      ready.resolve(gateway);
    };
    void connect().catch((error) => {
      if (!closed) opening.close(error);
    });
    return opening;
  };

  const open = async (
    input: OpenSealedMachineInput,
    onFailure: (error: unknown) => void,
  ): Promise<OpenSealedMachineResult> => {
    if (stopped) return { type: "failed", failure: "unreachable" };
    const { machine, inviteSecret } = input;
    const key = id(machine);
    let state = machines.get(key);
    if (state === undefined) {
      state = { current: undefined, pending: undefined, keysOfLinks: new Map() };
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
      const { current, pending } = state;
      const existing = matches(current) ? current : matches(pending) ? pending : undefined;
      // Reconnects from the saved registration can race the link replacing it.
      if (!existing && inviteSecret === undefined && pending?.inviteSecret !== undefined) {
        return { type: "failed", failure: "unreachable" };
      }
      const selected = existing ?? start(state, input, appKey);
      const gateway = await selected.ready;
      if (selected === current && state.current === selected) await gateway.open();
      if (state.current !== selected) return { type: "failed", failure: "unreachable" };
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

  const close = (state: Machine) => {
    state.pending?.close();
    state.current?.close();
    state.pending = undefined;
    state.current = undefined;
    state.keysOfLinks.clear();
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopped = true;
      for (const state of machines.values()) close(state);
      machines.clear();
    }),
  );

  return SealedMachines.of({
    open: Effect.fn("SealedMachines.open")(function* (input) {
      let failure: unknown;
      const result = yield* Effect.promise(() => open(input, (error) => (failure = error)));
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
    close: Effect.fn("SealedMachines.close")((machine) =>
      Effect.sync(() => {
        const key = id(machine);
        const state = machines.get(key);
        if (state !== undefined) close(state);
        machines.delete(key);
        tickets.forget(key);
        addresses.forget(key);
      }),
    ),
  });
});

export const layer = Layer.effect(SealedMachines, make);
