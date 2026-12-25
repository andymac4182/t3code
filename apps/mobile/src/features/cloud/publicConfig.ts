import Constants from "expo-constants";
import { relayClerkTokenOptions } from "@t3tools/shared/relayAuth";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Schema from "effect/Schema";

import { managedConnectServerUrl } from "../../lib/managedAppConfig";
import { launchConnectServerRecord } from "./connectServerRecord";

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
  readonly clerk: {
    readonly publishableKey: string | null;
    readonly jwtTemplate: string | null;
  };
  readonly relay: {
    readonly url: string | null;
  };
  readonly observability: {
    readonly tracesUrl: string | null;
    readonly tracesDataset: string | null;
    readonly tracesToken: string | null;
  };
}

const NO_CLERK = { publishableKey: null, jwtTemplate: null };

type UntrustedSection<T> = {
  readonly [Key in keyof T]?: unknown;
};

type ExpoExtra =
  | {
      readonly [Section in keyof CloudPublicConfig]?: UntrustedSection<CloudPublicConfig[Section]>;
    }
  | undefined;

function trimNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeSecureUrl(value: unknown): string | null {
  const raw = trimNonEmpty(value);
  if (raw === null) {
    return null;
  }
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function resolveBuildConfig(extra: ExpoExtra = Constants.expoConfig?.extra) {
  return {
    clerk: {
      publishableKey: trimNonEmpty(extra?.clerk?.publishableKey),
      jwtTemplate: trimNonEmpty(extra?.clerk?.jwtTemplate),
    },
    relay: {
      url: normalizeSecureRelayUrl(trimNonEmpty(extra?.relay?.url) ?? ""),
    },
    observability: {
      tracesUrl: normalizeSecureUrl(extra?.observability?.tracesUrl),
      tracesDataset: trimNonEmpty(extra?.observability?.tracesDataset),
      tracesToken: trimNonEmpty(extra?.observability?.tracesToken),
    },
  } satisfies CloudPublicConfig;
}

/** The build's own config, or the server chosen instead of it, which has no Clerk. */
export function resolveCloudPublicConfig(): CloudPublicConfig {
  const buildConfig = resolveBuildConfig();
  if (launchConnectServerRecord === null && managedConnectServerUrl === undefined) {
    return buildHasConnectServer() ? buildConfig : { ...buildConfig, clerk: NO_CLERK };
  }
  return {
    clerk: NO_CLERK,
    relay: {
      url:
        launchConnectServerRecord === "unreadable"
          ? null
          : (launchConnectServerRecord?.server.url ?? managedConnectServerUrl ?? null),
    },
    observability: { tracesUrl: null, tracesDataset: null, tracesToken: null },
  };
}

/** The server the build came with, which also holds the credentials that push to this app. */
export function buildRelayUrl(): string | null {
  return resolveBuildConfig().relay.url;
}

/** Whether the build came with a server the user may use, so there is one to go back to. */
export function buildHasConnectServer(): boolean {
  if (managedConnectServerUrl !== undefined) return false;
  const config = resolveBuildConfig();
  return Boolean(config.clerk.publishableKey && config.clerk.jwtTemplate && config.relay.url);
}

/**
 * Whether an account can sign in. Every build offers that, because the user can name a server.
 * Only a launch before the first unlock cannot, while it does not know which server is in use.
 */
export function hasCloudPublicConfig(): boolean {
  return launchConnectServerRecord !== "unreadable";
}

/** Whether the server in use can reach this device while the app is closed. T3's own always can. */
export function connectServerSendsPushes(): boolean {
  return (
    (launchConnectServerRecord === null && managedConnectServerUrl === undefined) ||
    (launchConnectServerRecord !== null &&
      launchConnectServerRecord !== "unreadable" &&
      launchConnectServerRecord.server.pushNotifications)
  );
}

type Configured<T> = {
  readonly [Key in keyof T]: NonNullable<T[Key]>;
};

type TracingPublicConfig = Omit<CloudPublicConfig, "observability"> & {
  readonly observability: Configured<CloudPublicConfig["observability"]>;
};

export function hasTracingPublicConfig(
  config: CloudPublicConfig = resolveCloudPublicConfig(),
): config is TracingPublicConfig {
  return Boolean(
    config.observability.tracesUrl &&
    config.observability.tracesDataset &&
    config.observability.tracesToken,
  );
}

export function resolveRelayClerkTokenOptions() {
  const { jwtTemplate } = resolveCloudPublicConfig().clerk;
  if (!jwtTemplate) {
    throw new CloudPublicConfigMissingError({ key: "T3CODE_CLERK_JWT_TEMPLATE" });
  }
  return relayClerkTokenOptions(jwtTemplate);
}
