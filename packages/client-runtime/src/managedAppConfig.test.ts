import { describe, expect, it } from "@effect/vitest";

import { resolveMarkedText } from "./errors/translatable.ts";
import {
  deviceEnrollmentToken,
  managedConnectServer,
  managedPairingDenial,
  readManagedAppConfig,
  usableConnectServerRecord,
} from "./managedAppConfig.ts";

const VALID = { organization: "Example Corp", connectServerUrl: "https://t3.example.com" };

describe("readManagedAppConfig", () => {
  it.each([
    ["no configuration", null],
    ["settings left empty", { organization: "", connectServerUrl: " ", allowPairing: null }],
    ["only values device management adds itself", { IntuneMAMUPN: "user@example.com" }],
    ["the Android schema's defaults", { organization: "", supportUrl: "", allowPairing: true }],
  ])("leaves the app unmanaged with %s", (_, raw) => {
    const state = readManagedAppConfig(raw);
    expect(state).toEqual({ status: "none" });
    expect(managedConnectServer(state)).toBeUndefined();
    expect(managedPairingDenial(state)).toBeNull();
  });

  it("reads values that a console sent as text and names the ones it does not know", () => {
    expect(
      readManagedAppConfig({
        organization: " Example Corp ",
        connectServerUrl: "https://T3.example.com/",
        allowPairing: "False",
        enrollmentToken: " t3md_token ",
        connectserverurl: "https://typo.example.com",
      }),
    ).toEqual({
      status: "active",
      config: {
        organization: "Example Corp",
        supportUrl: null,
        connectServerUrl: "https://t3.example.com",
        allowPairing: false,
        enrollmentToken: "t3md_token",
      },
      ignored: ["connectserverurl"],
    });
  });

  // A restriction that cannot be read must not turn into no restriction.
  it.each([
    ["organization", { connectServerUrl: "https://t3.example.com" }],
    ["connectServerUrl", { ...VALID, connectServerUrl: "http://t3.example.com" }],
    ["connectServerUrl", { ...VALID, connectServerUrl: 5 }],
    ["allowPairing", { ...VALID, allowPairing: "sometimes" }],
    ["organization", { allowPairing: false }],
    ["supportUrl", { ...VALID, supportUrl: "it.example.com" }],
    ["enrollmentToken", { organization: "Example Corp", enrollmentToken: "t3md_token" }],
  ])("blocks every connection and names %s when it cannot be applied", (setting, raw) => {
    const state = readManagedAppConfig(raw);
    expect(state.status).toBe("invalid");
    expect(managedConnectServer(state)).toBeNull();
    expect(usableConnectServerRecord({ server: { url: VALID.connectServerUrl } }, null)).toBeNull();
    expect(resolveMarkedText(managedPairingDenial(state) ?? [])).toContain(setting);
  });
});

describe("the organization's server", () => {
  const state = readManagedAppConfig({ ...VALID, enrollmentToken: "one" });
  const own = { server: { url: "https://home.example.test" } };
  const work = { server: { url: VALID.connectServerUrl } };

  it("replaces a sign-in to another server and keeps one to itself", () => {
    expect(usableConnectServerRecord(own, managedConnectServer(state))).toBeNull();
    expect(usableConnectServerRecord(work, managedConnectServer(state))).toBe(work);
    expect(usableConnectServerRecord(own, undefined)).toBe(own);
  });

  it("is the only one that is shown the device token", () => {
    expect(deviceEnrollmentToken(state, VALID.connectServerUrl)).toBe("one");
    expect(deviceEnrollmentToken(state, own.server.url)).toBeNull();
  });
});
