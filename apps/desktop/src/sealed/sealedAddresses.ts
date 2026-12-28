// Where machines take connections themselves, as each said over a connection that proved its key.
// The link that added a machine names its first ones.
import { readDirectAddresses } from "@t3tools/shared/remote";

import type { MachineLists } from "./machineLists.ts";

/** The addresses of one machine. */
export interface KnownAddresses {
  readonly get: () => readonly string[];
  /** Whether they are others than before. */
  readonly put: (addresses: readonly string[]) => boolean;
}

export const readKeptAddresses = (kept: unknown): string[] => readDirectAddresses(kept) ?? [];

export const addressesOf = (
  lists: MachineLists,
  machine: string,
  fromLink: readonly string[] = [],
  withInvite = false,
): KnownAddresses => {
  // A fresh link may be the only way back. After the welcome, the machine's answer wins again.
  let useLink = withInvite && fromLink.length > 0;
  const get = () => (useLink ? fromLink : (lists.get(machine) ?? fromLink));
  return {
    get,
    put: (addresses) => {
      useLink = false;
      if (get().join() === addresses.join()) return false;
      lists.set(machine, [...addresses]);
      return true;
    },
  };
};
