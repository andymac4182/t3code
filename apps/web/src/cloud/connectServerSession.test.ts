import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "../lib/storage";

const SERVER = {
  url: "https://home.t3.example.test",
  name: "Home",
  authorizationEndpoint: "https://home.t3.example.test/oauth/authorize",
  tokenEndpoint: "https://home.t3.example.test/oauth/token",
  revocationEndpoint: "https://home.t3.example.test/oauth/revoke",
  pushNotifications: false,
};

/** The page as it is at launch, with what an earlier visit saved. */
function openPage(saved: unknown, address = "https://app.example.test/") {
  const localStorage = createMemoryStorage();
  localStorage.setItem("t3code:connect-server:v1", JSON.stringify(saved));
  const location = new URL(address);
  const replaceState = vi.fn((_state: unknown, _title: string, path: string) => {
    location.href = new URL(path, location).href;
  });
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      localStorage,
      sessionStorage: createMemoryStorage(),
      location,
      history: { state: null, replaceState },
    }),
  );
  vi.resetModules();
  return { location };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the user's own T3 Connect server", () => {
  it("keeps the build's hosted config alongside saved v1 and v2 custom servers, and ignores a broken record", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");

    openPage({ server: SERVER, account: null, replacedServer: false });
    const chosen = (await import("./publicConfig")).resolveCloudPublicConfig();
    const { launchConnectServerRecords } = await import("./connectServerRecord");
    expect(chosen.clerkPublishableKey).not.toBeNull();
    expect(new URL(chosen.relayUrl ?? "").origin).toBe("https://relay.example.test");
    expect(launchConnectServerRecords.map((entry) => entry.server.url)).toEqual([SERVER.url]);

    const secondServer = {
      ...SERVER,
      url: "https://work.t3.example.test",
      name: "Work",
    };
    openPage({
      version: 2,
      servers: [
        { server: SERVER, account: null },
        { server: secondServer, account: null },
      ],
    });
    const multi = (await import("./connectServerRecord")).launchConnectServerRecords;
    expect(multi.map((entry) => entry.server.url)).toEqual([SERVER.url, secondServer.url]);

    openPage({ server: { ...SERVER, url: 1 } });
    const broken = (await import("./connectServerRecord")).launchConnectServerRecords;
    expect(broken).toEqual([]);
  });

  it("refuses an answer this tab did not ask for and takes its code out of the address", async () => {
    const { location } = openPage(
      null,
      "https://app.example.test/connect/callback?code=forged&state=forged",
    );
    const { finishConnectServerCallback } = await import("./connectServerSession");
    const result = await finishConnectServerCallback();
    if (result._tag !== "Failure") throw new Error("The forged answer was accepted.");
    expect(squashAtomCommandFailure(result)).toMatchObject({ _tag: "ConnectServerBrowserError" });
    expect(location.href).toBe("https://app.example.test/connect/callback");
  });
});
