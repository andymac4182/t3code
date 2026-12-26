import { oauthCallbackUrl } from "./oauthCallback.ts";
import { readHashParams } from "./remote.ts";

const CONNECT_AUTH_STATE_PARAM = "state";
const CONNECT_AUTH_CHALLENGE_PARAM = "challenge";
const CONNECT_AUTH_PORT_PARAM = "port";
const CONNECT_LOOPBACK_CALLBACK_PATH = "/callback";

const CONNECT_AUTHORIZE_PATH = "/connect";

export const DEFAULT_HOSTED_APP_URL = "https://app.t3.codes";

export const CONNECT_OAUTH_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

export interface ConnectAuthorizeRequest {
  readonly state: string;
  readonly challenge: string;
  readonly loopbackPort: number;
}

/** Route through /connect because Clerk's signed-out redirect can lose OAuth query parameters. */
export function buildConnectAuthorizeRequestUrl(input: {
  readonly hostedAppUrl: string;
  readonly state: string;
  readonly challenge: string;
  readonly loopbackPort: number;
}): string {
  const url = new URL(CONNECT_AUTHORIZE_PATH, input.hostedAppUrl);
  url.hash = new URLSearchParams([
    [CONNECT_AUTH_STATE_PARAM, input.state],
    [CONNECT_AUTH_CHALLENGE_PARAM, input.challenge],
    [CONNECT_AUTH_PORT_PARAM, String(input.loopbackPort)],
  ]).toString();
  return url.toString();
}

export function readConnectAuthorizeRequest(url: URL): ConnectAuthorizeRequest | null {
  const params = readHashParams(url);
  const state = params.get(CONNECT_AUTH_STATE_PARAM)?.trim() ?? "";
  const challenge = params.get(CONNECT_AUTH_CHALLENGE_PARAM)?.trim() ?? "";
  const loopbackPort = parseLoopbackPort(params.get(CONNECT_AUTH_PORT_PARAM)?.trim() ?? "");
  if (!state || !challenge || loopbackPort === null) {
    return null;
  }
  return { state, challenge, loopbackPort };
}

function parseLoopbackPort(value: string): number | null {
  if (!/^\d{1,5}$/.test(value)) {
    return null;
  }
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * Where a T3 Connect server the user named returns the mobile app's sign-in. Servers accept this
 * exact address. It is not the app's own scheme, which other builds of the app share.
 */
export const CONNECT_MOBILE_SIGN_IN_SCHEME = "com.t3tools.t3code.connect";
export const CONNECT_MOBILE_SIGN_IN_REDIRECT_URI = `${CONNECT_MOBILE_SIGN_IN_SCHEME}:/oauth/callback`;

/** The web app's page for that answer. A T3 Code server answers `/oauth` itself, so it cannot be there. */
export const CONNECT_WEB_SIGN_IN_CALLBACK_PATH = "/connect/callback";

/** Its relay calls are the web app's, but its answer comes to a listener on this computer. */
export const CONNECT_DESKTOP_SIGN_IN_CLIENT_ID = "t3-desktop";

/** Reads a desktop sign-in back from its authorization URL. Throws unless it answers this computer. */
export function connectDesktopSignInRequest(authorizationUrl: string) {
  const url = new URL(authorizationUrl);
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const state = url.searchParams.get("state") ?? "";
  const port = parseLoopbackPort(new URL(redirectUri).port);
  if (
    url.protocol !== "https:" ||
    port === null ||
    redirectUri !== connectLoopbackRedirectUri(port) ||
    !/^[\w-]{16,128}$/u.test(state) ||
    url.searchParams.get("code_challenge_method") !== "S256"
  ) {
    throw new Error("Invalid T3 Connect sign-in request.");
  }
  return {
    authorizationUrl: url.toString(),
    redirectUri,
    state,
    readCallback: (value: string) => oauthCallbackUrl(value, redirectUri, state).toString(),
  };
}

/** The CLI's port. An identity provider that knows T3 Code has its loopback address registered. */
export const CONNECT_CLI_LOOPBACK_PORT = 34338;

/** Must match the loopback redirect URI registered on the Clerk CLI OAuth app and the desktop app's. */
export function connectLoopbackRedirectUri(port: number): string {
  return `http://127.0.0.1:${port}${CONNECT_LOOPBACK_CALLBACK_PATH}`;
}

export function buildConnectClerkAuthorizeUrl(input: {
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: ReadonlyArray<string>;
  readonly state: string;
  readonly challenge: string;
}): string {
  const url = new URL(input.authorizationEndpoint);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", input.scopes.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}
