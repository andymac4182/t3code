import { useClerk } from "@clerk/react";

import { usesClerk } from "../../cloud/publicConfig";

export const useClerkLoadFailed = usesClerk ? () => useClerk().status === "error" : () => false;

export function retryClerkLoad() {
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
