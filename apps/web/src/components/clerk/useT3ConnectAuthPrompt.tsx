import { useClerk } from "@clerk/react";

import { supportsConnectServers } from "../../cloud/connectServerRecord";
import { usesClerk } from "../../cloud/publicConfig";
import { isElectron } from "../../env";
import { openConnectServerDialog } from "../cloud/connectServerDialogStore";
import { resolveClerkSignInProps } from "./authRedirect";
import { retryClerkLoad } from "./clerkLoadFailure";

/** Sign-in at the server the build came with. */
export function useClerkAuthPrompt() {
  const clerk = useClerk();
  const openAuthPrompt = () => {
    if (clerk.status === "error") {
      retryClerkLoad();
      return;
    }
    clerk.openSignIn(resolveClerkSignInProps(window.location.href, isElectron));
  };
  return { openAuthPrompt };
}

const connectServerAuthPrompt = { openAuthPrompt: () => openConnectServerDialog("sign-in") };
const chooseServerAuthPrompt = { openAuthPrompt: () => openConnectServerDialog("choose") };

/** What every T3 Connect sign-in button opens. The user picks where, if there is a choice. */
export const useT3ConnectAuthPrompt = !usesClerk
  ? () => connectServerAuthPrompt
  : supportsConnectServers()
    ? () => chooseServerAuthPrompt
    : useClerkAuthPrompt;
