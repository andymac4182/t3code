import type { SealedPushKeys } from "@t3tools/contracts/sealedAlerts";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

interface SealedAlertsNative {
  /** One machine's keys, made the first time. The private one never leaves the keychain. */
  keysFor(environmentId: string): Promise<SealedPushKeys>;
  /** One machine's, or all of them. */
  deleteKeys(environmentId: string | null): Promise<void>;
}

/** Null where the app cannot open a sealed alert: Android, and builds older than this. */
export const sealedAlertsNative =
  Platform.OS === "ios" ? requireOptionalNativeModule<SealedAlertsNative>("T3SealedAlerts") : null;
