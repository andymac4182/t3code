import { useClerk } from "@clerk/react";

import { connectServerSession } from "../../cloud/connectServerSession";

// The user's own server has no Clerk, and no provider for its hook. Settled at launch.
export const useClerkLoadFailed = connectServerSession
  ? () => false
  : () => useClerk().status === "error";

export function retryClerkLoad() {
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
