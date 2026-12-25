import {
  deviceEnrollmentToken,
  type ManagedAppConfigState,
  managedConnectServer,
  managedPairingDenial,
  readManagedAppConfig,
} from "@t3tools/client-runtime/managed-app-config";
import { reloadAppAsync, requireOptionalNativeModule } from "expo";
import { AppState } from "react-native";

const ManagedConfig = requireOptionalNativeModule<{
  readonly read: () => Record<string, unknown>;
}>("T3ManagedConfig");

const readNow = (): ManagedAppConfigState => readManagedAppConfig(ManagedConfig?.read());

/** What device management set when this launch began. A change takes a reload, like the server. */
export const launchManagedAppConfig = readNow();

export const managedConnectServerUrl = managedConnectServer(launchManagedAppConfig);

export const launchPairingDenial = managedPairingDenial(launchManagedAppConfig);

/** Read again each time, so a new token works without a reload. */
export const readDeviceEnrollmentToken = (relayUrl: string): string | null =>
  deviceEnrollmentToken(readNow(), relayUrl);

const needsReload = (current: ManagedAppConfigState) => {
  const withoutToken = (state: ManagedAppConfigState) =>
    JSON.stringify(
      state.status === "active"
        ? { ...state, config: { ...state.config, enrollmentToken: null } }
        : state,
    );
  return withoutToken(current) !== withoutToken(launchManagedAppConfig);
};

/** Applies settings that arrived while the app was in the background. */
export function installManagedAppConfigChanges(): () => void {
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active" && needsReload(readNow())) {
      void reloadAppAsync("Managed app settings changed");
    }
  });
  return () => subscription.remove();
}
