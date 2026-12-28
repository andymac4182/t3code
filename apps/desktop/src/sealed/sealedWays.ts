// oxlint-disable effecttsgo/global-timers -- races of sockets, below where Effect begins.
// The ways to one machine: its own addresses, such as the one it has at home, and the T3 Connect
// server that finds it from anywhere. All of them end at the machine's key, so none is trusted
// more than another. A direct one is only faster.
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

export interface DirectAddress {
  readonly address: string;
  readonly signal: AbortSignal;
  readonly current: () => boolean;
  /** Absent for a temporary listener, which never updates the fixed list. */
  readonly fixedRevision?: number;
}

export interface Way {
  readonly connection: SealedConnection;
  readonly direct: boolean;
  readonly candidate?: DirectAddress;
}

/** The first address that admits this app to HTTP/2. The others are given up. */
export async function openDirectWay(
  options: SealedConnectionOptions,
  addresses: readonly (string | DirectAddress)[],
): Promise<Way> {
  if (options.signal?.aborted || addresses.length === 0)
    throw new SealedConnectionError("unreachable");
  const others = new AbortController();
  const timer = setTimeout(() => others.abort(), DIRECT_TIMEOUT_MS);
  let won: Way | undefined;
  try {
    return await Promise.any(
      addresses.map(async (target) => {
        const candidate = typeof target === "string" ? undefined : target;
        const connection = await openDirectConnection(
          options,
          typeof target === "string" ? target : target.address,
          candidate ? AbortSignal.any([others.signal, candidate.signal]) : others.signal,
          candidate?.current,
        );
        if (won !== undefined) connection.http.destroy();
        return (won ??= {
          connection,
          direct: true,
          ...(candidate ? { candidate } : {}),
        });
      }),
    );
  } catch (error) {
    // An authenticated refusal still tells a direct-only client what happened to its invitation.
    if (error instanceof AggregateError) {
      for (const cause of error.errors) {
        if (
          cause instanceof SealedConnectionError &&
          (cause.failure === "link-invalid" || cause.failure === "not-approved")
        )
          throw cause;
      }
    }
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
  addresses: readonly string[] | (() => readonly (string | DirectAddress)[]),
  onBetter: (way: Way) => void,
  serverFirst = false,
): Promise<Way> {
  // A relay failure can take seconds. Resolve the offer only when we actually dial.
  const dial = () =>
    openDirectWay(options, typeof addresses === "function" ? addresses() : addresses);
  if (options.machine.hostname === "") return dial();
  if (serverFirst) {
    return openSealedConnection(options).then(
      (connection) => ({ connection, direct: false }),
      (error: unknown) =>
        dial().catch(() => {
          throw error;
        }),
    );
  }
  return new Promise((resolve, reject) => {
    const relay = new AbortController();
    let opened = false;
    const take = (way: Way) => {
      if (!opened) {
        opened = true;
        clearTimeout(headStart);
        if (way.direct) relay.abort();
        resolve(way);
      } else if (way.direct) onBetter(way);
      else way.connection.http.destroy();
    };
    let started = false;
    const throughServer = () => {
      if (started || opened) return;
      started = true;
      clearTimeout(headStart);
      const signal = options.signal
        ? AbortSignal.any([options.signal, relay.signal])
        : relay.signal;
      openSealedConnection({ ...options, signal }).then(
        (connection) => take({ connection, direct: false }),
        // It says more than the others do: the server finds the machine wherever it is.
        (error: unknown) => direct.then(undefined, () => reject(error)),
      );
    };
    const headStart = setTimeout(throughServer, HEAD_START_MS);
    const direct = dial();
    direct.then(take, throughServer);
  });
}
