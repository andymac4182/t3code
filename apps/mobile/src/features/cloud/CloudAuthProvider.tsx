import { ClerkProvider, getClerkInstance } from "@clerk/expo";
import { resourceCache } from "@clerk/expo/resource-cache";
import { tokenCache } from "@clerk/expo/token-cache";
import { reloadAppAsync } from "expo";
import type { ReactNode } from "react";

import { whenProtectedDataAvailable } from "../../lib/protectedData";
import {
  clerkAccountSession,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import { connectServerSession } from "./connectServerSession";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

const cloudConfig = resolveCloudPublicConfig();
// Settled at launch: null when the build has no cloud config or the user chose another server.
const publishableKey = cloudConfig.relay.url ? cloudConfig.clerk.publishableKey : null;

if (!hasCloudPublicConfig()) {
  // The device has not been unlocked since it started, so this launch could not read which server
  // is in use. Start again once it can.
  void whenProtectedDataAvailable().then(() => reloadAppAsync("Device unlocked"));
} else if (connectServerSession) {
  cloudAccountService.attach(connectServerSession);
} else if (publishableKey) {
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription. Clerk
  // reads the resource cache only when this creates the singleton; without
  // it, a launch load that fails offline is never retried.
  cloudAccountService.attach(
    clerkAccountSession(
      getClerkInstance({ publishableKey, __experimental_resourceCache: resourceCache }),
    ),
  );
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  if (!publishableKey) {
    return props.children;
  }

  return (
    <ClerkProvider
      publishableKey={publishableKey}
      tokenCache={tokenCache}
      __experimental_resourceCache={resourceCache}
    >
      {props.children}
    </ClerkProvider>
  );
}
