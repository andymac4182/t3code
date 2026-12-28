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
  directOnly = false,
): KnownAddresses => {
  // A fresh link may be the only way back. After the welcome, the machine's answer wins again.
  let useLink = withInvite && fromLink.length > 0;
  const get = () => {
    const saved = lists.get(machine);
    return useLink || saved === undefined || (directOnly && saved.length === 0) ? fromLink : saved;
  };
  return {
    get,
    put: (addresses) => {
      useLink = false;
      // A direct-only link has no relay to fall back to when a welcome carries no hints.
      const next = directOnly && addresses.length === 0 ? fromLink : addresses;
      if ((lists.get(machine) ?? fromLink).join() === next.join()) return false;
      lists.set(machine, [...next]);
      return true;
    },
  };
};
