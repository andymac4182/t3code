import { useAtomValue } from "@effect/atom-react";
import { createCloudMachinesManager, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import type { AvailableCloudMachineOptions } from "@t3tools/contracts/cloudMachines";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { managedRelayAtomRuntime } from "../cloud/managedRelayState";
import { usesClerk } from "../cloud/publicConfig";

export const cloudMachines = createCloudMachinesManager(managedRelayAtomRuntime);

const NO_OPTIONS = Atom.make(AsyncResult.success({ available: false } as const)).pipe(
  Atom.keepAlive,
);

/** Null unless the account's server has cloud machines and an admin has set them up. */
export function useCloudMachines(): {
  readonly accountId: string;
  readonly options: AvailableCloudMachineOptions;
} | null {
  const session = useAtomValue(managedRelaySessionAtom);
  // T3's own server has none, so it is not asked.
  const accountId = usesClerk ? null : (session?.accountId ?? null);
  const options = AsyncResult.getOrElse(
    useAtomValue(accountId === null ? NO_OPTIONS : cloudMachines.optionsAtom(accountId)),
    () => null,
  );
  return accountId !== null && options?.available === true ? { accountId, options } : null;
}
