import { useAuth, useUser } from "@clerk/expo";
import {
  connectServerAccountId,
  type ConnectServerAccount,
  type ConnectServerSession,
} from "@t3tools/client-runtime/relay";
import { useSyncExternalStore } from "react";

import { connectServerRegistry } from "./connectServerSession";
import {
  hasCloudPublicConfig,
  resolveCloudPublicConfig,
  resolveRelayClerkTokenOptions,
} from "./publicConfig";

/** The T3 Connect account, whichever server it is on. `isSignedIn` is undefined until it loads. */
export interface CloudAccount {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly userId: string | null | undefined;
  readonly getToken: () => Promise<string | null>;
}

const NO_ACCOUNT: CloudAccount = {
  isLoaded: hasCloudPublicConfig(),
  isSignedIn: hasCloudPublicConfig() ? false : undefined,
  userId: null,
  getToken: async () => null,
};

const subscribeRegistry = (onChange: () => void) => connectServerRegistry.subscribe(onChange);
const readSessions = (): ReadonlyArray<ConnectServerSession> => connectServerRegistry.getSessions();

/** All custom T3 Connect servers saved on this device (signed in or signed out). */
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

function useClerkAccount(): CloudAccount {
  const { isLoaded, isSignedIn, userId, getToken } = useAuth({ treatPendingAsSignedOut: false });
  return {
    isLoaded,
    isSignedIn,
    userId,
    getToken: () => getToken(resolveRelayClerkTokenOptions()),
  };
}

const useClerkEmail = () => useUser().user?.primaryEmailAddress?.emailAddress;

function useCustomServerCloudAccount(): CloudAccount {
  const sessions = useConnectServerSessions();
  const signedIn = sessions.find((session) => session.getAccount() !== null) ?? null;
  const account = signedIn?.getAccount() ?? null;
  if (signedIn === null || account === null) return NO_ACCOUNT;
  return {
    isLoaded: true,
    isSignedIn: true,
    userId: connectServerAccountId(signedIn.server, account),
    getToken: signedIn.readToken,
  };
}

const useCustomServerEmail = () => useConnectServerAccount()?.email ?? undefined;

// Clerk's hooks throw without its provider, which mounts whenever hosted config is present.
const usesClerk = resolveCloudPublicConfig().clerk.publishableKey !== null;
export const useCloudAccount = usesClerk ? useClerkAccount : useCustomServerCloudAccount;
export const useCloudAccountEmail = usesClerk ? useClerkEmail : useCustomServerEmail;
