import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const metadata = vi.hoisted(() => ({
  projectId: null as string | null,
  httpBaseUrl: null as string | null,
  sealedAddress: undefined as string | undefined,
  savedSealedAddress: undefined as string | undefined,
}));

vi.mock("~/state/entities", () => ({
  useThreadWorkspace: () => null,
  readThreadShell: () => (metadata.projectId ? { projectId: metadata.projectId } : null),
}));
vi.mock("~/state/session", () => ({
  readSavedSealedAddress: () => metadata.savedSealedAddress,
  usePreparedConnection: () => ({ _tag: "None" }),
  readPreparedConnection: () =>
    metadata.httpBaseUrl
      ? { httpBaseUrl: metadata.httpBaseUrl, sealedAddress: metadata.sealedAddress }
      : null,
}));

import { useComposerDraftStore } from "./composerDraftStore";
import {
  recordFaviconForThread,
  resetBrowserFaviconsForTests,
  useBrowserFaviconStore,
} from "./browserFaviconStore";

const environmentId = EnvironmentId.make("env-1");
const threadRef = { environmentId, threadId: ThreadId.make("thread-1") };
const PNG = "data:image/png;base64,AAAA";
const favicon = (pageUrl: string, capturedAt: number, dataUrl = PNG) => ({
  pageUrl,
  capturedAt,
  dataUrl,
});

describe("browser favicon store", () => {
  beforeEach(() => {
    resetBrowserFaviconsForTests();
    metadata.projectId = null;
    metadata.httpBaseUrl = null;
    metadata.sealedAddress = undefined;
    metadata.savedSealedAddress = undefined;
    useComposerDraftStore.setState({ draftThreadsByThreadKey: {} });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("retains origins until the thread's project is known, then lands them with the next capture", () => {
    expect(recordFaviconForThread(threadRef, favicon("http://localhost:3000/", 1))).toBe(false);
    expect(recordFaviconForThread(threadRef, favicon("http://localhost:5173/", 2))).toBe(false);
    expect(
      Object.keys(Object.values(useBrowserFaviconStore.getState().pendingByThreadKey)[0] ?? {}),
    ).toHaveLength(2);

    metadata.projectId = "project-1";
    metadata.httpBaseUrl = "http://192.168.64.2:3773";
    expect(recordFaviconForThread(threadRef, favicon("http://localhost:5173/", 3))).toBe(true);
    expect(Object.keys(useBrowserFaviconStore.getState().byKey).toSorted()).toEqual([
      "env-1:project-1 http://localhost:3000",
      "env-1:project-1 http://localhost:5173",
    ]);
    expect(useBrowserFaviconStore.getState().pendingByThreadKey).toEqual({});
  });

  it("aliases a direct-only sealed machine's IPv6 address to its preview origin", () => {
    metadata.projectId = "project-1";
    metadata.httpBaseUrl = "http://127.0.0.1:43123/";
    metadata.sealedAddress = "[fd00::1]:7443";
    recordFaviconForThread(threadRef, favicon("http://[fd00::1]:3000/", 1));
    const icons = useBrowserFaviconStore.getState().byKey;
    expect(icons["env-1:project-1 http://localhost:3000"]?.aliases).toEqual(["fd00::1"]);
  });

  it("files a favicon during a sealed reconnect and keeps it across a direct address change", () => {
    metadata.projectId = "project-1";
    metadata.savedSealedAddress = "192.168.1.25:7443";
    expect(recordFaviconForThread(threadRef, favicon("http://192.168.1.25:3000/", 1))).toBe(true);
    metadata.httpBaseUrl = "http://127.0.0.1:43102/";
    metadata.sealedAddress = "[fd00::2]:7443";
    recordFaviconForThread(threadRef, favicon("http://[fd00::2]:3000/", 2));
    const state = useBrowserFaviconStore.getState();
    expect(state.pendingByThreadKey).toEqual({});
    expect(state.byKey).toEqual({
      "env-1:project-1 http://localhost:3000": {
        aliases: ["fd00::2", "192.168.1.25"],
        capturedAt: 2,
        dataUrl: PNG,
      },
    });
  });

  it("keeps the capture address while a sealed favicon waits for its project", () => {
    metadata.httpBaseUrl = "http://127.0.0.1:43101/";
    metadata.sealedAddress = "192.168.1.25:7443";
    expect(recordFaviconForThread(threadRef, favicon("http://192.168.1.25:3000/", 1))).toBe(false);
    metadata.projectId = "project-1";
    metadata.sealedAddress = "[fd00::2]:7443";
    recordFaviconForThread(threadRef, favicon("http://localhost:5173/", 2));
    expect(
      useBrowserFaviconStore.getState().byKey["env-1:project-1 http://localhost:3000"]?.aliases,
    ).toEqual(["192.168.1.25"]);
  });
});
