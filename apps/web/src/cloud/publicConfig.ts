import {
  clerkFrontendApiHostnameFromPublishableKey,
  relayClerkTokenOptions,
} from "@t3tools/shared/relayAuth";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import { makeConsent } from "@t3tools/shared/relayTracing";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Schema from "effect/Schema";

import { isHostedStaticApp } from "../hostedPairing";
import { launchConnectServerRecord, supportsConnectServers } from "./connectServerRecord";

export class CloudPublicConfigMissingError extends Schema.TaggedError<CloudPublicConfigMissingError>()(
  "CloudPublicConfigMissingError",
  {
    key: Schema.Literal("T3CODE_CLERK_JWT_TEMPLATE"),
  },
) {
  override get message(): string {
    return `${this.key} is not configured.`;
  }
}

export interface CloudPublicConfig {
  readonly clerkPublishableKey: string | null;
  readonly clerkJwtTemplate: string | null;
  readonly relayUrl: string | null;
  readonly relayTracing: {
    readonly tracesUrl: string | null;
    readonly tracesDataset: string | null;
    readonly tracesToken: string | null;
  };
}

export function trimNonEmpty(value: string | undefined): string | null {
  return value?.trim() || null;
}

function normalizeSecureUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function resolveConnectConfig() {
  const clerkPublishableKey = trimNonEmpty(import.meta.env.VITE_CLERK_PUBLISHABLE_KEY);
  const clerkJwtTemplate = trimNonEmpty(import.meta.env.VITE_CLERK_JWT_TEMPLATE);
  const relayUrl = trimNonEmpty(import.meta.env.VITE_T3CODE_RELAY_URL);

  // Keep each deployment's Clerk identity and relay together, even with a partial override.
  if (!clerkPublishableKey && !clerkJwtTemplate && !relayUrl && typeof window !== "undefined") {
    const bundled = window.desktopBridge?.connectConfig;
    if (bundled) return bundled;
  }
  return { clerkPublishableKey, clerkJwtTemplate, relayUrl };
}

/** The build's own config, or the server the user chose instead of it, which has no Clerk. */
export function resolveCloudPublicConfig(): CloudPublicConfig {
  if (launchConnectServerRecord !== null) {
    return {
      clerkPublishableKey: null,
      clerkJwtTemplate: null,
      relayUrl: launchConnectServerRecord.server.url,
      relayTracing: { tracesUrl: null, tracesDataset: null, tracesToken: null },
    };
  }
  const { clerkPublishableKey, clerkJwtTemplate, relayUrl } = resolveConnectConfig();
  return {
    clerkPublishableKey,
    clerkJwtTemplate,
    relayUrl: normalizeSecureRelayUrl(relayUrl ?? ""),
    relayTracing: {
      tracesUrl: normalizeSecureUrl(
        (import.meta.env.VITE_RELAY_OTLP_TRACES_URL as string | undefined) ?? "",
      ),
      tracesDataset: trimNonEmpty(
        import.meta.env.VITE_RELAY_OTLP_TRACES_DATASET as string | undefined,
      ),
      tracesToken: trimNonEmpty(import.meta.env.VITE_RELAY_OTLP_TRACES_TOKEN as string | undefined),
    },
  };
}

let desktopRelayTelemetry: boolean | null = null;
let serverRelayTelemetry: boolean | null = null;

// This device's telemetry choice. Unknown until it loads, and nothing is sent until then.
let clientTelemetryTier: TelemetryTier | null = null;

/** Relay traces need this device's choice and the permission of its server or desktop shell. */
export const relayTracingConsent = makeConsent(
  () =>
    clientTelemetryTier !== null &&
    clientTelemetryTier !== "off" &&
    relayTelemetryEnabled() === true,
);

export function setServerRelayTelemetry(allowed: boolean | null): void {
  serverRelayTelemetry = allowed;
  relayTracingConsent.update();
}

export function setClientTelemetryTier(tier: TelemetryTier | null): void {
  clientTelemetryTier = tier;
  relayTracingConsent.update();
}

export const getClientTelemetryTier = () => clientTelemetryTier;

// The settings store imports the connection modules, so it registers its reader here instead.
let readClientLabs: () => ReadonlyArray<string> = () => [];
export function setClientLabsReader(read: () => ReadonlyArray<string>): void {
  readClientLabs = read;
}
/** Names of the Labs toggles that are on in this browser, sent to hosts at Full only. */
export const getClientLabs = () => (clientTelemetryTier === "full" ? readClientLabs() : []);

export function relayTelemetryEnabled(): boolean | null {
  if (typeof window === "undefined") return true;
  if (window.desktopBridge) {
    desktopRelayTelemetry ??= window.desktopBridge.getRelayTelemetryEnabled();
    return desktopRelayTelemetry;
  }
  return serverRelayTelemetry ?? (isHostedStaticApp() ? true : null);
}

export function resolveRelayTracingConfig() {
  // The relay exporter is created during module initialization, so this must be synchronous.
  if (relayTelemetryEnabled() === false) {
    return null;
  }
  const { relayTracing } = resolveCloudPublicConfig();
  return relayTracing.tracesUrl && relayTracing.tracesDataset && relayTracing.tracesToken
    ? {
        tracesUrl: relayTracing.tracesUrl,
        tracesDataset: relayTracing.tracesDataset,
        tracesToken: relayTracing.tracesToken,
      }
    : null;
}

/** Whether an account can sign in here: at the build's server, or at one the user names. */
export function hasCloudPublicConfig(): boolean {
  return launchConnectServerRecord !== null || hasClerkConfig() || supportsConnectServers();
}

/** Whether this page signs in with Clerk: the build came with a server, it works here and is in use. */
export function hasClerkConfig(): boolean {
  const config = resolveCloudPublicConfig();
  if (!config.clerkPublishableKey || !config.clerkJwtTemplate || !config.relayUrl) {
    return false;
  }

  // Electron has its own auth runtime; development keys also support private browser origins.
  if (
    typeof window === "undefined" ||
    window.desktopBridge !== undefined ||
    !config.clerkPublishableKey.startsWith("pk_live_")
  ) {
    return true;
  }

  try {
    // Custom Frontend API hosts use clerk.<production domain>.
    const domain = clerkFrontendApiHostnameFromPublishableKey(config.clerkPublishableKey).replace(
      /^clerk\./u,
      "",
    );
    const { hostname, protocol, port } = window.location;
    return (
      protocol === "https:" &&
      port === "" &&
      (hostname === domain || hostname.endsWith(`.${domain}`))
    );
  } catch {
    return false;
  }
}

/** Settled at launch, like Clerk's provider: its hooks throw on a page where this is false. */
export const usesClerk = hasClerkConfig();

/** Whether this page can have an account without reloading, as naming another server reloads it. */
export const canHaveAccount = usesClerk || launchConnectServerRecord !== null;

export function resolveRelayClerkTokenOptions() {
  const { clerkJwtTemplate } = resolveCloudPublicConfig();
  if (!clerkJwtTemplate) {
    throw new CloudPublicConfigMissingError({ key: "T3CODE_CLERK_JWT_TEMPLATE" });
  }
  return relayClerkTokenOptions(clerkJwtTemplate);
}
