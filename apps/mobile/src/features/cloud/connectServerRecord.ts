import { usableConnectServerRecord } from "@t3tools/client-runtime/managed-app-config";
import {
  type ConnectServerRecord,
  decodeConnectServerRecords,
  encodeConnectServerRecords,
} from "@t3tools/client-runtime/relay";
import * as SecureStore from "expo-secure-store";

import { managedConnectServerUrl } from "../../lib/managedAppConfig";
import { isProtectedDataAvailableSync } from "../../lib/protectedData";

const CONNECT_SERVER_KEY = "t3code.cloud.connect-server";
// A push can launch the app behind the lock screen. Refresh tokens change with each use, so a
// device restored from a backup must not share them.
const CONNECT_SERVER_OPTIONS = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

function readLaunchRecords(): ReadonlyArray<ConnectServerRecord> | "unreadable" {
  try {
    const encoded = SecureStore.getItem(CONNECT_SERVER_KEY, CONNECT_SERVER_OPTIONS);
    const records = encoded === null ? [] : (decodeConnectServerRecords(encoded) ?? []);
    if (managedConnectServerUrl !== undefined) {
      // On MDM-managed devices, only the organization's server is usable.
      const matched = records.find((entry) => entry.server.url === managedConnectServerUrl) ?? null;
      const usable = usableConnectServerRecord(matched, managedConnectServerUrl);
      return usable === null ? [] : [usable];
    }
    return records;
  } catch (error) {
    // Before the first unlock the choice is unknown, and assuming T3's server would sign out of
    // the user's own.
    if (!isProtectedDataAvailableSync()) return "unreadable";
    console.warn("[t3-connect] could not read the saved servers", error);
    return [];
  }
}

/** Saved custom T3 Connect servers at launch, or "unreadable" before first unlock. */
export const launchConnectServerRecords = readLaunchRecords();

/** First saved custom server at launch, kept for compatibility with single-server helpers. */
export const launchConnectServerRecord: ConnectServerRecord | "unreadable" | null =
  launchConnectServerRecords === "unreadable"
    ? "unreadable"
    : (launchConnectServerRecords[0] ?? null);

export async function saveConnectServerRecords(
  records: ReadonlyArray<ConnectServerRecord>,
): Promise<void> {
  const encoded = encodeConnectServerRecords(records);
  if (encoded === null) {
    await SecureStore.deleteItemAsync(CONNECT_SERVER_KEY, CONNECT_SERVER_OPTIONS);
    return;
  }
  await SecureStore.setItemAsync(CONNECT_SERVER_KEY, encoded, CONNECT_SERVER_OPTIONS);
}

export async function saveConnectServerRecord(record: ConnectServerRecord | null): Promise<void> {
  await saveConnectServerRecords(record === null ? [] : [record]);
}
