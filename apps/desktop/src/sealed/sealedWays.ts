// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- races of sockets, below where Effect begins.
// The ways to one machine: its own addresses, such as the one it has at home, and the T3 Connect
// server that finds it from anywhere. All of them end at the machine's key, so none is trusted
// more than another. A direct one is only faster.
import {
  OPEN_TIMEOUT_MS,
  openDirectConnection,
  openSealedConnection,
  SealedConnectionError,
  type SealedConnection,
  type SealedConnectionOptions,
} from "./sealedConnection.ts";

/** A machine on the same network has answered by then. */
const HEAD_START_MS = 250;
/** An address of another network may swallow what is sent there. */
const RELAY_HEAD_START_MS = 11_000;
export const DIRECT_TIMEOUT_MS = OPEN_TIMEOUT_MS - RELAY_HEAD_START_MS;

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
  /** A relay can finish TLS while the original direct addresses still compete for admission. */
  readonly retained?: Promise<void>;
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

interface Selection {
  readonly deadline: number;
  readonly replacement?: {
    readonly changed: Promise<void>;
    readonly timeLeft: () => number;
    readonly select: () => readonly DirectAddress[];
  };
}

const withSignal = (options: SealedConnectionOptions, { signal }: AbortController) => ({
  ...options,
  signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal,
});

/** Keep the original handshakes while a sibling offers new addresses for the same lane. */
async function directCandidates(
  options: SealedConnectionOptions,
  addresses: readonly (string | DirectAddress)[],
  { replacement }: Selection,
  preferred?: Promise<Way>,
): Promise<Way> {
  if (!replacement) return openDirectWay(options, addresses);
  const retained = new AbortController();
  const first = openDirectWay(withSignal(options, retained), addresses);
  const decided = preferred ? Promise.any([preferred, first]) : first;
  if (await Promise.race([decided, replacement.changed])) return first;

  // Give an active dial a short head start unless less than two such intervals remain.
  if (replacement.timeLeft() > 2 * HEAD_START_MS) {
    const grace = Promise.withResolvers<void>();
    const delay = setTimeout(grace.resolve, HEAD_START_MS);
    try {
      const winner = await Promise.race([first.catch(() => undefined), grace.promise]);
      if (winner) return winner;
    } finally {
      clearTimeout(delay);
    }
  }
  if (options.signal?.aborted || replacement.timeLeft() === 0) return first;
  const next = replacement.select();
  if (next.length === 0) return first;
  const added = new AbortController();
  const more = openDirectWay(withSignal(options, added), next);
  const { way, loser } = await Promise.any([
    first.then((way) => ({ way, loser: added })),
    more.then((way) => ({ way, loser: retained })),
  ]);
  loser.abort();
  return way;
}

/** Leave the direct handshake its usual window without giving up a slow but usable relay. */
async function preferRelay(
  options: SealedConnectionOptions,
  dial: (options: SealedConnectionOptions, preferred: Promise<Way>) => Promise<Way>,
  { deadline, replacement }: Selection,
): Promise<Way> {
  const relay = new AbortController();
  const direct = new AbortController();
  const fallback = Promise.withResolvers<void>();
  const timer = setTimeout(
    fallback.resolve,
    Math.max(0, deadline - Date.now() - DIRECT_TIMEOUT_MS),
  );
  const preferred = openSealedConnection({
    ...withSignal(options, relay),
    waitForAdmission: true,
  }).then(
    (connection) => ({ connection, direct: false }),
    (error: unknown) => {
      if (
        error instanceof SealedConnectionError &&
        (error.failure === "not-approved" || error.failure === "link-invalid")
      )
        direct.abort();
      fallback.resolve();
      throw error;
    },
  );
  const alternate = fallback.promise.then(() => {
    const using = withSignal(options, direct);
    if (using.signal.aborted || (Date.now() >= deadline && !replacement?.timeLeft()))
      throw new SealedConnectionError("unreachable");
    return dial(using, preferred);
  });
  try {
    const way = await Promise.any([preferred, alternate]);
    if (way.direct) relay.abort();
    else direct.abort();
    return way;
  } catch (error) {
    // The server's error identifies the named machine even if every direct address failed.
    throw error instanceof AggregateError ? error.errors[0] : error;
  } finally {
    clearTimeout(timer);
    fallback.resolve();
  }
}

/**
 * The best way that works now. The server's starts a moment later, so that a machine on the same
 * network is reached without it. Where that one comes first all the same, a direct one that opens
 * after it is handed to `onBetter`. With `serverFirst` the relay has a head start instead.
 */
export function openBestWay(
  options: SealedConnectionOptions,
  addresses: readonly string[] | (() => readonly (string | DirectAddress)[]),
  onBetter: (way: Way) => void | Promise<void>,
  serverFirst = false,
  selection: Selection = { deadline: Date.now() + OPEN_TIMEOUT_MS },
): Promise<Way> {
  // A relay failure can take seconds. Resolve the offer only when we actually dial.
  const dial = (using: SealedConnectionOptions, preferred?: Promise<Way>) =>
    directCandidates(
      using,
      typeof addresses === "function" ? addresses() : addresses,
      selection,
      preferred,
    );
  if (options.machine.hostname === "") return dial(options);
  if (serverFirst) return preferRelay(options, dial, selection);
  return new Promise((resolve, reject) => {
    const relay = new AbortController();
    let opened = false;
    const take = (way: Way) => {
      if (!opened) {
        opened = true;
        clearTimeout(headStart);
        if (way.direct) relay.abort();
        resolve(way);
      } else if (way.direct) return onBetter(way);
      else way.connection.http.destroy();
    };
    let started = false;
    const throughServer = () => {
      if (started || opened) return;
      started = true;
      clearTimeout(headStart);
      openSealedConnection(withSignal(options, relay)).then(
        (connection) => take({ connection, direct: false, retained }),
        // It says more than the others do: the server finds the machine wherever it is.
        (error: unknown) => direct.then(undefined, () => reject(error)),
      );
    };
    const headStart = setTimeout(throughServer, HEAD_START_MS);
    const direct = dial(options);
    const retained: Promise<void> = direct.then(take, throughServer);
  });
}
