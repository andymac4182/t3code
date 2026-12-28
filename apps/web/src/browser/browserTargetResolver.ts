import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewRuntime } from "@t3tools/contracts/preview";
import type {
  BrowserNavigationTarget,
  PreviewUrlResolution,
} from "@t3tools/contracts/previewAutomation";
import {
  isLoopbackHost,
  isPreviewLoopbackHost,
  normalizePreviewUrl,
} from "@t3tools/shared/preview";
import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isWildcardHost,
} from "@t3tools/shared/hostClassification";

import {
  connectionHostname,
  isSealedTarget,
  type ConnectionTarget,
} from "@t3tools/client-runtime/connection";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { readPreparedConnection, readSavedSealedAddress } from "~/state/session";

export { normalizeHostname, isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

export function readBrowserEnvironment(environmentId: EnvironmentId) {
  const connection = readPreparedConnection(environmentId);
  const saved = connection ? undefined : readSavedSealedAddress(environmentId);
  return {
    hostname: connectionHostname(connection, saved),
    sealed: connection?.sealedAddress !== undefined || saved !== undefined,
  };
}

const resolveEnvironmentPortTarget = (
  environmentId: EnvironmentId,
  target: Extract<BrowserNavigationTarget, { readonly kind: "environment-port" }>,
  environmentUrl: URL,
  requestedUrl?: string,
  sourceUrl?: URL,
): PreviewUrlResolution => {
  if (!isPrivateNetworkHost(environmentUrl.hostname)) {
    throw new Error(
      "This environment port needs the planned authenticated preview gateway; its server address is not directly private-network reachable.",
    );
  }
  const protocol = target.protocol ?? "http";
  const path = target.path?.startsWith("/") ? target.path : `/${target.path ?? ""}`;
  const normalizedEnvironmentHost = environmentUrl.hostname.replace(/^\[|\]$/g, "");
  // Keep explicit loopback hosts on web; fall back to localhost so Chromium reaches IPv4 or IPv6.
  const resolvedHost = isLocalLoopbackHost(normalizedEnvironmentHost)
    ? !isElectron && sourceUrl && isLocalLoopbackHost(sourceUrl.hostname)
      ? sourceUrl.hostname
      : "localhost"
    : normalizedEnvironmentHost.includes(":")
      ? `[${normalizedEnvironmentHost}]`
      : normalizedEnvironmentHost;
  const resolved = sourceUrl
    ? new URL(sourceUrl)
    : new URL(path, `${protocol}://${resolvedHost}:${target.port}`);
  if (sourceUrl) {
    resolved.hostname = resolvedHost;
    resolved.port = String(target.port);
  }
  return {
    requestedUrl: requestedUrl ?? `${protocol}://localhost:${target.port}${path}`,
    resolvedUrl: resolved.toString(),
    resolutionKind: isLocalLoopbackHost(normalizedEnvironmentHost)
      ? "direct"
      : "direct-private-network",
    environmentId,
  };
};

// Loopback servers on the desktop's own primary and WSL backends answer on this machine's localhost.
const reachesEnvironmentLoopback = (target: ConnectionTarget): boolean =>
  isElectron &&
  (target._tag === "PrimaryConnectionTarget" || isDesktopLocalConnectionTarget(target));

/** Desktop carries every other environment's loopback traffic through the preview tunnel. */
export const tunnelsEnvironmentLoopback = (target: ConnectionTarget | undefined): boolean =>
  isElectron && !(target !== undefined && reachesEnvironmentLoopback(target));

/** A sealed preview also tunnels localhost subdomains and the rest of 127/8. */
export function isEnvironmentLoopback(host: string, environmentId: EnvironmentId | null): boolean {
  if (isLoopbackHost(host) || isWildcardHost(host)) return true;
  if (environmentId === null || !isPreviewLoopbackHost(host)) return false;
  const target = readPreparedConnection(environmentId)?.target;
  return target !== undefined
    ? isSealedTarget(target)
    : readSavedSealedAddress(environmentId) !== undefined;
}

/** The port of an http(s) URL on a loopback or wildcard host; null for any other URL. */
export function loopbackWebPort(url: string, environmentId: EnvironmentId | null): number | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isEnvironmentLoopback(parsed.hostname, environmentId)) return null;
    return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  } catch {
    return null;
  }
}

const resolveLoopbackUrlOrThrow = (
  environmentId: EnvironmentId,
  rawUrl: string,
  tunnelled: boolean,
): string | null => {
  const normalizedUrl = normalizePreviewUrl(rawUrl);
  const parsed = new URL(normalizedUrl);
  const host = parsed.hostname;
  if (tunnelled || !isEnvironmentLoopback(host, environmentId)) return normalizedUrl;
  const connection = readPreparedConnection(environmentId);
  if (!connection) {
    if (readSavedSealedAddress(environmentId) !== undefined) return null;
    throw new Error(`Environment ${environmentId} is not connected.`);
  }
  if (connection.target && reachesEnvironmentLoopback(connection.target)) return normalizedUrl;
  // The gateway carries the API only. Neither its loopback nor a machine hint is a port forward.
  if (connection.target && isSealedTarget(connection.target)) return null;
  return resolveEnvironmentPortTarget(
    environmentId,
    {
      kind: "environment-port",
      port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
      protocol: parsed.protocol === "https:" ? "https" : "http",
      path: `${parsed.pathname}${parsed.search}${parsed.hash}`,
    },
    new URL(connection.httpBaseUrl),
    rawUrl,
    parsed,
  ).resolvedUrl;
};

const resolveLoopbackUrl = (
  environmentId: EnvironmentId,
  rawUrl: string,
  tunnelled: boolean,
): string | null => {
  try {
    return resolveLoopbackUrlOrThrow(environmentId, rawUrl, tunnelled);
  } catch {
    return rawUrl;
  }
};

/** The URL an in-app tab loads. A desktop webview keeps localhost; its partition reaches the environment. */
export const resolveDiscoveredServerUrl = (environmentId: EnvironmentId, rawUrl: string): string =>
  resolveLoopbackUrl(environmentId, rawUrl, isElectron) ?? rawUrl;

/** The system browser cannot reach a sealed machine's localhost without an explicit forward. */
export const resolveExternalServerUrl = (
  environmentId: EnvironmentId,
  rawUrl: string,
  runtime?: PreviewRuntime,
): string | null => {
  const resolved = resolveLoopbackUrl(environmentId, rawUrl, false);
  return runtime === "server" && resolved !== null ? rawUrl : resolved;
};

/** Like `resolveExternalServerUrl`, but throws when this machine has no route to the environment's loopback. */
export const resolveReachableExternalServerUrl = (
  environmentId: EnvironmentId,
  rawUrl: string,
): string => {
  const url = resolveLoopbackUrlOrThrow(environmentId, rawUrl, false);
  if (url === null) throw new Error("This environment port requires forwarding.");
  return url;
};
