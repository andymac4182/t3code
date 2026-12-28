import type { getClerkInstance } from "@clerk/expo";
import {
  type CloudAccountSource,
  type ConnectServerRegistry,
  type ConnectServerSession,
  createCloudAccountService,
  ManagedRelay,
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
  readonly readToken: () => Promise<string | null>;
  /** Runs once the account that signed out has nothing left on the relay. */
  readonly finishSignOut?: () => Promise<void>;
}

export function clerkAccountSession(
  clerk: ReturnType<typeof getClerkInstance>,
): CloudAccountSession {
  return {
    addListener: (listener) => clerk.addListener(listener),
    readToken: async () =>
      clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null,
  };
}

export function deactivateCloudRelayAccount(relayUrl?: string): void {
  if (relayUrl === undefined) setAgentAwarenessRelayTokenProvider(null);
  removeManagedRelaySession(appAtomRegistry, relayUrl);
}

export function activateCloudRelayAccount(
  accountId: string,
  tokenProvider: () => Promise<string | null>,
  options?: { readonly relayUrl?: string; readonly serverName?: string },
): void {
  if (options?.relayUrl === undefined) {
    setAgentAwarenessRelayTokenProvider(tokenProvider, accountId);
  }
  upsertManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: tokenProvider,
    ...(options?.relayUrl !== undefined ? { relayUrl: options.relayUrl } : {}),
    ...(options?.serverName !== undefined ? { serverName: options.serverName } : {}),
  });
}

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
    ...(wasActive && relayUrl === null
      ? [
          settleAsyncResult(() =>
            runtime.runPromiseExit(unregisterAgentAwarenessDeviceForCurrentUser(source.readToken)),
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

export const cloudAccountService = createCloudAccountService<CloudAccountSession>({
  deactivate: () => deactivateCloudRelayAccount(undefined),
  // Detaching is not a sign-out: the user is usually still signed in, so keep
  // lock-screen activities and the persisted registration for the next attach.
  detach: () => {
    releaseAgentAwarenessRelayTokenProvider();
    removeManagedRelaySession(appAtomRegistry, undefined);
  },
  // A not-yet-presented onboarding request belongs to the account that left.
  onSignOutTransition: clearConnectOnboardingRequest,
  cleanUp: ({ source, accountId, wasActive }) =>
    cleanUpCloudAccount(source, accountId, wasActive, null),
  prepare: async ({ source, accountId, isCurrent }) => {
    const storedAccount = await getComposerCloudAccountId();
    if (storedAccount !== null && storedAccount !== accountId) {
      await cleanUpCloudAccount(source, storedAccount, false, null);
    }
    if (!isCurrent()) return;
    await restoreCloudComposerDrafts(accountId);
  },
  activate: ({ source, accountId, isAccountTransition }) => {
    activateCloudRelayAccount(accountId, source.readToken);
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
      activate: ({ source, accountId }) =>
        activateCloudRelayAccount(accountId, source.readToken, {
          relayUrl: url,
          serverName: source.server.name,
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
