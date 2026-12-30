import {
  type ConnectServerRecord,
  decodeConnectServerRecords,
  encodeConnectServerRecords,
} from "@t3tools/client-runtime/relay";

const CONNECT_SERVER_STORAGE_KEY = "t3code:connect-server:v1";

/** Tells this browser's other tabs that the saved custom server list changed. */
export const connectServerChanges =
  typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CONNECT_SERVER_STORAGE_KEY);

export function readConnectServerRecords(): ReadonlyArray<ConnectServerRecord> {
  if (typeof window === "undefined") return [];
  try {
    const readDesktopRecord = window.desktopBridge?.getConnectServerRecord;
    const encoded = readDesktopRecord
      ? readDesktopRecord()
      : window.localStorage.getItem(CONNECT_SERVER_STORAGE_KEY);
    return encoded === null ? [] : (decodeConnectServerRecords(encoded) ?? []);
  } catch (error) {
    console.warn("[t3-connect] could not read the saved servers", error);
    return [];
  }
}

/** Custom T3 Connect servers already saved when this page loaded. */
export const launchConnectServerRecords = readConnectServerRecords();

/**
 * Whether signing in to a server the user names can work here. An older desktop app cannot receive
 * the browser's answer, and a page without a secure context has no Web Crypto to ask with.
 */
export function supportsConnectServers(): boolean {
  if (typeof window === "undefined") return false;
  return window.desktopBridge === undefined
    ? window.isSecureContext
    : window.desktopBridge.receiveConnectServerCallback !== undefined;
}

export async function saveConnectServerRecords(
  records: ReadonlyArray<ConnectServerRecord>,
): Promise<void> {
  const encoded = encodeConnectServerRecords(records);
  const saveDesktopRecord = window.desktopBridge?.setConnectServerRecord;
  if (saveDesktopRecord) {
    if (!(await saveDesktopRecord(encoded))) {
      throw new Error("This computer has no secure storage for the sign-in.");
    }
  } else if (encoded === null) {
    window.localStorage.removeItem(CONNECT_SERVER_STORAGE_KEY);
  } else {
    window.localStorage.setItem(CONNECT_SERVER_STORAGE_KEY, encoded);
  }
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel only reaches its own origin
  connectServerChanges?.postMessage(null);
}
