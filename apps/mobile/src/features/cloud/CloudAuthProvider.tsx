import { ClerkProvider, getClerkInstance } from "@clerk/expo";
import { resourceCache } from "@clerk/expo/resource-cache";
import { tokenCache } from "@clerk/expo/token-cache";
import { reloadAppAsync } from "expo";
import type { ReactNode } from "react";

import { whenProtectedDataAvailable } from "../../lib/protectedData";
import {
  attachConnectServerSessions,
  clerkAccountSession,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import { connectServerRegistry } from "./connectServerSession";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

const cloudConfig = resolveCloudPublicConfig();
const publishableKey = cloudConfig.relay.url ? cloudConfig.clerk.publishableKey : null;

if (!hasCloudPublicConfig()) {
  // The device has not been unlocked since it started, so this launch could not read which server
  // is in use. Start again once it can.
  void whenProtectedDataAvailable().then(() => reloadAppAsync("Device unlocked"));
} else {
  // Attach all saved custom servers (and listen for live additions/removals).
  attachConnectServerSessions(connectServerRegistry);
  if (publishableKey) {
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
    // Without hosted cloud config no hosted account can ever activate.
    deactivateCloudRelayAccount(undefined);
  }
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
