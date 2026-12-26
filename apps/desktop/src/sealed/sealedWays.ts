// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- races of sockets, below where Effect begins.
// The ways to one machine: its own addresses, such as the one it has at home, and the T3 Connect
// server that finds it from anywhere. All of them end at the machine's key, so none is trusted
// more than another. A direct one is only faster.
import * as NodeOS from "node:os";

import {
  openDirectConnection,
  openSealedConnection,
  SealedConnectionError,
  type SealedConnection,
  type SealedConnectionOptions,
} from "./sealedConnection.ts";

/** A machine on the same network has answered by then. */
const HEAD_START_MS = 250;
/** An address of another network may swallow what is sent there. */
const DIRECT_TIMEOUT_MS = 4_000;
const LOOK_AT_NETWORK_MS = 2_000;

export interface Way {
  readonly connection: SealedConnection;
  readonly direct: boolean;
}

/** The first of the machine's own addresses that proves its key. The others are given up. */
export async function openDirectWay(
  options: SealedConnectionOptions,
  addresses: readonly string[],
): Promise<Way> {
  if (addresses.length === 0) throw new SealedConnectionError("unreachable");
  const others = new AbortController();
  const timer = setTimeout(() => others.abort(), DIRECT_TIMEOUT_MS);
  let won: SealedConnection | undefined;
  try {
    won = await Promise.any(
      addresses.map(async (address) => {
        const connection = await openDirectConnection(options, address, others.signal);
        if (won !== undefined) connection.http.destroy();
        return (won ??= connection);
      }),
    );
    return { connection: won, direct: true };
  } catch (error) {
    // Another machine can have the address on this network, and then it has another key. That says
    // nothing about ours, unlike a server that finds it by its name.
    throw new SealedConnectionError("unreachable", error);
  } finally {
    clearTimeout(timer);
    others.abort();
  }
}

/**
 * The best way that works now. The server's starts a moment later, so that a machine on the same
 * network is reached without it. Where that one comes first all the same, a direct one that opens
 * after it is handed to `onBetter`. With `serverFirst` a direct one is only for when the server's
 * does not open.
 */
export function openBestWay(
  options: SealedConnectionOptions,
  addresses: readonly string[],
  onBetter: (way: Way) => void,
  serverFirst = false,
): Promise<Way> {
  if (options.machine.hostname === "") return openDirectWay(options, addresses);
  if (serverFirst) {
    return openSealedConnection(options).then(
      (connection) => ({ connection, direct: false }),
      (error: unknown) =>
        openDirectWay(options, addresses).catch(() => {
          throw error;
        }),
    );
  }
  return new Promise((resolve, reject) => {
    let opened = false;
    const take = (way: Way) => {
      if (!opened) {
        opened = true;
        resolve(way);
      } else if (way.direct) onBetter(way);
      else way.connection.http.destroy();
    };
    let started = false;
    const throughServer = () => {
      if (started || opened) return;
      started = true;
      clearTimeout(headStart);
      openSealedConnection(options).then(
        (connection) => take({ connection, direct: false }),
        // It says more than the others do: the server finds the machine wherever it is.
        (error: unknown) => direct.then(undefined, () => reject(error)),
      );
    };
    const headStart = setTimeout(throughServer, HEAD_START_MS);
    const direct = openDirectWay(options, addresses);
    direct.then(take, throughServer);
  });
}

const addressesHere = () =>
  Object.values(NodeOS.networkInterfaces())
    .flatMap((all) => all ?? [])
    .filter(({ internal }) => !internal)
    .map(({ address }) => address)
    .toSorted()
    .join(" ");

/**
 * Calls `onChange` once this computer has other addresses than before, or has slept. What is open
 * then may be dead without a word. Returns how to stop.
 */
export function watchNetwork(onChange: () => void): () => void {
  let here = addressesHere();
  let looked = Date.now();
  const timer = setInterval(() => {
    const [now, there] = [Date.now(), addressesHere()];
    const slept = now - looked > LOOK_AT_NETWORK_MS * 3;
    looked = now;
    if (!slept && there === here) return;
    here = there;
    onChange();
  }, LOOK_AT_NETWORK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
