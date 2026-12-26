// What this app shows a T3 Connect server that has no place left at a machine: that the machine it
// asks for let some app in before. It says nothing about which, and opens nothing. The protocol is
// agentuplink's (docs/sealed-crowds.md there).
import type { MachineLists } from "./machineLists.ts";

/** A machine gives eight with each connection. */
const MOST = 16;
const TICKET = /^[\w-]{22}$/;

/** The tickets of one machine. */
export interface SealedTickets {
  /** The newest, for one use. */
  readonly take: () => string | undefined;
  readonly put: (tickets: readonly string[]) => void;
}

/** The first half of a link's secret is a ticket as well. */
export const ticketOfLink = (secret: string): string =>
  Buffer.from(secret, "base64url").subarray(0, 16).toString("base64url");

/** What a machine said, without anything that is no ticket. */
export const readTickets = (said: unknown): string[] =>
  Array.isArray(said)
    ? said
        .filter((one): one is string => typeof one === "string" && TICKET.test(one))
        .slice(0, MOST)
    : [];

/** They outlast the app, because one that starts in the middle of an attack has no other way in. */
export const ticketsOf = (lists: MachineLists, machine: string): SealedTickets => ({
  take: () => {
    const [ticket, ...left] = lists.get(machine) ?? [];
    // First, so that not even an app that ends here shows one twice.
    if (ticket !== undefined) lists.set(machine, left);
    return ticket;
  },
  put: (tickets) => {
    if (tickets.length === 0) return;
    // Older ones may be worth nothing: they all are once the machine removes an app.
    lists.set(machine, [...tickets, ...(lists.get(machine) ?? [])].slice(0, MOST));
  },
});
