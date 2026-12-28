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

export type DirectAddress =
  | string
  | { readonly address: string; readonly signal: AbortSignal; readonly current: () => boolean };

export interface Way {
  readonly connection: SealedConnection;
  readonly direct: boolean;
  /** A temporary offer must still be current when this way takes over. */
  readonly offerCurrent?: () => boolean;
}

/** The first address that admits this app to HTTP/2. The others are given up. */
export async function openDirectWay(
  options: SealedConnectionOptions,
  addresses: readonly DirectAddress[],
): Promise<Way> {
  if (options.signal?.aborted || addresses.length === 0)
    throw new SealedConnectionError("unreachable");
  const others = new AbortController();
  const timer = setTimeout(() => others.abort(), DIRECT_TIMEOUT_MS);
  let won: Way | undefined;
  try {
    return await Promise.any(
      addresses.map(async (candidate) => {
        const fixed = typeof candidate === "string";
        const connection = await openDirectConnection(
          options,
          fixed ? candidate : candidate.address,
          fixed ? others.signal : AbortSignal.any([others.signal, candidate.signal]),
          fixed ? undefined : candidate.current,
        );
        if (won !== undefined) connection.http.destroy();
        return (won ??= {
          connection,
          direct: true,
          ...(fixed ? {} : { offerCurrent: candidate.current }),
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
  addresses: readonly string[] | (() => readonly DirectAddress[]),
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
