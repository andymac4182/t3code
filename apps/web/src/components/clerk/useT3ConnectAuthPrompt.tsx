import { useClerk } from "@clerk/react";

import { connectServerSession } from "../../cloud/connectServerSession";
import { isElectron } from "../../env";
import { openConnectServerDialog } from "../cloud/connectServerDialogStore";
import { resolveClerkSignInProps } from "./authRedirect";
import { retryClerkLoad } from "./clerkLoadFailure";

function useClerkAuthPrompt() {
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

// Settled at launch: Clerk's hook throws while the user's own server is in use.
export const useT3ConnectAuthPrompt = connectServerSession
  ? () => connectServerAuthPrompt
  : useClerkAuthPrompt;
