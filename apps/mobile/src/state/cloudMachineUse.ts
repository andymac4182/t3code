import { createCloudMachineKeeper, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { appAtomRegistry } from "./atom-registry";
import { cloudMachines } from "./cloudMachines";
import { relayEnvironmentDiscovery } from "./relay";

const keep = createCloudMachineKeeper({
  now: () => performance.now(),
  extend: async (machineId) => {
    const accountId = appAtomRegistry.get(managedRelaySessionAtom)?.accountId;
    if (accountId === undefined) return;
    await runAtomCommand(
      appAtomRegistry,
      cloudMachines.extend,
      { accountId, machineId },
      { reportFailure: false },
    );
  },
});

/** Someone reads or types here: a cloud machine without an agent at work stays awake for them. */
export function noteEnvironmentUse(environmentId: EnvironmentId): void {
  const machineId = appAtomRegistry
    .get(relayEnvironmentDiscovery.stateValueAtom)
    .cloudMachines.get(environmentId);
  if (machineId !== undefined) keep(machineId);
}
