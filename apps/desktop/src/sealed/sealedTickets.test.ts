// oxlint-disable effecttsgo/node-builtin-import -- a directory for the file under test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";

import { MachineLists } from "./machineLists.ts";
import { readTickets, ticketOfLink, ticketsOf } from "./sealedTickets.ts";

const ticket = (n: number) => `ticket-number-${String(n).padStart(8, "0")}`;

it("shows a ticket once, also after a restart, and the newest first", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sealed-tickets-"));
  try {
    const path = NodePath.join(directory, "state", "sealed-tickets.json");
    const first = new MachineLists(path, readTickets);
    expect(ticketsOf(first, "a").take()).toBeUndefined();
    ticketsOf(first, "a").put([ticket(1), ticket(2)]);
    ticketsOf(first, "a").put([ticket(3)]);
    ticketsOf(first, "b").put(Array.from({ length: 40 }, (_, n) => ticket(100 + n)));
    expect(ticketsOf(first, "a").take()).toBe(ticket(3));

    const second = new MachineLists(path, readTickets);
    expect(ticketsOf(second, "a").take()).toBe(ticket(1));
    expect(ticketsOf(second, "a").take()).toBe(ticket(2));
    expect(ticketsOf(second, "a").take()).toBeUndefined();
    let left = 0;
    while (ticketsOf(second, "b").take() !== undefined) left++;
    expect(left).toBe(16);

    ticketsOf(second, "b").put([ticket(5)]);
    second.forget("b");
    expect(ticketsOf(new MachineLists(path, readTickets), "b").take()).toBeUndefined();

    NodeFS.writeFileSync(path, "\0\0");
    expect(ticketsOf(new MachineLists(path, readTickets), "a").take()).toBeUndefined();
  } finally {
    NodeFS.rmSync(directory, { recursive: true });
  }
});

it("takes only tickets from what a machine says", () => {
  expect(readTickets([ticket(1), 7, "short", `${ticket(2)}\r\n`, null])).toEqual([ticket(1)]);
  for (const nothing of [undefined, null, "x", {}]) expect(readTickets(nothing)).toEqual([]);
  // An invitation ticket is the first 16 bytes of the decoded secret.
  const secret = Buffer.from(Array.from({ length: 32 }, (_, n) => n)).toString("base64url");
  expect(ticketOfLink(secret)).toBe("AAECAwQFBgcICQoLDA0ODw");
});
