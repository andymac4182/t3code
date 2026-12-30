import { useAtomValue } from "@effect/atom-react";
import { createCloudMachinesManager } from "@t3tools/client-runtime/relay";
import type { AvailableCloudMachineOptions } from "@t3tools/contracts/cloudMachines";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { managedRelayAtomRuntime } from "../features/cloud/managedRelayState";

export const cloudMachines = createCloudMachinesManager(managedRelayAtomRuntime);

/** Null unless the account's server has cloud machines and an admin has set them up. */
export function useCloudMachines(accountId: string): {
  readonly accountId: string;
  readonly options: AvailableCloudMachineOptions;
} | null {
  const options = AsyncResult.getOrElse(
    useAtomValue(cloudMachines.optionsAtom(accountId)),
    () => null,
  );
  return options?.available === true ? { accountId, options } : null;
}
