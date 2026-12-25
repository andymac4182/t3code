import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import { msg } from "gt-i18n";

import type { MarkedText } from "./errors/translatable.ts";

/** What an organization's device management set for this phone, once it is known to be valid. */
export interface ManagedAppConfig {
  readonly organization: string;
  readonly supportUrl: string | null;
  /** The only T3 Connect server the app may use, or null to leave the choice to the user. */
  readonly connectServerUrl: string | null;
  /** `false` leaves T3 Connect as the only way to reach a machine. */
  readonly allowPairing: boolean;
  /** Proves once to `connectServerUrl` that the organization manages this phone. */
  readonly enrollmentToken: string | null;
}

export type ManagedAppConfigState =
  | { readonly status: "none" }
  | {
      readonly status: "active";
      readonly config: ManagedAppConfig;
      /** Names this version does not know: a typing mistake, or a setting of a newer version. */
      readonly ignored: ReadonlyArray<string>;
    }
  /** Something was set that cannot be applied. The app connects to nothing until it is corrected. */
  | {
      readonly status: "invalid";
      readonly organization: string | null;
      readonly supportUrl: string | null;
      readonly problems: MarkedText;
    };

const KEYS = [
  "organization",
  "supportUrl",
  "connectServerUrl",
  "allowPairing",
  "enrollmentToken",
] as const;
type Key = (typeof KEYS)[number];
const isKey = (name: string): name is Key => KEYS.some((key) => key === name);

// Consoles send a setting that was left empty as "", and some send every value as text.
const isUnset = (value: unknown) =>
  value === undefined || value === null || (typeof value === "string" && value.trim() === "");

function readBoolean(value: unknown): boolean | null {
  const text = typeof value === "string" ? value.trim().toLowerCase() : value;
  if (text === true || text === "true" || text === 1 || text === "1") return true;
  if (text === false || text === "false" || text === 0 || text === "0") return false;
  return null;
}

function readHttpsUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Reads the flat values that iOS managed app configuration and Android restrictions deliver. */
export function readManagedAppConfig(
  raw: Readonly<Record<string, unknown>> | null | undefined,
): ManagedAppConfigState {
  const set = Object.entries(raw ?? {}).filter(([, value]) => !isUnset(value));
  // Device management adds values of its own, so unknown names alone do not manage the app.
  // Nor do the Android schema's defaults, which some consoles send: they restrict nothing.
  const manages = ([name, value]: [string, unknown]) =>
    isKey(name) && !(name === "allowPairing" && readBoolean(value) === true);
  if (!set.some(manages)) return { status: "none" };
  const values = new Map(set);

  const problems: Array<MarkedText[number]> = [];
  const text = (key: Key): string | null => {
    const value = values.get(key);
    if (value === undefined) return null;
    if (typeof value === "string") return value.trim();
    problems.push(msg`${{ setting: key }} must be text.`);
    return null;
  };

  const organization = text("organization");
  if (!values.has("organization")) {
    problems.push(msg`${{ setting: "organization" }} is missing.`);
  }

  const supportText = text("supportUrl");
  const supportUrl = supportText === null ? null : readHttpsUrl(supportText);
  if (supportText !== null && supportUrl === null) {
    problems.push(msg`${{ setting: "supportUrl" }} must be an https address.`);
  }

  const serverText = text("connectServerUrl");
  const connectServerUrl = serverText === null ? null : normalizeSecureRelayUrl(serverText);
  if (serverText !== null && connectServerUrl === null) {
    problems.push(
      msg`${{ setting: "connectServerUrl" }} must be an https address without a path, such as ${{ example: "https://t3.example.com" }}.`,
    );
  }

  const allowPairing = values.has("allowPairing") ? readBoolean(values.get("allowPairing")) : true;
  if (allowPairing === null) {
    problems.push(msg`${{ setting: "allowPairing" }} must be true or false.`);
  }

  const enrollmentToken = text("enrollmentToken");
  if (enrollmentToken !== null && serverText === null) {
    problems.push(
      msg`${{ setting: "enrollmentToken" }} needs ${{ required: "connectServerUrl" }} too.`,
    );
  }

  if (problems.length > 0 || organization === null || allowPairing === null) {
    return { status: "invalid", organization, supportUrl, problems };
  }
  return {
    status: "active",
    config: { organization, supportUrl, connectServerUrl, allowPairing, enrollmentToken },
    ignored: [...values.keys()].filter((name) => !isKey(name)).sort(),
  };
}

/** The server the organization chose: null while its settings are invalid, undefined without one. */
export function managedConnectServer(state: ManagedAppConfigState): string | null | undefined {
  if (state.status === "invalid") return null;
  return state.status === "active" ? (state.config.connectServerUrl ?? undefined) : undefined;
}

/** The saved sign-in, unless the organization chose another server than the one it is for. */
export const usableConnectServerRecord = <R extends { readonly server: { readonly url: string } }>(
  record: R | null,
  managedServer: string | null | undefined,
): R | null =>
  managedServer === undefined || record?.server.url === managedServer ? record : null;

/** The device token, only for the server it was sent with. */
export const deviceEnrollmentToken = (
  state: ManagedAppConfigState,
  relayUrl: string,
): string | null =>
  state.status === "active" && state.config.connectServerUrl === relayUrl
    ? state.config.enrollmentToken
    : null;

/** Why this phone may not be paired with a machine directly, or null when it may. */
export function managedPairingDenial(state: ManagedAppConfigState): MarkedText | null {
  switch (state.status) {
    case "none":
      return null;
    case "invalid":
      return managedConfigProblem(state);
    case "active":
      return state.config.allowPairing
        ? null
        : [
            msg`${{ organization: state.config.organization }} allows only machines that connect through ${{ product: "T3 Connect" }}.`,
          ];
  }
}

export const managedConfigProblem = (
  state: Extract<ManagedAppConfigState, { readonly status: "invalid" }>,
): MarkedText => [
  msg("The settings your organization sent to this app are not valid. Contact your administrator."),
  ...state.problems,
];
