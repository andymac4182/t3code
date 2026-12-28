import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const readPreparedConnection = vi.fn();
const readSavedSealedAddress = vi.fn();
const env = vi.hoisted(() => ({ isElectron: false }));

vi.mock("~/state/session", () => ({ readPreparedConnection, readSavedSealedAddress }));
vi.mock("~/env", () => env);

describe("browser target resolver", () => {
  beforeEach(() => {
    readPreparedConnection.mockReset();
    readSavedSealedAddress.mockReset();
  });

  it("keeps sealed localhost out of the system browser between gateways", async () => {
    const { loopbackWebPort, resolveExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    readPreparedConnection.mockReturnValue(null);
    readSavedSealedAddress.mockReturnValue("desk.example.test:7443");
    for (const host of ["localhost", "127.0.0.7", "app.localhost", "[::]"]) {
      const url = `http://${host}:3000/`;
      expect(loopbackWebPort(url, environmentId)).toBe(3000);
      expect(resolveExternalServerUrl(environmentId, url, "server")).toBeNull();
      expect(resolveExternalServerUrl(environmentId, url, "desktop")).toBeNull();
    }
    expect(loopbackWebPort("https://docs.localhost./path", environmentId)).toBe(443);
    expect(loopbackWebPort("ws://docs.localhost:3000/", environmentId)).toBeNull();
    const external = "https://docs.example.test/";
    expect(resolveExternalServerUrl(environmentId, external)).toBe(external);
    readSavedSealedAddress.mockReturnValue(undefined);
    expect(loopbackWebPort("http://app.localhost:3000/", environmentId)).toBeNull();
    const local = "http://localhost:3000/";
    expect(resolveExternalServerUrl(environmentId, local)).toBe(local);
  });

  it("refuses public relay hosts until the authenticated gateway exists", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com" });
    const { resolveDiscoveredServerUrl } = await import("./browserTargetResolver");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "http://localhost:5173"),
    ).toBe("http://localhost:5173");
  });

  it("refuses a system-browser localhost URL the client has no route to", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com" });
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
    expect(() => resolveReachableExternalServerUrl(environmentId, "http://[::]:8000/")).toThrow();
    readPreparedConnection.mockReturnValue(undefined);
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs?x=1#top"),
    ).toBe("http://192.168.1.25:3000/docs?x=1#top");
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::]:8000/")).toBe(
      "http://192.168.1.25:8000/",
    );
  });

  it("maps discovered loopback servers onto a remote environment host", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    const { resolveDiscoveredServerUrl } = await import("./browserTargetResolver");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3000/app"),
    ).toBe("http://192.168.1.25:3000/app");
  });

  it("keeps sealed loopback in the desktop preview and refuses an unforwarded external URL", async () => {
    const {
      loopbackWebPort,
      resolveDiscoveredServerUrl,
      resolveExternalServerUrl,
      resolveReachableExternalServerUrl,
      tunnelsEnvironmentLoopback,
    } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    const target = new BearerConnectionTarget({
      environmentId,
      label: "Desk",
      connectionId: "sealed:environment-1:desk",
    });
    env.isElectron = true;
    try {
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://127.0.0.1:43123/",
        sealedAddress: "192.168.1.25:7443",
        target,
      });
      expect(tunnelsEnvironmentLoopback(target)).toBe(true);
      for (const host of [
        "localhost",
        "localhost.",
        "app.localhost",
        "127.0.0.1",
        "127.0.0.2",
        "[::1]",
        "0.0.0.0",
        "[::]",
      ]) {
        const url = `http://${host}:5173/app?q=1#top`;
        expect(loopbackWebPort(url, environmentId)).toBe(5173);
        expect(resolveDiscoveredServerUrl(environmentId, url)).toBe(url);
        expect(resolveExternalServerUrl(environmentId, url, "server")).toBeNull();
        expect(resolveExternalServerUrl(environmentId, url, "desktop")).toBeNull();
        expect(() => resolveReachableExternalServerUrl(environmentId, url)).toThrow();
      }
      const publicUrl = "https://docs.example.com/path?x#y";
      expect(resolveExternalServerUrl(environmentId, publicUrl)).toBe(publicUrl);
    } finally {
      env.isElectron = false;
    }
  });

  it("keeps an explicit loopback host when the web client reaches the environment on loopback", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://127.0.0.1:3773" });
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://127.0.0.1:8081/config?q=1#top"),
    ).toBe("http://127.0.0.1:8081/config?q=1#top");
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::1]:8081/config")).toBe(
      "http://[::1]:8081/config",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "http://0.0.0.0:8081/config")).toBe(
      "http://localhost:8081/config",
    );
  });

  it("keeps localhost for servers on the desktop's own WSL or primary backend", async () => {
    // WSL NAT advertises a distro IP, but loopback-bound servers only answer on localhost.
    const { resolveDiscoveredServerUrl, resolveExternalServerUrl } =
      await import("./browserTargetResolver");
    env.isElectron = true;
    try {
      for (const target of [
        { _tag: "BearerConnectionTarget", connectionId: "local:wsl:Ubuntu" },
        { _tag: "PrimaryConnectionTarget" },
      ]) {
        readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://172.24.66.27:3773", target });
        expect(
          resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/"),
        ).toBe("http://localhost:3001/");
      }
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://192.168.1.25:3773",
        target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" },
      });
      const url = "http://localhost:3001/";
      expect(resolveExternalServerUrl(EnvironmentId.make("environment-1"), url, "server")).toBe(
        url,
      );
      expect(resolveExternalServerUrl(EnvironmentId.make("environment-1"), url, "desktop")).toBe(
        "http://192.168.1.25:3001/",
      );
      // The webview's partition tunnels to the environment; the system browser has no tunnel.
      expect(
        resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/"),
      ).toBe("http://localhost:3001/");
      expect(resolveExternalServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/")).toBe(
        "http://192.168.1.25:3001/",
      );
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://127.0.0.1:43123",
        target: { _tag: "SshConnectionTarget" },
      });
      expect(
        resolveExternalServerUrl(EnvironmentId.make("environment-1"), "http://[::1]:8081/config"),
      ).toBe("http://localhost:8081/config");
    } finally {
      env.isElectron = false;
    }
  });
});
