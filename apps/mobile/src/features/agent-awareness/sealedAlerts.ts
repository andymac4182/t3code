import {
  cancelSealedPushAddress,
  createSealedPushAddress,
  discoverConnectServer,
} from "@t3tools/client-runtime/relay";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";

import { environmentCatalog } from "../../connection/catalog";
import { runtime } from "../../lib/runtime";
import * as MobileSecureStorage from "../../persistence/mobile-secure-storage";
import { appAtomRegistry } from "../../state/atom-registry";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { launchConnectServerRecord } from "../cloud/connectServerRecord";
import { buildRelayUrl } from "../cloud/publicConfig";
import { supportsAgentAwarenessPush } from "./capabilities";
import { sealedAlertsNative } from "./sealedAlertsNative";
import {
  makeSealedAlertsSetup,
  SealedAlertsAddresses,
  SealedAlertsError,
  type SealedAlertsRequest,
  type SealedAlertsStatus,
  type SealedAlertsStep,
  whenLinksChange,
} from "./sealedAlertsSetup";

const ADDRESSES_KEY = "t3code.sealed-alerts.addresses";
const AddressesJson = Schema.fromJsonString(SealedAlertsAddresses);
const decodeAddresses = Schema.decodeOption(AddressesJson);
const encodeAddresses = Schema.encodeSync(AddressesJson);
// Early builds gave every machine this one address. It is only ever cancelled.
const SHARED_ADDRESS_KEY = "t3code.sealed-alerts.address";
const decodeSharedAddress = Schema.decodeOption(
  Schema.fromJsonString(SealedAlertsAddresses.fields.cancel.value),
);

export const sealedAlertsStatusAtom = Atom.make<SealedAlertsStatus>("off").pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:sealed-alerts-status"),
);

const ownServer =
  launchConnectServerRecord === null || launchConnectServerRecord === "unreadable"
    ? null
    : launchConnectServerRecord.server;
/** The user's own server, when it cannot push by itself and this app can open sealed alerts. */
const sealingServer =
  ownServer !== null && !ownServer.pushNotifications && supportsAgentAwarenessPush()
    ? ownServer
    : null;

/** Whether a server that cannot push by itself can still have alerts delivered to this app. */
export function canReceiveSealedAlerts(gateway: string | undefined): boolean {
  return gateway !== undefined && gateway === buildRelayUrl() && sealedAlertsNative !== null;
}

const storage = MobileSecureStorage.MobileSecureStorage;

const failed = (step: SealedAlertsStep) =>
  Effect.mapError((cause: unknown) => new SealedAlertsError({ step, cause }));

const attempt = <A>(step: SealedAlertsStep, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new SealedAlertsError({ step, cause }) });

function linked(): ReadonlySet<string> | null {
  const { listed, environments } = appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom);
  return listed ? new Set(environments.keys()) : null;
}

const createSetup = (native: NonNullable<typeof sealedAlertsNative>) =>
  makeSealedAlertsSetup<HttpClient.HttpClient | MobileSecureStorage.MobileSecureStorage>({
    server: sealingServer?.url ?? "",
    appGateway: buildRelayUrl(),
    // Asked each time, since the server's operator can add or remove it after sign-in.
    serverGateway:
      sealingServer === null
        ? Effect.succeed(null)
        : discoverConnectServer(sealingServer.url).pipe(
            Effect.map((server) => server.sealedPushGateway ?? null),
            failed("read the server's settings"),
          ),
    loadKeys: (environmentId) => attempt("make keys", () => native.keysFor(environmentId)),
    deleteKeys: (environmentId) => attempt("delete keys", () => native.deleteKeys(environmentId)),
    createAddress: (gateway, phone) =>
      createSealedPushAddress(gateway, phone).pipe(failed("get an address")),
    cancelAddress: (gateway, address) =>
      cancelSealedPushAddress(gateway, address).pipe(failed("cancel an address")),
    loadAddresses: storage.pipe(
      Effect.flatMap((store) =>
        Effect.all([store.getItem(ADDRESSES_KEY), store.getItem(SHARED_ADDRESS_KEY)]),
      ),
      Effect.map(([saved, shared]) => {
        if (saved !== null) return Option.getOrNull(decodeAddresses(saved));
        const old = shared === null ? null : Option.getOrNull(decodeSharedAddress(shared));
        return old === null ? null : { machines: [], cancel: [old] };
      }),
      failed("load the addresses"),
    ),
    saveAddresses: (addresses) =>
      storage.pipe(
        Effect.flatMap((store) => store.setItem(ADDRESSES_KEY, encodeAddresses(addresses))),
        failed("save the addresses"),
      ),
    known: () => {
      const { isReady, entries } = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
      return isReady ? new Set(entries.keys()) : null;
    },
    linked,
    connected: () =>
      [...appAtomRegistry.get(environmentServerConfigsAtom)]
        .filter(([, config]) => config.environment.capabilities.sealedAlerts === true)
        .map(([environmentId]) => environmentId),
    send: (environmentId, phone) =>
      attempt("tell a machine", async () => {
        const result = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.setSealedAlerts,
          { environmentId, input: { phone } },
          { reportFailure: false, reportDefect: false },
        );
        if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      }),
    setStatus: (status) => appAtomRegistry.set(sealedAlertsStatusAtom, status),
    logFailure: (error) =>
      console.warn(`[sealed-alerts] could not ${error.step}`, safeErrorLogAttributes(error)),
  });

const setup = sealedAlertsNative === null ? null : createSetup(sealedAlertsNative);

type Setup = NonNullable<typeof setup>;
type Step = Setup["stop"];

// One step at a time. Only the newest start or stop matters, so a waiting one is replaced.
let running = false;
let nextChange: Step | null = null;
let syncNext = false;

async function runSteps(steps: Setup): Promise<void> {
  if (running) return;
  running = true;
  while (nextChange !== null || syncNext) {
    const step = nextChange ?? steps.sync;
    if (nextChange === null) syncNext = false;
    nextChange = null;
    // Every step reports its own failures; an exit that is not a success is a stopped runtime.
    await runtime.runPromiseExit(step);
  }
  running = false;
}

let stopWatching: (() => void) | null = null;

/** Call with what this phone registers, each time it registers. */
export function startSealedAlerts(request: SealedAlertsRequest): void {
  if (setup === null || sealingServer === null) return;
  nextChange = setup.start(request);
  void runSteps(setup);
  if (stopWatching !== null) return;
  const sync = () => {
    syncNext = true;
    void runSteps(setup);
  };
  const watches = [
    appAtomRegistry.subscribe(
      relayEnvironmentDiscovery.stateValueAtom,
      whenLinksChange(linked, sync),
    ),
    appAtomRegistry.subscribe(environmentServerConfigsAtom, sync),
    appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, sync),
  ];
  stopWatching = () => watches.forEach((stop) => stop());
}

/** Call instead while the user has not allowed notifications, to know if allowing them would help. */
export function checkSealedAlerts(): void {
  if (setup === null || sealingServer === null) return;
  // A waiting start or stop matters more, and settles the status itself.
  nextChange ??= setup.check;
  void runSteps(setup);
}

/** Call when nobody is signed in. Also finishes a cancellation that an earlier launch could not. */
export function stopSealedAlerts(): void {
  if (setup === null) return;
  stopWatching?.();
  stopWatching = null;
  nextChange = setup.stop;
  void runSteps(setup);
}
