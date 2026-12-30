import { usableConnectServerRecord } from "@t3tools/client-runtime/managed-app-config";
import {
  type ConnectServerRecord,
  decodeConnectServerRecords,
  encodeConnectServerRecords,
  updateConnectServerRecord,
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
    return records.filter(
      (record) => usableConnectServerRecord(record, managedConnectServerUrl) !== null,
    );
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

export async function saveConnectServerRecords(
  records: ReadonlyArray<ConnectServerRecord>,
): Promise<void> {
  // The registry only sees the organization's server on a managed device. A token
  // refresh or sign-out there must leave the other accounts intact for a later launch.
  let next = records;
  if (managedConnectServerUrl !== undefined) {
    if (
      managedConnectServerUrl === null ||
      records.some((entry) => entry.server.url !== managedConnectServerUrl)
    ) {
      throw new Error("This device cannot save a sign-in for that server.");
    }
    const saved = await SecureStore.getItemAsync(CONNECT_SERVER_KEY, CONNECT_SERVER_OPTIONS);
    const existing = saved === null ? [] : decodeConnectServerRecords(saved);
    if (existing === null) throw new Error("Could not read the saved Connect accounts.");
    next = updateConnectServerRecord(existing, managedConnectServerUrl, records[0] ?? null);
  }
  const encoded = encodeConnectServerRecords(next);
  if (encoded === null) {
    await SecureStore.deleteItemAsync(CONNECT_SERVER_KEY, CONNECT_SERVER_OPTIONS);
    return;
  }
  await SecureStore.setItemAsync(CONNECT_SERVER_KEY, encoded, CONNECT_SERVER_OPTIONS);
}
