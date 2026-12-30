// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- watches the desktop's interfaces below the Effect runtime.
import * as NodeOS from "node:os";

/** More than a computer has, and as many as a machine reads. */
const MOST_ADDRESSES = 32;
const LOOK_AT_NETWORK_MS = 2_000;

export interface Network {
  readonly here: readonly string[];
  /** A return to the same addresses starts a new visit. */
  readonly signal: AbortSignal;
}

function snapshot() {
  let interfaces;
  try {
    interfaces = NodeOS.networkInterfaces();
  } catch {
    // Losing sight of the interfaces invalidates offers but must not stop the relay.
    interfaces = {};
  }
  const entries = Object.entries(interfaces).flatMap(([name, all]) =>
    (all ?? [])
      .filter((entry) => !entry.internal)
      .map(({ address, netmask }) => ({
        address,
        key: JSON.stringify([name, address, netmask]),
      })),
  );
  // The limit applies only to what we send. A change on another interface still invalidates an offer.
  const key = entries
    .map((entry) => entry.key)
    .sort()
    .join("\n");
  const here = [...new Set(entries.map((entry) => entry.address))].sort().slice(0, MOST_ADDRESSES);
  return { key, here };
}

/** Dials and hellos can fall between two polls. They observe the very same changes as the timer. */
export function watchNetwork(onChange: (network: Network) => void) {
  let last = snapshot();
  let visit = new AbortController();
  let network: Network = { here: last.here, signal: visit.signal };
  let looked = Date.now();
  const read = () => {
    if (visit.signal.aborted) return network;
    const now = Date.now();
    const slept = now - looked > LOOK_AT_NETWORK_MS * 3 || now < looked;
    looked = now;
    const next = snapshot();
    if (slept || next.key !== last.key) {
      const previous = visit;
      visit = new AbortController();
      last = next;
      network = { here: next.here, signal: visit.signal };
      previous.abort();
    }
    return network;
  };
  let notified = network;
  const timer = setInterval(() => {
    const current = read();
    if (notified === current) return;
    notified = current;
    onChange(current);
  }, LOOK_AT_NETWORK_MS);
  timer.unref();
  return {
    read,
    stop: () => {
      clearInterval(timer);
      visit.abort();
    },
  };
}
