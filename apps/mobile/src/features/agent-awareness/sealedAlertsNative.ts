import type { SealedPushKeys } from "@t3tools/contracts/sealedAlerts";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

interface SealedAlertsNative {
  /** Makes the keys the first time. The private one never leaves the keychain. */
  keys(): Promise<SealedPushKeys>;
  deleteKeys(): Promise<void>;
}

/** Null where the app cannot open a sealed alert: Android, and builds older than this. */
export const sealedAlertsNative =
  Platform.OS === "ios" ? requireOptionalNativeModule<SealedAlertsNative>("T3SealedAlerts") : null;
