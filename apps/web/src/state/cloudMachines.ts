import {
  cloudMachineAccountsAtom,
  createCloudMachinesManager,
} from "@t3tools/client-runtime/relay";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { managedRelayAtomRuntime } from "../cloud/managedRelayState";

export const cloudMachines = createCloudMachinesManager(managedRelayAtomRuntime);

/** Each search target belongs to the first server that actually renders that section. */
export const cloudMachineSettingsAtom = Atom.make((get) => {
  const servers = get(cloudMachineAccountsAtom).flatMap((account) => {
    const options = AsyncResult.getOrElse(
      get(cloudMachines.optionsAtom(account.accountId)),
      () => null,
    );
    if (options === null || (!options.available && !options.isAdmin)) return [];
    return [
      {
        ...account,
        options: options.available ? options : null,
        isAdmin: options.isAdmin === true,
      },
    ];
  });
  return {
    servers,
    firstAvailable: servers.find(({ options }) => options !== null)?.accountId,
    firstAdmin: servers.find(({ isAdmin }) => isAdmin)?.accountId,
  };
});
