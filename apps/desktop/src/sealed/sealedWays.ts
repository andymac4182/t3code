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

interface RelayPreference {
  readonly deadline: number;
  readonly replacement?: {
    readonly changed: Promise<void>;
    readonly select: () => readonly DirectAddress[];
  };
}

/** Leave the direct handshake its usual window without giving up a slow but usable relay. */
async function preferRelay(
  options: SealedConnectionOptions,
  dial: (options: SealedConnectionOptions) => Promise<Way>,
  { deadline, replacement }: RelayPreference,
): Promise<Way> {
  const relay = new AbortController();
  const direct = new AbortController();
  let added: AbortController | undefined;
  const withSignal = ({ signal }: AbortController) => ({
    ...options,
    signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal,
  });
  const fallback = Promise.withResolvers<void>();
  const timer = setTimeout(
    fallback.resolve,
    Math.max(0, deadline - Date.now() - DIRECT_TIMEOUT_MS),
  );
  const preferred = openSealedConnection({ ...withSignal(relay), waitForAdmission: true }).then(
    (connection) => ({ way: { connection, direct: false }, owner: relay }),
    (error: unknown) => {
      if (
        error instanceof SealedConnectionError &&
        (error.failure === "not-approved" || error.failure === "link-invalid")
      ) {
        direct.abort();
        added?.abort();
      }
      fallback.resolve();
      throw error;
    },
  );
  const stopped = () => options.signal?.aborted || direct.signal.aborted || Date.now() >= deadline;
  const alternate = fallback.promise.then(async () => {
    if (stopped()) throw new SealedConnectionError("unreachable");
    return { way: await dial(withSignal(direct)), owner: direct };
  });
  let winner: AbortController | undefined;
  try {
    const first = Promise.any([preferred, alternate]);
    let result = replacement ? await Promise.race([first, replacement.changed]) : await first;
    if (!result && replacement && !stopped()) {
      // Give a retained dial a short head start, never the entire remaining budget.
      if (deadline - Date.now() > 2 * HEAD_START_MS) {
        const grace = Promise.withResolvers<void>();
        const delay = setTimeout(grace.resolve, HEAD_START_MS);
        try {
          result = await Promise.race([first, alternate.catch(() => undefined), grace.promise]);
        } finally {
          clearTimeout(delay);
        }
      }
      if (!result && !stopped()) {
        const owner = new AbortController();
        added = owner;
        const more = openDirectWay(withSignal(owner), replacement.select()).then((way) => ({
          way,
          owner,
        }));
        result = await Promise.any([preferred, alternate, more]);
      }
    }
    result ??= await first;
    winner = result.owner;
    return result.way;
  } catch (error) {
    // The server's error identifies the named machine even if every direct address failed.
    throw error instanceof AggregateError ? error.errors[0] : error;
  } finally {
    clearTimeout(timer);
    fallback.resolve();
    for (const attempt of [relay, direct, added]) {
      if (attempt !== winner) attempt?.abort();
    }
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
  onBetter: (way: Way) => void,
  serverFirst: boolean | RelayPreference = false,
): Promise<Way> {
  // A relay failure can take seconds. Resolve the offer only when we actually dial.
  const dial = (using: SealedConnectionOptions) =>
    openDirectWay(using, typeof addresses === "function" ? addresses() : addresses);
  if (options.machine.hostname === "") return dial(options);
  if (serverFirst)
    return preferRelay(
      options,
      dial,
      serverFirst === true ? { deadline: Date.now() + OPEN_TIMEOUT_MS } : serverFirst,
    );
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
    const direct = dial(options);
    direct.then(take, throughServer);
  });
}
