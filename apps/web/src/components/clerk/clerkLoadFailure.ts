import { useClerk } from "@clerk/react";

import { usesClerk } from "../../cloud/publicConfig";

export const useClerkLoadFailed = usesClerk ? () => useClerk().status === "error" : () => false;

export function retryClerkLoad() {
  // Clerk never retries a failed script load. managedAuth starts it over when the
  // network returns; for any other failure a reload is the only recovery.
  window.location.reload();
}
