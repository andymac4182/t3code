// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- a loopback HTTP listener in front of Node's own HTTP/2 client.
// The loopback address through which the app's windows reach one machine over sealed connections,
// as an SSH tunnel's local port does. Requests, pictures and WebSockets need nothing else.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import type { KnownAddresses } from "./sealedAddresses.ts";
import { watchNetwork, type Network } from "./networkAddresses.ts";
import {
  OPEN_TIMEOUT_MS,
  openSealedConnection,
  probeSealedHttp,
  SealedConnectionError,
  setSealedHttpActivity,
  type MachineAbilities,
  type SealedConnectionOptions,
} from "./sealedConnection.ts";
import { openBestWay, openDirectWay, type DirectAddress, type Way } from "./sealedWays.ts";

const HOP_BY_HOP = new Set([
  "connection",
  "host",
  "http2-settings",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * Sockets and requests each have a connection of their own: on one, a small message would wait
 * behind whatever a large download has already put on the wire.
 */
type Lane = "sockets" | "requests";
const LANES: readonly Lane[] = ["sockets", "requests"];
const partner = (lane: Lane): Lane => (lane === "sockets" ? "requests" : "sockets");

interface Probe extends DirectAddress {
  /** A fixed dial can still win after a move, but cannot stand in for one on the new network. */
  readonly visit: AbortSignal;
}

interface Pending {
  readonly stop: AbortController;
  readonly waiters: Set<{ readonly deadline: number; readonly cancelled?: () => boolean }>;
  changed?: () => void;
  replacement?: {
    readonly start: () => void;
    readonly cancel: () => void;
  };
}

interface Opening {
  readonly way: Promise<Way>;
  acceptedUpgrades?: boolean;
  /** Only an admitted pair can share a failed route. */
  established?: Way;
  partnerLost?: boolean;
  /** Until admission or the first submission, the last waiter can still stop the lane. */
  pending?: Pending;
  handoff?: PromiseWithResolvers<void> & { moved?: boolean; offered?: boolean };
  reselected?: boolean;
  /** A later caller can join this dial after a sibling has changed the address list. */
  readonly fixedRevision: number;
  /** Discovery and competing dials stop when the lane changes, even if streams still drain. */
  readonly probes: AbortController;
  readonly promotions: Set<readonly Probe[]>;
}

interface Session {
  readonly streams: Set<NodeHttp2.ClientHttp2Stream>;
  /** Opening waits for welcome, upgrades for SETTINGS. Retirement wakes either waiter. */
  readonly ready: PromiseWithResolvers<void>;
  retired: boolean;
}
/** Match the head start of an existing direct dial while it still has a chance. */
const RETAINED_HEAD_START_MS = 250;
/**
 * Somebody on the network can let a direct connection open and then swallow it, again and again.
 * After one that died without a word the server's way comes first for so long.
 */
const SERVER_FIRST_MS = 5 * 60_000;
const DIRECT_RECOVERY_MIN_MS = 5_000;
const DIRECT_RECOVERY_MAX_MS = 60_000;
/** The machine may close an unused listener after 30 seconds. Count from the hello. */
const OFFER_MS = 30_000;

const timeLeft = (pending: Pending) => {
  const now = Date.now();
  let earliest = Infinity;
  for (const { deadline, cancelled } of pending.waiters) {
    if (deadline > now && !cancelled?.()) earliest = Math.min(earliest, deadline);
  }
  return earliest === Infinity ? 0 : earliest - now;
};

const onThisVisit = (probe: Probe) => !probe.visit.aborted && !probe.signal.aborted;

const probing = (opening: Opening, address: string) => {
  for (const targets of opening.promotions) {
    if (targets.some((dial) => dial.address === address && onThisVisit(dial))) return true;
  }
  return false;
};

const canUpgrade = (http: NodeHttp2.ClientHttp2Session, opening: Opening) => {
  const { enableConnectProtocol, maxConcurrentStreams } = http.remoteSettings;
  return enableConnectProtocol && (!opening.pending || maxConcurrentStreams !== 0);
};

type Request = (
  session: NodeHttp2.ClientHttp2Session,
  headers: NodeHttp2.OutgoingHttpHeaders,
  endStream: boolean,
) => NodeHttp2.ClientHttp2Stream;

export interface SealedGateway {
  readonly port: number;
  /** Resolves when the machine lets this app in, and says why when it does not. */
  readonly open: () => Promise<unknown>;
  /** A legacy reopen can switch lists while the other lane is still dialing. */
  readonly addressesChanged?: () => void;
  readonly close: () => void;
}

const requestHeaders = (
  incoming: NodeHttp.IncomingHttpHeaders,
): Record<string, string | string[]> => {
  const nominated = new Set(
    (incoming.connection ?? "").split(",").map((name) => name.trim().toLowerCase()),
  );
  return Object.fromEntries(
    Object.entries(incoming).filter(
      (entry): entry is [string, string | string[]] =>
        entry[1] !== undefined && !HOP_BY_HOP.has(entry[0]) && !nominated.has(entry[0]),
    ),
  );
};

const responseHeaders = (incoming: NodeHttp2.IncomingHttpHeaders) =>
  Object.fromEntries(
    Object.entries(incoming).filter(
      (entry): entry is [string, string | string[]] =>
        entry[1] !== undefined && !entry[0].startsWith(":") && !HOP_BY_HOP.has(entry[0]),
    ),
  );

export async function openSealedGateway(
  options: Pick<SealedConnectionOptions, "machine" | "appKey" | "invite" | "tickets"> & {
    readonly addresses: KnownAddresses;
  },
): Promise<SealedGateway> {
  const { addresses } = options;
  const onRequest = process.env.T3CODE_SEALED_DIRECT_ON_REQUEST !== "0";
  const lifetime = new AbortController();
  let sent = 0;
  let learned = 0;
  let askedOn: Network | undefined;
  const fixedDials = new Map<string, AbortController>();
  let fixedRevision = 0;
  // An invite works once, so only the first connection may carry it.
  let { invite } = options;
  const lanes = new Map<Lane, Opening>();
  /** All that are open, and what each still carries. */
  const sessions = new Map<NodeHttp2.ClientHttp2Session, Session>();
  /** What the machine opened for this app, and the network it is on then. */
  let passing:
    | {
        readonly at: readonly string[];
        readonly network: Network;
        readonly pending: AbortController;
        expiresAt: number;
      }
    | undefined;
  let receivedTemporaryOffer = false;
  let expiry: NodeJS.Timeout | undefined;
  let directRecovery: NodeJS.Timeout | undefined;
  let recoveringDirect = false;
  let recoveryDelay = DIRECT_RECOVERY_MIN_MS;
  let closed = false;
  let serverFirstUntil = 0;
  const serverFirst = () => options.machine.hostname !== "" && Date.now() < serverFirstUntil;

  const known = (lane: Lane, signal = lifetime.signal) => {
    const onSilence = () => (serverFirstUntil = Date.now() + SERVER_FIRST_MS);
    const onRelayHello = () => {
      const network = watch.read();
      const hello = { network, order: ++sent };
      // Reading can itself cancel a discovery that set out on another network.
      if (!onRequest || signal.aborted || network.here.length === 0) return hello;
      askedOn = network;
      return { ...hello, request: { here: network.here, expiresAt: Date.now() + OFFER_MS } };
    };
    return {
      machine: options.machine,
      appKey: options.appKey,
      ...(options.tickets ? { tickets: options.tickets } : {}),
      ...(invite ? { invite } : {}),
      onSilence,
      signal,
      needsWebSockets: lane === "sockets",
      onRelayHello,
    };
  };

  const forgetOffer = () => {
    clearTimeout(expiry);
    const previous = passing;
    passing = undefined;
    previous?.pending.abort();
  };

  const directAddresses = (
    probes: AbortSignal,
    alternative?: readonly string[],
  ): readonly Probe[] => {
    if (closed || probes.aborted) return [];
    const fixed = alternative ?? addresses.get();
    if (!fixed.length && !passing) return [];
    const visit = watch.read().signal;
    const configured = fixed.map((address) => {
      let dial = fixedDials.get(address);
      if (!dial) {
        dial = new AbortController();
        fixedDials.set(address, dial);
      }
      const { signal } = dial;
      return {
        address,
        visit,
        fixedRevision,
        signal: AbortSignal.any([probes, signal]),
        current: () =>
          !signal.aborted &&
          (addresses.get().includes(address) ||
            (alternative !== undefined && addresses.alternative?.().includes(address) === true)),
      };
    });
    const offer = passing;
    if (!offer) return configured;
    const current = () =>
      !closed &&
      passing === offer &&
      Date.now() < offer.expiresAt &&
      watch.read() === offer.network;
    if (!current()) {
      forgetOffer();
      return configured;
    }
    const signal = AbortSignal.any([probes, offer.pending.signal, offer.network.signal]);
    return [
      ...configured,
      ...offer.at
        .filter((at) => !fixed.includes(at))
        .map((address) => ({ address, visit, signal, current })),
    ];
  };

  const replaceFixed = (next: readonly string[]) => {
    fixedRevision++;
    for (const [address, dial] of fixedDials) {
      if (next.includes(address)) continue;
      fixedDials.delete(address);
      dial.abort();
    }
    if (next.length > 0) {
      for (const opening of lanes.values()) opening.pending?.changed?.();
    }
  };

  /** Whether the machine named a way that this app did not know. */
  const learn = (
    said: MachineAbilities,
    { connection: { relayHello }, direct, candidate }: Way,
  ): boolean => {
    if (closed || candidate?.current() === false) return false;
    if (relayHello) {
      const { order, network, request } = relayHello;
      if (
        order < learned ||
        watch.read() !== network ||
        (request && request.expiresAt <= Date.now())
      )
        return false;
      learned = order;
    }
    if (candidate?.fixedRevision !== undefined && candidate.fixedRevision !== fixedRevision)
      return false;
    options.tickets?.put(said.tickets);
    // A temporary listener can repeat its own address even without the relay's passing flag.
    if (candidate && candidate.fixedRevision === undefined) return false;
    if (said.passing) {
      if (!relayHello?.request || !said.direct) return false;
      const {
        network,
        request: { expiresAt },
      } = relayHello;
      const same =
        passing?.network === network &&
        passing.expiresAt > Date.now() &&
        passing.at.join() === said.direct.join();
      if (!same) forgetOffer();
      if (said.direct.length === 0) return false;
      receivedTemporaryOffer = true;
      passing ??= {
        at: said.direct,
        network,
        pending: new AbortController(),
        expiresAt,
      };
      passing.expiresAt = expiresAt;
      clearTimeout(expiry);
      expiry = setTimeout(forgetOffer, expiresAt - Date.now());
      return !same;
    }
    if (!direct) forgetOffer();
    if (!said.direct || (options.machine.hostname === "" && said.direct.length === 0)) return false;
    if (!addresses.put(said.direct)) return false;
    replaceFixed(said.direct);
    return !direct;
  };

  const forget = (lane: Lane, opening: Opening) => {
    opening.pending?.replacement?.cancel();
    opening.probes.abort();
    if (lanes.get(lane) === opening) lanes.delete(lane);
    opening.handoff?.resolve();
  };

  // A new offer can join after relay loss. A winner installs immediately, but failure has
  // to wait for the last active group, including any that joined during the handoff.
  const retain = (
    lane: Lane,
    opening: Opening,
    targets: readonly Probe[],
    result: Promise<void>,
  ) => {
    opening.promotions.add(targets);
    const clear = () => {
      opening.promotions.delete(targets);
      if (opening.handoff && !opening.promotions.size) forget(lane, opening);
    };
    void result.then(clear, clear);
  };

  const admitted = (opening: Opening) => {
    opening.pending?.replacement?.cancel();
    opening.pending?.waiters.clear();
    delete opening.pending;
  };

  const unavailable = (lane: Lane, opening: Opening, error?: unknown) => {
    // A retry can observe a destroyed session before Node emits close. Remember
    // which lane shared its route before forgetting the failed session.
    if (opening.established && lanes.get(lane) === opening) {
      const sibling = lanes.get(partner(lane));
      if (sibling?.established?.direct === opening.established.direct) sibling.partnerLost = true;
    }
    const pending = opening.pending;
    if (
      !pending ||
      opening.promotions.size === 0 ||
      (error instanceof SealedConnectionError && error.failure !== "unreachable")
    )
      return forget(lane, opening);
    if (opening.handoff) return;
    opening.handoff = Promise.withResolvers<void>();
    pending.replacement?.start();
  };

  // Keep pinging until the last submitted stream ends. Closing the session now
  // would stop Node's pings and leave a silent connection undetected.
  const retire = (lane: Lane, opening: Opening, way: Way) => {
    admitted(opening);
    forget(lane, opening);
    const { http } = way.connection;
    const session = sessions.get(http);
    if (!session) return;
    session.retired = true;
    session.ready.resolve();
    if (session.streams.size === 0) http.close();
  };

  /** Check and install together so a stale candidate never retires a live lane. */
  const use = (lane: Lane, opening: Opening, way: Way) => {
    const { http, welcomed } = way.connection;
    if (closed || http.destroyed || http.closed || way.candidate?.current() === false) {
      http.destroy();
      return false;
    }
    lanes.set(lane, opening);
    const session: Session = {
      streams: new Set(),
      ready: Promise.withResolvers<void>(),
      retired: false,
    };
    sessions.set(http, session);
    const wake = () => {
      if (lane === "requests") admitted(opening);
      else if (canUpgrade(http, opening)) {
        opening.acceptedUpgrades = true;
        admitted(opening);
      }
      session.ready.resolve();
      if (lane === "sockets" && !opening.acceptedUpgrades) return;
      if (closed || lanes.get(lane) !== opening || http.destroyed || http.closed) return;
      opening.established = way;
      const other = partner(lane);
      const sibling = lanes.get(other);
      if (!sibling?.established) return;
      const lost = sibling.partnerLost;
      delete sibling.partnerLost;
      if (sibling.established.direct === way.direct) return;

      // A probe can restore direct access before the old relay times out.
      // Keep an in-progress promotion or a working WebSocket route if the new
      // peer only supports HTTP. Submitted streams always drain in place.
      const canPromote =
        way.direct &&
        !sibling.promotions.size &&
        (other === "requests" || canUpgrade(http, opening));
      if (lost || canPromote) retire(other, sibling, sibling.established);
    };
    if (lane === "sockets") {
      if (canUpgrade(http, opening)) wake();
      else http.once("remoteSettings", wake);
    }
    welcomed.then(
      (said) => {
        if (lane === "requests") wake();
        if (closed || lanes.get(lane) !== opening || http.destroyed || http.closed) return;
        invite = undefined;
        if (learn(said, way)) void lookForDirect();
        if (!way.direct) scheduleDirectRecovery();
      },
      (error: unknown) => {
        session.retired = true;
        unavailable(lane, opening, error);
        session.ready.resolve();
      },
    );
    const lost = () => {
      unavailable(lane, opening);
      session.ready.resolve();
    };
    http.once("close", () => {
      sessions.delete(http);
      lost();
    });
    http.once("goaway", lost);
    return true;
  };

  const request: Request = (http, headers, endStream) => {
    const session = sessions.get(http);
    if (!session || session.retired || http.closed || http.destroyed)
      throw new SealedConnectionError("unreachable");
    const stream = http.request(headers, { endStream });
    session.streams.add(stream);
    setSealedHttpActivity(http, stream);
    stream.once("close", () => {
      session.streams.delete(stream);
      if (session.streams.size !== 0) return;
      setSealedHttpActivity(http, null);
      if (session.retired) http.close();
    });
    return stream;
  };

  const installDirect = (lane: Lane, better: Way) => {
    const next: Opening = {
      way: Promise.resolve(better),
      fixedRevision,
      probes: new AbortController(),
      promotions: new Set(),
    };
    return use(lane, next, better) ? next : undefined;
  };

  /**
   * What is under way on the old connection ends there, and nothing is cut off for this. So a
   * window's socket moves when it next opens, which it does after every change of network.
   */
  const improve = (lane: Lane, current: Opening, better: Way) => {
    return current.way.then(
      (old) => {
        if (lanes.get(lane) !== current || old.direct) return better.connection.http.destroy();
        if (!installDirect(lane, better)) return;
        retire(lane, current, old);
      },
      () => better.connection.http.destroy(),
    );
  };

  /** A direct-first relay can be installed before it can carry the waiting upgrade. */
  const compete = (
    lane: Lane,
    opening: Opening,
    pending: Pending,
    select: () => readonly Probe[],
    delay: number,
  ) => {
    const start = Promise.withResolvers<void>();
    const timer = delay > 0 ? setTimeout(start.resolve, delay) : undefined;
    if (!timer) start.resolve();
    const stop = new AbortController();
    const cancel = () => {
      clearTimeout(timer);
      stop.abort();
      start.resolve();
    };
    const live = () => !stop.signal.aborted && lanes.get(lane) === opening && timeLeft(pending) > 0;
    const added: Probe[] = [];
    const result = start.promise.then(async () => {
      clearTimeout(timer);
      if (!live()) return;
      added.push(...select());
      if (added.length === 0) {
        delete pending.replacement;
        return;
      }
      const better = await openDirectWay(
        known(lane),
        added.map((dial) => ({ ...dial, signal: AbortSignal.any([dial.signal, stop.signal]) })),
      ).catch(() => undefined);
      if (!better) return;
      if (!live()) {
        better.connection.http.destroy();
        return;
      }
      if (!installDirect(lane, better)) return;
      forget(lane, opening);
      pending.stop.abort();
    });
    retain(lane, opening, added, result);
    return { start: start.resolve, cancel };
  };

  const open = (
    lane: Lane,
    deadline: number,
    mode: "both" | "single" | "retry" | "replacement" = "both",
    alternative?: readonly string[],
  ): Opening => {
    if (closed) throw new SealedConnectionError("unreachable");
    const current = lanes.get(lane);
    if (current !== undefined && !current.pending?.stop.signal.aborted) return current;
    const probes = new AbortController();
    const preferred = mode !== "replacement" && serverFirst();
    const changing = mode !== "replacement" && options.machine.hostname !== "";
    const changed = preferred ? Promise.withResolvers<void>() : undefined;
    const pending: Pending | undefined =
      changing || mode === "replacement"
        ? { stop: new AbortController(), waiters: new Set() }
        : undefined;
    const connection = known(
      lane,
      pending && AbortSignal.any([lifetime.signal, pending.stop.signal]),
    );
    let revision = fixedRevision;
    let original: readonly Probe[] = [];
    const untried = (address: string) =>
      !original.some((dial) => dial.address === address && onThisVisit(dial)) &&
      !probing(opening, address);
    const candidates = () => {
      // A prewarmed relay with no waiter need not start another connection.
      if (preferred && pending && timeLeft(pending) === 0) {
        pending.stop.abort();
        return [];
      }
      // A server-first fallback may see a newer list than the one at the start of TLS.
      revision = fixedRevision;
      const selected = directAddresses(probes.signal);
      original = selected;
      if (pending && changed) {
        pending.changed = () => {
          if (timeLeft(pending) > 0 && addresses.get().some(untried)) changed.resolve();
        };
      }
      return selected;
    };
    const fixed = () =>
      directAddresses(probes.signal, alternative).filter(
        (candidate) => candidate.fixedRevision !== undefined,
      );
    const select = () => {
      const added = fixed().filter(({ address }) => untried(address));
      if (added.length > 0) opening.reselected = true;
      revision = fixedRevision;
      return added;
    };
    // A replacement gets one direct attempt without restarting the other lane.
    const dial =
      mode === "replacement"
        ? openDirectWay(connection, fixed())
        : openBestWay(
            connection,
            candidates,
            (better) => improve(lane, opening, better),
            preferred,
            {
              deadline,
              ...(changed && pending
                ? {
                    replacement: {
                      changed: changed.promise,
                      timeLeft: () => timeLeft(pending),
                      select,
                    },
                  }
                : {}),
            },
          );
    const opening: Opening = {
      get fixedRevision() {
        return revision;
      },
      probes,
      // A caller joining the second list must not start a third attempt if it fails.
      ...(alternative ? { reselected: true } : {}),
      promotions: new Set(),
      ...(pending ? { pending } : {}),
      way: dial.then((way) => {
        if (pending?.stop.signal.aborted || lanes.get(lane) !== opening) {
          way.connection.http.destroy();
          throw new SealedConnectionError("unreachable");
        }
        if (!use(lane, opening, way)) throw new SealedConnectionError("unreachable");
        if (way.retained && original.length) retain(lane, opening, original, way.retained);
        if (way.direct || preferred) admitted(opening);
        return way;
      }),
    };
    if (pending && changing && !preferred) {
      pending.changed = () => {
        if (pending.replacement) return;
        const remaining = timeLeft(pending);
        if (!remaining) return;
        const offered = addresses.get();
        const shared = offered.some((address) => probing(opening, address));
        if (!offered.some(untried)) {
          if (shared) revision = fixedRevision;
          return;
        }
        const retained = shared || original.some(onThisVisit);
        const delay =
          !opening.handoff && retained && remaining > 2 * RETAINED_HEAD_START_MS
            ? RETAINED_HEAD_START_MS
            : 0;
        pending.replacement = compete(lane, opening, pending, select, delay);
      };
    }
    lanes.set(lane, opening);
    opening.way.catch((error: unknown) => unavailable(lane, opening, error));
    // A window that comes back wants both, and two at once cost no more time than one.
    if (mode === "both" && invite === undefined) open(partner(lane), deadline, "single");
    return opening;
  };

  /** Only waiters can move. Check the lane and submit in the same turn, exactly once. */
  const follow = async (
    lane: Lane,
    caller?: {
      readonly submit: (http: NodeHttp2.ClientHttp2Session) => void;
      readonly source: NodeHttp.ServerResponse | NodeNet.Socket;
      readonly cancelled: () => boolean;
      readonly read?: boolean;
    },
  ) => {
    // Callers sharing a dial keep their own deadlines across retries.
    const deadline = Date.now() + OPEN_TIMEOUT_MS;
    const waiter = caller ? { deadline, cancelled: caller.cancelled } : { deadline };
    const join = (next: Opening) => {
      next.pending?.waiters.add(waiter);
      if (next.pending && next.fixedRevision !== fixedRevision) next.pending.changed?.();
      return next;
    };
    let opening = join(open(lane, deadline));
    const move = (next: Opening) => {
      opening.pending?.waiters.delete(waiter);
      opening = join(next);
    };
    const cancelled = Promise.withResolvers<never>();
    let stopped = false;
    const stop = () => {
      stopped = true;
      cancelled.reject(new SealedConnectionError("unreachable"));
    };
    caller?.source.once("close", stop);
    const timer = setTimeout(stop, Math.max(0, deadline - Date.now()));
    const expired = () => closed || stopped || Date.now() >= deadline;
    const wait = <T>(pending: Promise<T>) => Promise.race([pending, cancelled.promise]);
    try {
      // The single retry can itself hand off to an admitted replacement.
      for (let step = 0; step < 3; step++) {
        if (expired() || caller?.cancelled()) throw new SealedConnectionError("unreachable");
        let way: Way;
        try {
          way = await wait(opening.way);
          const { http, welcomed } = way.connection;
          const session = sessions.get(http);
          if (session && (!caller || lane === "sockets")) await wait(session.ready.promise);
          if (expired()) throw new SealedConnectionError("unreachable");
          const current = lanes.get(lane);
          if (current && current !== opening) {
            move(current);
            continue;
          }
          if (!current || !session || session.retired || http.closed || http.destroyed) {
            unavailable(lane, opening);
            // Preserve an authenticated refusal if the machine closed immediately afterwards.
            if (!caller) await wait(welcomed);
            throw new SealedConnectionError("unreachable");
          }
          if (!caller) return welcomed;
          if (lane === "sockets" && !canUpgrade(http, opening)) {
            if (opening.pending) {
              unavailable(lane, opening);
              http.destroy();
            }
            throw new SealedConnectionError("unreachable");
          }
        } catch (error) {
          if (
            expired() ||
            !(error instanceof SealedConnectionError) ||
            error.failure !== "unreachable" ||
            caller?.cancelled()
          )
            throw error;
          if (opening.handoff) {
            await wait(opening.handoff.promise);
            if (expired() || caller?.cancelled()) throw error;
          }
          const next = lanes.get(lane);
          if (next && next !== opening) {
            move(next);
            continue;
          }
          if (step !== 0 || opening.reselected) throw error;
          // A sibling can replace the only fixed address while this dial awaits admission.
          const changed = opening.fixedRevision !== fixedRevision && addresses.get().length > 0;
          // A saved direct machine can admit HTTP but stall the WebSocket prewarm.
          // Try the other list for this unsent caller without moving the working lane.
          const alternative = caller && !changed ? addresses.alternative?.() : undefined;
          if (alternative?.length) {
            move(open(lane, deadline, "replacement", alternative));
          } else {
            // A previously usable WebSocket lane can close between SETTINGS and submission.
            const lostUpgradeLane = lane === "sockets" && opening.acceptedUpgrades;
            if (!changed && !caller?.read && !lostUpgradeLane) throw error;
            move(open(lane, deadline, changed ? "replacement" : "retry"));
          }
          continue;
        }
        if (!caller.cancelled()) {
          admitted(opening);
          caller.submit(way.connection.http);
        }
        return;
      }
      throw new SealedConnectionError("unreachable");
    } finally {
      clearTimeout(timer);
      caller?.source.off("close", stop);
      opening.pending?.waiters.delete(waiter);
      if (expired() || caller?.cancelled()) {
        for (const [name, active] of lanes) {
          if (active.pending?.waiters.size !== 0) continue;
          forget(name, active);
          active.pending.stop.abort();
        }
      }
    }
  };

  const promoteDirect = async (lane: Lane, network?: Network, recovery = false) => {
    const opening = lanes.get(lane);
    if (!opening) return "skipped";
    const way = await opening.way.catch(() => undefined);
    const { handoff, pending } = opening;
    if (
      closed ||
      lanes.get(lane) !== opening ||
      network?.signal.aborted ||
      (handoff && (!pending || !timeLeft(pending))) ||
      !way ||
      way.direct ||
      invite !== undefined ||
      (serverFirst() && !recovery) ||
      (recovery && (pending !== undefined || opening.promotions.size > 0))
    )
      return "skipped";
    const targets = directAddresses(opening.probes.signal).filter((probe) => {
      if (probing(opening, probe.address)) return false;
      if (probe.fixedRevision === undefined) return !handoff?.offered;
      if (network) return !handoff?.moved;
      return !handoff && !pending?.replacement;
    });
    if (targets.length === 0) return "skipped";
    // A disconnected waiter can try one new visit and one fresh temporary offer.
    if (handoff) {
      if (targets.some((probe) => probe.fixedRevision === undefined)) handoff.offered = true;
      if (targets.some((probe) => probe.fixedRevision !== undefined)) handoff.moved = true;
    }
    const promotion = openDirectWay(known(lane), targets).then(
      (better) => improve(lane, opening, better),
      () => undefined,
    );
    retain(lane, opening, targets, promotion);
    await promotion;
    return lanes.get(lane) === opening ? "failed" : "moved";
  };

  const lookForDirect = (network?: Network) =>
    Promise.all(LANES.map((lane) => promoteDirect(lane, network)));

  // A host or its private route can recover while the desktop's interfaces stay unchanged.
  // While a relay is carrying traffic, share one backed-off recovery loop across both lanes.
  const scheduleDirectRecovery = () => {
    const canRequestOffer = onRequest && receivedTemporaryOffer;
    if (
      closed ||
      directRecovery !== undefined ||
      recoveringDirect ||
      (!addresses.get().length && !canRequestOffer)
    )
      return;
    const delay = Math.min(
      DIRECT_RECOVERY_MAX_MS,
      recoveryDelay + NodeCrypto.randomInt(Math.ceil(recoveryDelay / 5)),
    );
    directRecovery = setTimeout(() => {
      directRecovery = undefined;
      recoveringDirect = true;
      const recover = async () => {
        let outcome = await promoteDirect("requests", undefined, true);
        if (outcome === "skipped") outcome = await promoteDirect("sockets", undefined, true);
        if (outcome === "skipped" && canRequestOffer && !passing && !addresses.get().length) {
          if (await askForDirect(watch.read(), true).catch(() => true)) outcome = "failed";
        }
        recoveryDelay =
          outcome === "failed"
            ? Math.min(DIRECT_RECOVERY_MAX_MS, recoveryDelay * 2)
            : DIRECT_RECOVERY_MIN_MS;
        // A lane can still be opening or promoting in response to a network change.
        const routes = await Promise.all(
          Array.from(lanes.values(), ({ way }) => way.catch(() => undefined)),
        );
        return routes.some((route) => route && !route.direct && !route.connection.http.destroyed);
      };
      void recover()
        .catch(() => false)
        .then((tryAgain) => {
          recoveringDirect = false;
          if (tryAgain) scheduleDirectRecovery();
        });
    }, delay);
    directRecovery.unref();
  };

  /** Ask over a connection of its own, because one that is open has asked on another network. */
  const askForDirect = async (network: Network, recovery = false) => {
    const relayOn = async (lane: Lane) => {
      const opening = lanes.get(lane);
      const way = await opening?.way.catch(() => undefined);
      return opening && way && !way.direct && !way.connection.http.destroyed
        ? { lane, opening, way }
        : undefined;
    };
    const relay = (await relayOn("requests")) ?? (recovery ? await relayOn("sockets") : undefined);
    if (!relay) return false;
    const { lane, opening, way: byServer } = relay;
    if (invite !== undefined) await byServer.connection.welcomed;
    if (
      invite !== undefined ||
      closed ||
      (!recovery && askedOn === network) ||
      network.here.length === 0 ||
      network.signal.aborted ||
      lanes.get(lane) !== opening
    )
      return false;
    const signal = AbortSignal.any([network.signal, opening.probes.signal]);
    const discovery = await openSealedConnection(known(lane, signal));
    try {
      const said = await discovery.welcomed;
      if (
        !signal.aborted &&
        lanes.get(lane) === opening &&
        learn(said, { connection: discovery, direct: false })
      ) {
        if (recovery) await promoteDirect(lane, network, true);
        else void lookForDirect();
        scheduleDirectRecovery();
      }
      return true;
    } finally {
      discovery.http.destroy();
    }
  };

  const onNetworkChange = (network: Network) => {
    // Another network, or the same after a while, has others on it.
    serverFirstUntil = 0;
    if (passing?.network !== network) forgetOffer();
    for (const http of sessions.keys()) {
      if (!http.closed && !http.destroyed) probeSealedHttp(http);
    }
    // A hello between polls can already have started the direct connections on this visit.
    if (passing?.network === network) return;
    const attempts = addresses.get().length > 0 ? lookForDirect(network) : Promise.resolve();
    if (onRequest && network.here.length > 0)
      attempts.then(() => askForDirect(network)).catch(() => undefined);
  };

  const server = NodeHttp.createServer({ requestTimeout: 0 });
  // The address the app asked for: the machine checks its signed requests against it.
  const address = () => `127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  // A web page elsewhere can point a name of its own at this port. The browser then sends that name.
  const isForUs = (request: NodeHttp.IncomingMessage) => request.headers.host === address();

  server.on("request", (asked, response) => {
    if (!isForUs(asked)) {
      response.writeHead(421).end();
      return;
    }
    let submitted: NodeHttp2.ClientHttp2Stream | undefined;
    const cancelled = () => response.closed || response.destroyed || asked.socket.destroyed;
    response.once("close", () => submitted?.close(NodeHttp2.constants.NGHTTP2_CANCEL));
    const failed = () => {
      if (response.headersSent || cancelled()) response.destroy();
      else response.writeHead(502, { "cache-control": "no-store" }).end();
    };
    const hasBody =
      asked.headers["content-length"] !== undefined ||
      asked.headers["transfer-encoding"] !== undefined;
    const send = (session: NodeHttp2.ClientHttp2Session) => {
      const stream = request(
        session,
        {
          ...requestHeaders(asked.headers),
          ":method": asked.method,
          ":scheme": "http",
          ":authority": address(),
          ":path": asked.url,
        },
        !hasBody,
      );
      submitted = stream;
      const pass = (
        answered: NodeHttp2.IncomingHttpHeaders & NodeHttp2.IncomingHttpStatusHeader,
      ) => {
        if (cancelled()) return;
        if (
          answered["x-agent-uplink-packed"] !== undefined ||
          answered["x-agent-uplink-length"] !== undefined
        ) {
          stream.destroy(new Error("Unexpected sealed body encoding"));
          return;
        }
        response.writeHead(answered[":status"] ?? 502, responseHeaders(answered));
        // The windows wait for the head of an event stream before its first event.
        response.flushHeaders();
        stream.pipe(response);
      };
      // What came whole may still be on its way out.
      whenAnswered(stream, pass, failed, () => response.writableEnded);
      if (hasBody) asked.pipe(stream);
    };
    if (cancelled()) return;
    void follow("requests", {
      source: response,
      submit: send,
      cancelled,
      read: asked.method === "GET" || asked.method === "HEAD",
    }).catch(failed);
  });

  // closeAllConnections excludes sockets that have started an upgrade.
  const upgrades = new Set<NodeNet.Socket>();
  server.on("upgrade", (asked, socket: NodeNet.Socket, head: Buffer) => {
    upgrades.add(socket);
    socket.once("close", () => upgrades.delete(socket));
    socket.once("end", () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.setNoDelay(true);
    const key = asked.headers["sec-websocket-key"];
    if (!isForUs(asked) || asked.headers.upgrade?.toLowerCase() !== "websocket" || !key) {
      socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
      return;
    }
    follow("sockets", {
      source: socket,
      cancelled: () => socket.destroyed || socket.readableEnded,
      submit: (http) => carryWebSocket(request, http, address(), asked, key, socket, head),
    }).catch(() => {
      if (!socket.destroyed) socket.end("HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n");
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const watch = watchNetwork(onNetworkChange);
  return {
    port: (server.address() as NodeNet.AddressInfo).port,
    addressesChanged: () => {
      replaceFixed(addresses.get());
      scheduleDirectRecovery();
    },
    open: async () => {
      await follow("requests");
      if (closed) throw new SealedConnectionError("unreachable");
    },
    close: () => {
      if (closed) return;
      closed = true;
      lifetime.abort();
      clearTimeout(directRecovery);
      watch.stop();
      forgetOffer();
      for (const opening of lanes.values()) opening.pending?.replacement?.cancel();
      lanes.clear();
      server.close();
      server.closeAllConnections();
      for (const socket of upgrades) socket.destroy();
      for (const http of sessions.keys()) http.destroy();
    },
  };
}

/**
 * Tells once that the answer began and once that the stream was lost, and nothing after that: an
 * answer that comes as its connection ends is told later than the loss.
 */
export function whenAnswered(
  stream: NodeHttp2.ClientHttp2Stream,
  answered: (headers: NodeHttp2.IncomingHttpHeaders & NodeHttp2.IncomingHttpStatusHeader) => void,
  lost: () => void,
  isDone: () => boolean,
) {
  let whole = false;
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    lost();
  };
  stream.once("end", () => (whole = true));
  stream.once("response", (headers) => {
    if (!over) answered(headers);
  });
  stream.once("error", end);
  stream.once("aborted", end);
  stream.once("close", () => {
    if (!whole && !isDone()) end();
  });
}

/** RFC 6455 from the window, RFC 8441 to the machine, and the same frames between them. */
function carryWebSocket(
  send: Request,
  session: NodeHttp2.ClientHttp2Session,
  address: string,
  request: NodeHttp.IncomingMessage,
  key: string,
  socket: NodeStream.Duplex,
  head: Buffer,
) {
  const { "sec-websocket-key": _key, ...headers } = requestHeaders(request.headers);
  const stream = send(
    session,
    {
      ...headers,
      ":method": "CONNECT",
      ":protocol": "websocket",
      ":scheme": "http",
      ":authority": address,
      ":path": request.url,
    },
    false,
  );
  stream.once("response", (answer) => {
    if (socket.destroyed) return;
    const status = answer[":status"] ?? 502;
    const lines = Object.entries(responseHeaders(answer)).flatMap(([name, value]) =>
      [value].flat().map((one) => `${name}: ${one}\r\n`),
    );
    if (status !== 200) {
      socket.write(
        `HTTP/1.1 ${status} ${NodeHttp.STATUS_CODES[status] ?? ""}\r\n${lines.join("")}connection: close\r\n\r\n`,
      );
      stream.pipe(socket);
      return;
    }
    const accept = NodeCrypto.createHash("sha1")
      .update(key + WEBSOCKET_GUID)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n${lines.join("")}\r\n`,
    );
    if (head.length > 0) stream.write(head);
    stream.pipe(socket);
    socket.pipe(stream);
  });
  stream.on("error", () => socket.destroy());
  stream.once("close", () => socket.destroy());
  socket.once("close", () => stream.close(NodeHttp2.constants.NGHTTP2_CANCEL));
}
