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
  readonly gateway: Promise<SealedGateway>;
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
  const machines = new Map<string, OpenMachine>();
  // A machine may let this app in and the answer get lost. The same link then works again, but
  // only for the same key.
  const keysOfLinks = new Map<string, string>();
  const id = ({ hostname, key }: OpenSealedMachineInput["machine"]) => `${hostname}/${key}`;

  const stop = (open: OpenMachine | undefined) =>
    open?.gateway.then(
      (gateway) => gateway.close(),
      () => undefined,
    );

  const open = async (
    input: OpenSealedMachineInput,
    onFailure: (error: unknown) => void,
  ): Promise<OpenSealedMachineResult> => {
    const { machine, inviteSecret } = input;
    const appKey = input.appKey ?? keysOfLinks.get(input.inviteSecret ?? "") ?? generateAppKey();
    if (inviteSecret !== undefined) keysOfLinks.set(inviteSecret, appKey);
    const current = machines.get(id(machine));
    let opening = current;
    // A new link needs its own welcome even when it admits the same app key.
    if (
      opening === undefined ||
      opening.appKey !== appKey ||
      (inviteSecret !== undefined && opening.inviteSecret !== inviteSecret)
    ) {
      opening = {
        appKey,
        inviteSecret,
        gateway: openSealedGateway({
          machine,
          appKey,
          tickets: ticketsOf(tickets, id(machine)),
          addresses: addressesOf(
            addresses,
            id(machine),
            machine.direct,
            inviteSecret !== undefined,
          ),
          ...(inviteSecret === undefined
            ? {}
            : { invite: { secret: inviteSecret, name: deviceName } }),
        }),
      };
      // A link that turns out to be used must not cut off the connection that works. Reopening
      // with a saved key keeps its address, so that one is listed at once.
      if (inviteSecret === undefined) {
        machines.set(id(machine), opening);
        void stop(current);
      }
    }
    try {
      const gateway = await opening.gateway;
      await gateway.open();
      if (inviteSecret !== undefined) {
        const replaced = machines.get(id(machine));
        if (replaced !== opening) void stop(replaced);
        machines.set(id(machine), opening);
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
      if (inviteSecret !== undefined && opening !== current) void stop(opening);
      return {
        type: "failed",
        failure: error instanceof SealedConnectionError ? error.failure : "unreachable",
      };
    }
  };

  yield* Effect.addFinalizer(() =>
    Effect.forEach(machines.values(), (machine) => Effect.promise(async () => stop(machine)), {
      concurrency: "unbounded",
      discard: true,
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
        void stop(machines.get(id(machine)));
        machines.delete(id(machine));
        tickets.forget(id(machine));
        addresses.forget(id(machine));
      }),
    ),
  });
});

export const layer = Layer.effect(SealedMachines, make);
