import { useAuth } from "@clerk/react";
import type { ConnectServerAccount, ConnectServerSession } from "@t3tools/client-runtime/relay";
import { useSyncExternalStore } from "react";

import { connectServerRegistry } from "./connectServerSession";
import { resolveRelayClerkTokenOptions, usesClerk } from "./publicConfig";

/** The T3 Connect account, whichever server it is on. `isSignedIn` is undefined until it loads. */
export interface CloudAccount {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly userId: string | null | undefined;
  readonly getToken: () => Promise<string | null>;
  /** Signs out and stays on this page. */
  readonly signOut: () => Promise<void>;
}

const subscribeRegistry = (onChange: () => void) => connectServerRegistry.subscribe(onChange);
const readSessions = (): ReadonlyArray<ConnectServerSession> => connectServerRegistry.getSessions();

/** All custom T3 Connect servers currently saved on this device (signed in or signed out). */
export const useConnectServerSessions = (): ReadonlyArray<ConnectServerSession> =>
  useSyncExternalStore(subscribeRegistry, readSessions);

/** Account of one custom server (or the first signed-in/saved custom server when omitted). */
export function useConnectServerAccount(serverUrl?: string): ConnectServerAccount | null {
  const sessions = useConnectServerSessions();
  const target =
    serverUrl !== undefined
      ? sessions.find((session) => session.server.url === serverUrl)
      : (sessions.find((session) => session.getAccount() !== null) ?? sessions[0]);
  return target?.getAccount() ?? null;
}

function useClerkAccount(options?: { readonly treatPendingAsSignedOut?: boolean }): CloudAccount {
  const { isLoaded, isSignedIn, userId, getToken, signOut } = useAuth(options);
  return {
    isLoaded,
    isSignedIn,
    userId,
    getToken: () => getToken(resolveRelayClerkTokenOptions()),
    signOut: () => signOut({ redirectUrl: window.location.href }),
  };
}

function useConnectServerCloudAccount(): CloudAccount {
  const sessions = useConnectServerSessions();
  const signedIn = sessions.find((session) => session.getAccount() !== null) ?? null;
  const account = signedIn?.getAccount() ?? null;
  return {
    isLoaded: true,
    isSignedIn: account !== null,
    // A linked environment reports its owner by this ID, so it stays the server's own.
    userId: account?.subject ?? null,
    getToken: async () => (await signedIn?.readToken()) ?? null,
    signOut: async () => await signedIn?.signOut(),
  };
}

// Settled at launch, so a component calls the same hooks for as long as it lives. When Clerk is
// configured, useCloudAccount represents the hosted T3 Connect account while custom servers run
// alongside it via useConnectServerSessions().
export const useCloudAccount = usesClerk ? useClerkAccount : useConnectServerCloudAccount;
