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

import { runtime } from "../../lib/runtime";
import * as MobileSecureStorage from "../../persistence/mobile-secure-storage";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { buildRelayUrl } from "../cloud/publicConfig";
import { supportsAgentAwarenessPush } from "./capabilities";
import { sealedAlertsNative } from "./sealedAlertsNative";
import {
  makeSealedAlertsSetup,
  SealedAlertsAddress,
  SealedAlertsError,
  type SealedAlertsRequest,
  type SealedAlertsStatus,
  type SealedAlertsStep,
} from "./sealedAlertsSetup";

const ADDRESS_KEY = "t3code.sealed-alerts.address";
const AddressJson = Schema.fromJsonString(SealedAlertsAddress);
const decodeAddress = Schema.decodeOption(AddressJson);
const encodeAddress = Schema.encodeSync(AddressJson);

export const sealedAlertsStatusAtom = Atom.make<SealedAlertsStatus>("off").pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:sealed-alerts-status"),
);

interface Owner {
  readonly accountId: string;
  readonly relayUrl: string;
}

/** Whether a server that cannot push by itself can still have alerts delivered to this app. */
export function canReceiveSealedAlerts(gateway: string | undefined): boolean {
  return gateway !== undefined && gateway === buildRelayUrl() && sealedAlertsNative !== null;
}

const storage = MobileSecureStorage.MobileSecureStorage;

const failed = (step: SealedAlertsStep) =>
  Effect.mapError((cause: unknown) => new SealedAlertsError({ step, cause }));

const attempt = <A>(step: SealedAlertsStep, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new SealedAlertsError({ step, cause }) });

const createSetup = (native: NonNullable<typeof sealedAlertsNative>, owner: Owner | null) =>
  makeSealedAlertsSetup<HttpClient.HttpClient | MobileSecureStorage.MobileSecureStorage>({
    // Custom account ids include both the HTTPS origin and subject. A different person on the
    // same server also needs a new address.
    server: owner?.accountId ?? "",
    appGateway: buildRelayUrl(),
    // Asked each time, since the server's operator can add or remove it after sign-in.
    serverGateway:
      owner === null
        ? Effect.succeed(null)
        : discoverConnectServer(owner.relayUrl).pipe(
            Effect.map((server) => server.sealedPushGateway ?? null),
            failed("read the server's settings"),
          ),
    loadKeys: attempt("make keys", () => native.keys()),
    deleteKeys: attempt("delete keys", () => native.deleteKeys()),
    createAddress: (gateway, phone) =>
      createSealedPushAddress(gateway, phone).pipe(failed("get an address")),
    cancelAddress: (gateway, address) =>
      cancelSealedPushAddress(gateway, address).pipe(failed("cancel an address")),
    loadAddress: storage.pipe(
      Effect.flatMap((store) => store.getItem(ADDRESS_KEY)),
      Effect.map((saved) => (saved === null ? null : Option.getOrNull(decodeAddress(saved)))),
      failed("load the address"),
    ),
    saveAddress: (address) =>
      storage.pipe(
        Effect.flatMap((store) =>
          address === null
            ? store.removeItem(ADDRESS_KEY)
            : store.setItem(ADDRESS_KEY, encodeAddress(address)),
        ),
        failed("save the address"),
      ),
    environments: () => {
      if (owner === null || active?.owner !== owner) return [];
      const { environments } = appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom);
      return [...appAtomRegistry.get(environmentServerConfigsAtom)]
        .filter(([id, config]) => {
          const listed = environments.get(id);
          return (
            listed?.accountId === owner.accountId &&
            listed.relayUrl === owner.relayUrl &&
            config.environment.capabilities.sealedAlerts === true
          );
        })
        .map(([environmentId]) => environmentId);
    },
    send: (environmentId, phone) =>
      attempt("tell a machine", async () => {
        if (owner === null || active?.owner !== owner) return;
        const listed = appAtomRegistry
          .get(relayEnvironmentDiscovery.stateValueAtom)
          .environments.get(environmentId);
        if (listed?.accountId !== owner.accountId || listed.relayUrl !== owner.relayUrl)
          throw new Error("Connection changed");
        const result = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.setSealedAlerts,
          { environmentId, input: { phone } },
          { reportFailure: false, reportDefect: false },
        );
        if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      }),
    setStatus: (status) => {
      if (active?.owner === owner) appAtomRegistry.set(sealedAlertsStatusAtom, status);
    },
    logFailure: (error) =>
      console.warn(`[sealed-alerts] could not ${error.step}`, safeErrorLogAttributes(error)),
  });

type Setup = ReturnType<typeof createSetup>;
type Step = Setup["stop"];
let active: { readonly owner: Owner; readonly setup: Setup } | null = null;
let stopWatching: (() => void) | null = null;

// A sign-out must finish before a new account uses the device's key slot. At most one
// cancellation, one registration and one pending share can wait behind the current request.
let running = false;
let cancellation: Step | null = null;
let nextChange: Step | null = null;
let shareNext = false;

async function runSteps(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (cancellation || nextChange || shareNext) {
      let step: Step | undefined;
      if (cancellation) {
        step = cancellation;
        cancellation = null;
      } else if (nextChange) {
        step = nextChange;
        nextChange = null;
      } else {
        step = active?.setup.shareWithEnvironments;
        shareNext = false;
      }
      if (step) await runtime.runPromiseExit(step);
    }
  } finally {
    running = false;
  }
}

function setupFor(owner: Owner): Setup | null {
  if (sealedAlertsNative === null || !supportsAgentAwarenessPush()) return null;
  if (active?.owner.accountId === owner.accountId && active.owner.relayUrl === owner.relayUrl)
    return active.setup;
  if (active) stopSealedAlerts();
  active = { owner, setup: createSetup(sealedAlertsNative, owner) };
  return active.setup;
}

/** Register this phone only with machines listed by its active account. */
export function startSealedAlerts(owner: Owner, request: SealedAlertsRequest): void {
  const setup = setupFor(owner);
  if (!setup) return;
  nextChange = setup.start(request);
  void runSteps();
  if (!stopWatching) {
    const share = () => {
      shareNext = true;
      void runSteps();
    };
    const stopConfigs = appAtomRegistry.subscribe(environmentServerConfigsAtom, share);
    const stopListings = appAtomRegistry.subscribe(relayEnvironmentDiscovery.stateValueAtom, share);
    stopWatching = () => {
      stopConfigs();
      stopListings();
    };
  }
}

export function checkSealedAlerts(owner: Owner): void {
  const setup = setupFor(owner);
  if (!setup) return;
  nextChange ??= setup.check;
  void runSteps();
}

export function stopSealedAlerts(): void {
  if (sealedAlertsNative === null) return;
  stopWatching?.();
  stopWatching = null;
  nextChange = null;
  shareNext = false;
  cancellation ??= (active?.setup ?? createSetup(sealedAlertsNative, null)).stop;
  active = null;
  appAtomRegistry.set(sealedAlertsStatusAtom, "off");
  void runSteps();
}
