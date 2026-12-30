import type { getClerkInstance } from "@clerk/expo";
import {
  type CloudAccountHandlers,
  type CloudAccountSource,
  type ConnectServer,
  type ConnectServerRegistry,
  type ConnectServerSession,
  createCloudAccountService,
  ManagedRelay,
  type ManagedRelaySessionInput,
  managedRelaySessionAtom,
  removeManagedRelaySession,
  upsertManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import {
  releaseAgentAwarenessRelayTokenProvider,
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";
import { removeCloudEnvironments } from "./cloud-drafts";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

/** An account source that also gives the relay its bearer token. */
export interface CloudAccountSession extends CloudAccountSource {
  readonly readSignIn?: ManagedRelaySessionInput["readSignIn"];
  readonly readToken: () => Promise<string | null>;
  /** Runs once the account that signed out has nothing left on the relay. */
  readonly finishSignOut?: () => Promise<void>;
}

export function clerkAccountSession(
  clerk: ReturnType<typeof getClerkInstance>,
): CloudAccountSession {
  return {
    addListener: (listener) => clerk.addListener(listener),
    readSignIn: signInReader(clerk),
    readToken: async () =>
      clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null,
  };
}

// There is one native registration and one Live Activity per device. Keep them on the
// primary account (hosted when signed in, otherwise the first active custom server).
const deviceProviders = new Map<
  string,
  {
    readonly readToken: () => Promise<string | null>;
    readonly server?: ConnectServer;
  }
>();

function syncDeviceRegistration(detaching = false): void {
  const primary = appAtomRegistry.get(managedRelaySessionAtom);
  const provider = primary ? deviceProviders.get(primary.relayUrl ?? "") : undefined;
  if (provider && primary) {
    setAgentAwarenessRelayTokenProvider(provider.readToken, primary.accountId, provider.server);
  } else if (detaching) {
    releaseAgentAwarenessRelayTokenProvider();
  } else {
    setAgentAwarenessRelayTokenProvider(null);
  }
}

export function deactivateCloudRelayAccount(relayUrl?: string, detaching = false): void {
  const wasPrimary = appAtomRegistry.get(managedRelaySessionAtom)?.relayUrl === relayUrl;
  deviceProviders.delete(relayUrl ?? "");
  removeManagedRelaySession(appAtomRegistry, relayUrl);
  if (wasPrimary) syncDeviceRegistration(detaching);
}

export function activateCloudRelayAccount(
  accountId: string,
  tokenProvider: () => Promise<string | null>,
  options?: {
    readonly server?: ConnectServer;
    readonly readSignIn?: ManagedRelaySessionInput["readSignIn"];
  },
): void {
  const server = options?.server;
  deviceProviders.set(server?.url ?? "", {
    readToken: tokenProvider,
    ...(server ? { server } : {}),
  });
  upsertManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: tokenProvider,
    ...(server ? { relayUrl: server.url, serverName: server.name } : {}),
    ...(options?.readSignIn ? { readSignIn: options.readSignIn } : {}),
  });
  if (appAtomRegistry.get(managedRelaySessionAtom)?.accountId === accountId)
    syncDeviceRegistration();
}

/** The plain session token only says who is signed in. Fresh, so a sign-out elsewhere shows. */
const signInReader = (clerk: ReturnType<typeof getClerkInstance>) => () => {
  const { session } = clerk;
  return session
    ? { id: session.id, readToken: () => session.getToken({ skipCache: true }) }
    : null;
};

const cleanUpCloudAccount = async (
  source: CloudAccountSession,
  accountId: string | null,
  wasActive: boolean,
  relayUrl: string | null = null,
) => {
  const removal = await runAtomCommand(
    appAtomRegistry,
    removeCloudEnvironments,
    { accountId, relayUrl },
    {
      reportFailure: false,
      reportDefect: false,
    },
  );
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
  const results = await Promise.all([
    settleAsyncResult(() =>
      runtime.runPromiseExit(
        ManagedRelay.ManagedRelayClient.pipe(
          Effect.flatMap((client) =>
            relayUrl === null
              ? client.resetTokenCache
              : ManagedRelay.resolveManagedRelayClient(client, relayUrl).pipe(
                  Effect.flatMap((sibling) => sibling.resetTokenCache),
                ),
          ),
        ),
      ),
    ),
    ...(wasActive
      ? [
          settleAsyncResult(() =>
            runtime.runPromiseExit(
              unregisterAgentAwarenessDeviceForCurrentUser(source.readToken, relayUrl ?? undefined),
            ),
          ),
        ]
      : []),
  ]);
  for (const result of results) {
    reportAtomCommandResult(result, { label: "cloud account cleanup" });
  }
  if (source.finishSignOut) {
    reportAtomCommandResult(await settlePromise(source.finishSignOut), {
      label: "cloud account token revocation",
    });
  }
};

const prepareCloudAccount =
  (relayUrl: string | null): NonNullable<CloudAccountHandlers<CloudAccountSession>["prepare"]> =>
  async ({ source, accountId, isCurrent }) => {
    const storedAccount = await getComposerCloudAccountId(relayUrl);
    if (storedAccount !== null && storedAccount !== accountId) {
      await cleanUpCloudAccount(source, storedAccount, false, relayUrl);
    }
    if (!isCurrent()) return;
    await restoreCloudComposerDrafts(accountId, relayUrl);
  };

export const cloudAccountService = createCloudAccountService<CloudAccountSession>({
  deactivate: () => deactivateCloudRelayAccount(undefined),
  // Detaching is not a sign-out: the user is usually still signed in, so keep
  // lock-screen activities and the persisted registration for the next attach.
  detach: () => deactivateCloudRelayAccount(undefined, true),
  // A not-yet-presented onboarding request belongs to the account that left.
  onSignOutTransition: clearConnectOnboardingRequest,
  cleanUp: ({ source, accountId, wasActive }) =>
    cleanUpCloudAccount(source, accountId, wasActive, null),
  prepare: prepareCloudAccount(null),
  activate: ({ source, accountId, isAccountTransition }) => {
    activateCloudRelayAccount(
      accountId,
      source.readToken,
      source.readSignIn ? { readSignIn: source.readSignIn } : {},
    );
    // Issued after cleanup so the sheet never lists the previous account's environments.
    if (isAccountTransition) requestConnectOnboarding(accountId);
  },
});

const customServerAttachments = new Map<
  string,
  { readonly session: ConnectServerSession; readonly detach: () => void }
>();
let customServersStarted = false;

function syncCustomServerSessions(registry: ConnectServerRegistry): void {
  const active = new Map(
    registry.getSessions().map((session) => [session.server.url, session] as const),
  );
  for (const [url, attached] of customServerAttachments) {
    if (!active.has(url)) {
      attached.detach();
      customServerAttachments.delete(url);
    }
  }
  for (const [url, session] of active) {
    if (customServerAttachments.has(url)) continue;
    const service = createCloudAccountService<ConnectServerSession>({
      deactivate: () => deactivateCloudRelayAccount(url),
      detach: () => deactivateCloudRelayAccount(url),
      cleanUp: ({ source, accountId, wasActive }) =>
        cleanUpCloudAccount(source, accountId, wasActive, url),
      prepare: prepareCloudAccount(url),
      activate: ({ source, accountId }) =>
        activateCloudRelayAccount(accountId, source.readToken, {
          server: source.server,
        }),
    });
    customServerAttachments.set(url, { session, detach: service.attach(session) });
  }
}

export function attachConnectServerSessions(registry: ConnectServerRegistry): void {
  if (customServersStarted) return;
  customServersStarted = true;
  syncCustomServerSessions(registry);
  registry.subscribe(() => syncCustomServerSessions(registry));
}
