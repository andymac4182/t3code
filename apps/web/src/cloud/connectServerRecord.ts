import { ConnectServerRecord } from "@t3tools/client-runtime/relay";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const CONNECT_SERVER_STORAGE_KEY = "t3code:connect-server:v1";
const ConnectServerRecordJson = Schema.fromJsonString(ConnectServerRecord);
const decodeRecord = Schema.decodeOption(ConnectServerRecordJson);
const encodeRecord = Schema.encodeSync(ConnectServerRecordJson);

/** Tells this browser's other tabs that the record changed. */
export const connectServerChanges =
  typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CONNECT_SERVER_STORAGE_KEY);

export function readConnectServerRecord(): ConnectServerRecord | null {
  if (typeof window === "undefined") return null;
  try {
    const readDesktopRecord = window.desktopBridge?.getConnectServerRecord;
    const encoded = readDesktopRecord
      ? readDesktopRecord()
      : window.localStorage.getItem(CONNECT_SERVER_STORAGE_KEY);
    return encoded === null ? null : Option.getOrNull(decodeRecord(encoded));
  } catch (error) {
    console.warn("[t3-connect] could not read the saved server", error);
    return null;
  }
}

/**
 * The server this page uses, or null for the one the build came with. The relay client and Clerk
 * take their server at launch, so a change is saved and the page reloads.
 */
export const launchConnectServerRecord = readConnectServerRecord();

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

export async function saveConnectServerRecord(record: ConnectServerRecord | null): Promise<void> {
  const encoded = record === null ? null : encodeRecord(record);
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
