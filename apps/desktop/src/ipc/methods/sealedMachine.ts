import {
  OpenSealedMachineInputSchema,
  OpenSealedMachineResultSchema,
  SealedMachineSchema,
} from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as SealedMachines from "../../sealed/SealedMachines.ts";

export const openSealedMachine = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_SEALED_MACHINE_CHANNEL,
  payload: OpenSealedMachineInputSchema,
  result: OpenSealedMachineResultSchema,
  handler: Effect.fn("desktop.ipc.sealedMachine.open")(function* (input) {
    const machines = yield* SealedMachines.SealedMachines;
    return yield* machines.open(input);
  }),
});

export const closeSealedMachine = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOSE_SEALED_MACHINE_CHANNEL,
  payload: SealedMachineSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.sealedMachine.close")(function* (machine) {
    const machines = yield* SealedMachines.SealedMachines;
    yield* machines.close(machine);
  }),
});
