import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () =>
    Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => name === "APP_VARIANT" || name.startsWith("T3CODE_IOS_"),
      ),
    ),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("signs a full build with another paid team", async () => {
  vi.stubEnv("T3CODE_IOS_TEAM_ID", "ABCDE12345");
  vi.stubEnv("T3CODE_IOS_BUNDLE_ID", "com.example.t3code");
  const config = await loadConfig("production");
  expect(config.ios?.appleTeamId).toBe("ABCDE12345");
  expect(config.ios?.bundleIdentifier).toBe("com.example.t3code");
  expect(config.android?.package).toBe("com.t3tools.t3code");
  expect(config.plugins).toContainEqual([
    "./plugins/withSealedAlertsExtension.cjs",
    {
      bundleIdentifier: "com.example.t3code.sealed-alerts",
      group: "group.com.example.t3code",
    },
  ]);
});

it.each([
  [{ T3CODE_IOS_TEAM_ID: "ABCDE12345" }, "T3CODE_IOS_BUNDLE_ID must be"],
  [{ T3CODE_IOS_BUNDLE_ID: "com.example.t3code" }, "T3CODE_IOS_TEAM_ID must be"],
  [
    {
      T3CODE_IOS_TEAM_ID: "ABCDE12345",
      T3CODE_IOS_BUNDLE_ID: "com.example.t3code",
      T3CODE_IOS_PERSONAL_TEAM: "1",
      T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: "com.example.t3code",
    },
    "not both",
  ],
])("refuses half a signing identity: %j", async (env, message) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  await expect(loadConfig("production")).rejects.toThrow(message);
});
