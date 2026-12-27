import * as NodeOS from "node:os";

/** More than a computer has, and as many as a machine reads. */
const MOST_ADDRESSES = 32;

/** What this computer is called on its networks. */
export const addressesHere = (): string[] =>
  Object.values(NodeOS.networkInterfaces())
    .flatMap((all) => all ?? [])
    .filter(({ internal }) => !internal)
    .map(({ address }) => address)
    .toSorted()
    .slice(0, MOST_ADDRESSES);

/** The same after it went away and came back, and another one on most other networks. */
export const networkHere = (): string => addressesHere().join(" ");
