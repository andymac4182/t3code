import { useAuth, useUser } from "@clerk/expo";
import { connectServerAccountId } from "@t3tools/client-runtime/relay";
import { useSyncExternalStore } from "react";

import { connectServerSession } from "./connectServerSession";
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

const subscribeToConnectServer = (onChange: () => void) =>
  connectServerSession?.subscribe(onChange) ?? (() => {});
const readConnectServerAccount = () => connectServerSession?.getAccount() ?? null;

function useConnectServerAccount(): CloudAccount {
  const account = useSyncExternalStore(subscribeToConnectServer, readConnectServerAccount);
  if (connectServerSession === null || account === null) return NO_ACCOUNT;
  return {
    isLoaded: true,
    isSignedIn: true,
    userId: connectServerAccountId(connectServerSession.server, account),
    getToken: connectServerSession.readToken,
  };
}

const useConnectServerEmail = () =>
  useSyncExternalStore(subscribeToConnectServer, readConnectServerAccount)?.email ?? undefined;

// Clerk's hooks throw without its provider, which only mounts for the server the build came with.
// That is settled at launch, so a component calls the same hooks for as long as it lives.
const usesClerk = resolveCloudPublicConfig().clerk.publishableKey !== null;
export const useCloudAccount = usesClerk ? useClerkAccount : useConnectServerAccount;
export const useCloudAccountEmail = usesClerk ? useClerkEmail : useConnectServerEmail;
