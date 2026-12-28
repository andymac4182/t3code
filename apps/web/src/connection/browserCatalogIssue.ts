import { createStore } from "zustand";

// The connection runtime itself cannot finish starting while IndexedDB waits on another tab.
export const browserCatalogIssue = createStore<
  "blocked" | "timeout" | "outdated" | "unavailable" | null
>(() => null);
