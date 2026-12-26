// oxlint-disable effecttsgo/node-builtin-import -- a few lines in a file, read and written from inside a connection attempt, where no Effect runs.
// What this app shows a T3 Connect server that has no place left at a machine: that the machine it
// asks for let some app in before. It says nothing about which, and opens nothing. The protocol is
// agentuplink's (docs/sealed-crowds.md there).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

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

/**
 * They outlast the app, because one that starts in the middle of an attack has no other way in. An
 * app without them still works, so a file that cannot be used is no error.
 */
export class SealedTicketsFile {
  readonly #path: string;
  readonly #machines = new Map<string, string[]>();

  constructor(path: string) {
    this.#path = path;
    try {
      const kept: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
      if (typeof kept !== "object" || kept === null) return;
      for (const [machine, tickets] of Object.entries(kept)) {
        this.#machines.set(machine, readTickets(tickets));
      }
    } catch {
      // None yet.
    }
  }

  of(machine: string): SealedTickets {
    return {
      take: () => {
        const ticket = this.#machines.get(machine)?.shift();
        // First, so that not even an app that ends here shows one twice.
        if (ticket !== undefined) this.#save();
        return ticket;
      },
      put: (tickets) => {
        if (tickets.length === 0) return;
        // Older ones may be worth nothing: they all are once the machine removes an app.
        const all = [...tickets, ...(this.#machines.get(machine) ?? [])];
        this.#machines.set(machine, all.slice(0, MOST));
        this.#save();
      },
    };
  }

  forget(machine: string) {
    if (this.#machines.delete(machine)) this.#save();
  }

  #save() {
    const written = `${this.#path}.${process.pid}.new`;
    try {
      NodeFS.mkdirSync(NodePath.dirname(this.#path), { recursive: true });
      NodeFS.writeFileSync(written, JSON.stringify(Object.fromEntries(this.#machines)), {
        mode: 0o600,
      });
      NodeFS.renameSync(written, this.#path);
    } catch {
      // They are still in memory.
    }
  }
}
