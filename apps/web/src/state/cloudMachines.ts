import { useAtomValue } from "@effect/atom-react";
import { createCloudMachinesManager, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import type {
  AvailableCloudMachineOptions,
  CloudMachineOptions,
} from "@t3tools/contracts/cloudMachines";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { managedRelayAtomRuntime } from "../cloud/managedRelayState";
import { usesClerk } from "../cloud/publicConfig";

export const cloudMachines = createCloudMachinesManager(managedRelayAtomRuntime);

const NO_OPTIONS = Atom.make(AsyncResult.success<CloudMachineOptions>({ available: false })).pipe(
  Atom.keepAlive,
);

/** Null unless the account's server has cloud machines, and there is something to see of them. */
export function useCloudMachines(): {
  readonly accountId: string;
  /** Null until an admin has set them up. */
  readonly options: AvailableCloudMachineOptions | null;
  readonly isAdmin: boolean;
} | null {
  const session = useAtomValue(managedRelaySessionAtom);
  // T3's own server has none, so it is not asked.
  const accountId = usesClerk ? null : (session?.accountId ?? null);
  const options = AsyncResult.getOrElse(
    useAtomValue(accountId === null ? NO_OPTIONS : cloudMachines.optionsAtom(accountId)),
    () => null,
  );
  if (accountId === null || options === null) return null;
  const isAdmin = options.isAdmin === true;
  return options.available || isAdmin
    ? { accountId, options: options.available ? options : null, isAdmin }
    : null;
}
