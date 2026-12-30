import type { Clerk } from "@clerk/clerk-js";
import { useClerk } from "@clerk/react";
import { clerkUIScriptUrl } from "@clerk/react/internal";
import {
  type CloudAccountSource,
  type ConnectServerSession,
  createCloudAccountService,
  isClientFromClerkApi,
  ManagedRelay,
  type ManagedRelaySessionInput,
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
import { useEffect, type ReactNode } from "react";

import { environmentCatalog } from "../connection/catalog";
import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { connectServerRegistry } from "./connectServerSession";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

export function deactivateManagedRelayAuthentication(relayUrl?: string): void {
  removeManagedRelaySession(appAtomRegistry, relayUrl);
}

export function activateManagedRelayAuthentication(
  accountId: string,
  readClerkToken: () => Promise<string | null>,
  options?: Pick<ManagedRelaySessionInput, "relayUrl" | "serverName" | "readSignIn">,
): void {
  upsertManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken,
    ...options,
  });
}

/** An account source that also gives the relay its bearer token. */
interface CloudAccountSession extends CloudAccountSource {
  readonly readSignIn?: ManagedRelaySessionInput["readSignIn"];
  readonly readToken: () => Promise<string | null>;
  /** Runs once the account that signed out has nothing left on this device. */
  readonly finishSignOut?: () => Promise<void>;
}

type ClerkInstance = ReturnType<typeof useClerk>;

function clerkAccountSession(clerk: ClerkInstance): CloudAccountSession {
  return {
    addListener: (listener) => clerk.addListener(listener),
    readSignIn: signInReader(clerk),
    readToken: async () =>
      clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null,
  };
}

/** The plain session token only says who is signed in. Fresh, so a sign-out elsewhere shows. */
const signInReader = (clerk: ClerkInstance) => () => {
  const { session } = clerk;
  return session
    ? { id: session.id, readToken: () => session.getToken({ skipCache: true }) }
    : null;
};

let restoredAccountId: string | null = null;

/** A saved sign-in that loaded late looks like a new one: signed out, then an account. */
export const isRestoredAccount = (accountId: string) => accountId === restoredAccountId;

// A failed route removal fails the switch, so the next account never activates over the old routes.
async function cleanUpManagedRelayAccount({
  source,
  relayUrl,
}: {
  readonly source: CloudAccountSession;
  /** `null` = hosted T3 Connect only; `string` = that custom server only. */
  readonly relayUrl: string | null;
}): Promise<void> {
  if (relayUrl === null) restoredAccountId = null;
  const [removal, tokenReset] = await Promise.all([
    runAtomCommand(appAtomRegistry, environmentCatalog.removeRelayEnvironments, relayUrl, {
      reportFailure: false,
      reportDefect: false,
    }),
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
  ]);
  reportAtomCommandResult(tokenReset, { label: "cloud account cleanup" });
  if (source.finishSignOut) {
    reportAtomCommandResult(await settlePromise(source.finishSignOut), {
      label: "cloud account token revocation",
    });
  }
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
}

const managedRelayAccountService = createCloudAccountService<CloudAccountSession>({
  deactivate: () => deactivateManagedRelayAuthentication(undefined),
  detach: () => deactivateManagedRelayAuthentication(undefined),
  cleanUp: ({ source }) => cleanUpManagedRelayAccount({ source, relayUrl: null }),
  activate: ({ source, accountId }) =>
    activateManagedRelayAuthentication(
      accountId,
      source.readToken,
      source.readSignIn ? { readSignIn: source.readSignIn } : {},
    ),
});

const CLERK_RELOAD_RETRY_MS = 2_000;
const CLERK_RELOAD_MAX_RETRY_MS = 30_000;

/**
 * clerk-js never asks again after an offline launch. Without its scripts the first
 * load fails and has to run again; with them it finishes signed out, and loading
 * again brings the client back without selecting a session.
 */
async function restoreClerkSignIn(clerk: ClerkInstance): Promise<void> {
  // Neither reload call is public API. If a Clerk update drops one, trying again cannot help.
  if (!clerk.loaded) {
    // Only a failed load may start over; a second one next to a running load would load Clerk twice.
    if (clerk.status === "error") {
      const loader = clerk as ClerkInstance & {
        readonly options: { __internal_clerkUIUrl?: string };
        readonly getEntryChunks?: () => Promise<void>;
      };
      if (!loader.getEntryChunks) return;
      // Without an address, @clerk/electron hands back its first failed script load for good.
      loader.options.__internal_clerkUIUrl = clerkUIScriptUrl({
        publishableKey: clerk.publishableKey,
      });
      await loader.getEntryChunks();
    }
    if (!clerk.loaded) throw new Error("Clerk has not loaded yet.");
  }
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- Clerk's client, not an environment RPC client
  const readClient = () => clerk.client;
  const answeredSignedOut =
    isClientFromClerkApi(readClient()) && readClient().signedInSessions.length === 0;
  if (clerk.session || answeredSignedOut) return;
  // useClerk() returns a wrapper that cannot reload; the global instance can.
  const { Clerk: loaded } = globalThis as unknown as {
    readonly Clerk: Partial<Pick<Clerk, "__internal_reloadInitialResources">>;
  };
  if (!loaded.__internal_reloadInitialResources) return;
  await loaded.__internal_reloadInitialResources();
  const reloaded = readClient();
  // A refused reload can resolve like an empty one, but Clerk's API always answers with a client.
  if (!isClientFromClerkApi(reloaded)) throw new Error("Clerk's API did not answer.");
  const session =
    reloaded.signedInSessions.find(({ id }) => id === reloaded.lastActiveSessionId) ??
    reloaded.signedInSessions[0];
  if (!session || clerk.session) return;
  restoredAccountId = session.user.id;
  try {
    await clerk.setActive({ session: session.id });
  } catch (error) {
    restoredAccountId = null;
    throw error;
  }
}

function restoreSignInWhenOnline(clerk: ClerkInstance): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let queue = Promise.resolve();
  const restore = (retryDelayMs: number) => {
    queue = queue.then(async () => {
      clearTimeout(retry);
      if (stopped || !navigator.onLine) return;
      const result = await settlePromise(() => restoreClerkSignIn(clerk));
      if (result._tag === "Success" || stopped) return;
      retry = setTimeout(
        () => restore(Math.min(retryDelayMs * 2, CLERK_RELOAD_MAX_RETRY_MS)),
        retryDelayMs,
      );
    });
  };
  const onOnline = () => restore(CLERK_RELOAD_RETRY_MS);
  window.addEventListener("online", onOnline);
  return () => {
    stopped = true;
    clearTimeout(retry);
    window.removeEventListener("online", onOnline);
  };
}

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  // ClerkProvider creates the Clerk instance and owns its lifetime, so the
  // account service observes it for as long as this provider is mounted.
  const clerk = useClerk();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the Clerk instance to the managed relay account service for the provider's lifetime
  useEffect(() => managedRelayAccountService.attach(clerkAccountSession(clerk)), [clerk]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the browser's online event to finish a sign-in load that failed offline
  useEffect(() => restoreSignInWhenOnline(clerk), [clerk]);
  return children;
}

const customServerAttachments = new Map<
  string,
  { readonly session: ConnectServerSession; readonly detach: () => void }
>();
let customServersStarted = false;

function syncCustomServerSessions(): void {
  const active = new Map(
    connectServerRegistry.getSessions().map((session) => [session.server.url, session] as const),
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
      deactivate: () => deactivateManagedRelayAuthentication(url),
      detach: () => deactivateManagedRelayAuthentication(url),
      cleanUp: ({ source }) => cleanUpManagedRelayAccount({ source, relayUrl: url }),
      activate: ({ source, accountId }) =>
        activateManagedRelayAuthentication(accountId, source.readToken, {
          relayUrl: url,
          serverName: source.server.name,
        }),
    });
    customServerAttachments.set(url, { session, detach: service.attach(session) });
  }
}

/** Attaches all saved custom T3 Connect servers and tracks additions/removals live. */
export function attachConnectServerSessions(): void {
  if (customServersStarted) return;
  customServersStarted = true;
  syncCustomServerSessions();
  connectServerRegistry.subscribe(syncCustomServerSessions);
}
