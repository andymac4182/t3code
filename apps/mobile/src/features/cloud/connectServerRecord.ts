import { usableConnectServerRecord } from "@t3tools/client-runtime/managed-app-config";
import { ConnectServerRecord } from "@t3tools/client-runtime/relay";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureStore from "expo-secure-store";

import { managedConnectServerUrl } from "../../lib/managedAppConfig";
import { isProtectedDataAvailableSync } from "../../lib/protectedData";

const CONNECT_SERVER_KEY = "t3code.cloud.connect-server";
// A push can launch the app behind the lock screen. Refresh tokens change with each use, so a
// device restored from a backup must not share them.
const CONNECT_SERVER_OPTIONS = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

const ConnectServerRecordJson = Schema.fromJsonString(ConnectServerRecord);
const decodeRecord = Schema.decodeOption(ConnectServerRecordJson);
const encodeRecord = Schema.encodeSync(ConnectServerRecordJson);

function readLaunchRecord(): ConnectServerRecord | "unreadable" | null {
  try {
    const encoded = SecureStore.getItem(CONNECT_SERVER_KEY, CONNECT_SERVER_OPTIONS);
    const record = encoded === null ? null : Option.getOrNull(decodeRecord(encoded));
    // The organization's server replaces the one the user chose, which stays saved until they
    // sign in to it.
    return usableConnectServerRecord(record, managedConnectServerUrl);
  } catch (error) {
    // Before the first unlock the choice is unknown, and assuming T3's server would sign out of
    // the user's own.
    if (!isProtectedDataAvailableSync()) return "unreadable";
    console.warn("[t3-connect] could not read the saved server", error);
    return null;
  }
}

/**
 * The server this launch uses, or null for the one the build came with. The relay client, Clerk and
 * push registration all take their server at launch, so a change is saved and the app reloads.
 */
export const launchConnectServerRecord = readLaunchRecord();

export async function saveConnectServerRecord(record: ConnectServerRecord | null): Promise<void> {
  if (record === null) {
    await SecureStore.deleteItemAsync(CONNECT_SERVER_KEY, CONNECT_SERVER_OPTIONS);
    return;
  }
  await SecureStore.setItemAsync(CONNECT_SERVER_KEY, encodeRecord(record), CONNECT_SERVER_OPTIONS);
}
