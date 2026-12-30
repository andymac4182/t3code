// Where machines take connections themselves, as each said over a connection that proved its key.
// The link that added a machine names its first ones.
import { readDirectAddresses } from "@t3tools/shared/remote";

import type { MachineLists } from "./machineLists.ts";

/** The addresses of one machine. */
export interface KnownAddresses {
  readonly get: () => readonly string[];
  /** The other legacy list, if one lane fails while its sibling still works. */
  readonly alternative?: () => readonly string[];
  /** Whether they are others than before. */
  readonly put: (addresses: readonly string[]) => boolean;
}

type KeptAddresses =
  | readonly string[]
  | {
      readonly fromLink: readonly string[];
      readonly direct: readonly string[];
      readonly registrationId?: string;
    };

export const readKeptAddresses = (kept: unknown): KeptAddresses => {
  if (typeof kept === "object" && kept !== null && "fromLink" in kept && "direct" in kept) {
    const fromLink = readDirectAddresses(kept.fromLink);
    const direct = readDirectAddresses(kept.direct);
    if (!fromLink || !direct) return [];
    if (!("registrationId" in kept)) return { fromLink, direct };
    return typeof kept.registrationId === "string"
      ? { fromLink, direct, registrationId: kept.registrationId }
      : [];
  }
  return readDirectAddresses(kept) ?? [];
};

export const addressesOf = (
  lists: MachineLists<KeptAddresses>,
  machine: string,
  link: readonly string[] = [],
  withInvite = false,
  directOnly = false,
  registrationId?: () => string | undefined,
): KnownAddresses & { readonly fallback?: () => boolean } => {
  const fromLink = directOnly ? (readDirectAddresses(link) ?? []) : link;
  const legacy =
    directOnly && !withInvite && registrationId?.() === undefined ? lists.get(machine) : undefined;
  // Each list has its own limit. Exhaust the old learned list before trying unused link addresses.
  const learned = legacy && !("fromLink" in legacy) ? [...new Set(legacy)] : [];
  const unused =
    learned.length > 0
      ? [...new Set(fromLink)].filter((address) => !learned.includes(address))
      : [];
  let alternate = false;
  // A fresh link may be the only way back. After the welcome, the machine's answer wins again.
  let useLink = withInvite && (directOnly || fromLink.length > 0);
  const get = () => {
    const saved = lists.get(machine);
    if (useLink || saved === undefined) return fromLink;
    // The catalog commits before this best-effort file. A previous link's hints can outlive it.
    if ("fromLink" in saved) {
      return saved.registrationId === registrationId?.() &&
        saved.fromLink.join() === fromLink.join() &&
        saved.direct.length > 0
        ? saved.direct
        : fromLink;
    }
    if (!directOnly) return saved;
    if (saved !== legacy || learned.length === 0 || registrationId?.() !== undefined)
      return fromLink;
    return alternate ? unused : learned;
  };
  const alternative = () => {
    if (lists.get(machine) !== legacy || registrationId?.() !== undefined) return [];
    return alternate ? learned : unused;
  };
  const fallback = () => {
    if (alternative().length === 0) return false;
    alternate = !alternate;
    return true;
  };
  return {
    get,
    ...(unused.length > 0 ? { fallback, alternative } : {}),
    put: (addresses) => {
      const replace = directOnly && useLink;
      useLink = false;
      const previous = get();
      // A direct-only link has no relay to fall back to when a welcome carries no hints.
      const retained = replace ? fromLink : previous;
      const next = directOnly && addresses.length === 0 ? retained : addresses;
      const changed = previous.join() !== next.join();
      if (changed || replace) {
        const id = registrationId?.();
        lists.set(
          machine,
          directOnly
            ? { fromLink, direct: next, ...(id === undefined ? {} : { registrationId: id }) }
            : next,
        );
      }
      return changed;
    },
  };
};
