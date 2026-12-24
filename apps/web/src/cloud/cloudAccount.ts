import { useAuth } from "@clerk/react";
import { useSyncExternalStore } from "react";

import { launchConnectServerRecord } from "./connectServerRecord";
import { connectServerSession } from "./connectServerSession";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

/** The T3 Connect account, whichever server it is on. `isSignedIn` is undefined until it loads. */
export interface CloudAccount {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly userId: string | null | undefined;
  readonly getToken: () => Promise<string | null>;
  /** Signs out and stays on this page. */
  readonly signOut: () => Promise<void>;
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

const subscribe = (onChange: () => void) => connectServerSession?.subscribe(onChange) ?? (() => {});
const readAccount = () => connectServerSession?.getAccount() ?? null;

export const useConnectServerAccount = () => useSyncExternalStore(subscribe, readAccount);

function useConnectServerCloudAccount(): CloudAccount {
  const account = useConnectServerAccount();
  return {
    isLoaded: true,
    isSignedIn: account !== null,
    // A linked environment reports its owner by this ID, so it stays the server's own.
    userId: account?.subject ?? null,
    getToken: async () => (await connectServerSession?.readToken()) ?? null,
    signOut: async () => await connectServerSession?.signOut(),
  };
}

// Clerk's hooks throw without its provider, which only mounts for the server the build came with.
// That is settled at launch, so a component calls the same hooks for as long as it lives.
export const useCloudAccount =
  launchConnectServerRecord === null ? useClerkAccount : useConnectServerCloudAccount;
