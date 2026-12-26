import { buildConnectClerkAuthorizeUrl, CONNECT_OAUTH_SCOPES } from "@t3tools/shared/connectAuth";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { markedTextEnglish, type MarkedText } from "../errors/translatable.ts";

const REQUEST_TIMEOUT = Duration.seconds(10);
const DISCOVERY_PATH = "/.well-known/openid-configuration";
const SERVICE_PATH = "/.well-known/t3-relay";

/** An OpenID Connect provider, usually on another host, that signs people in for a server. */
const SignInProvider = Schema.Struct({
  issuer: Schema.String,
  /** The one registration all apps of the server share, in place of each app's own. */
  clientId: Schema.String,
  /** It names itself in every answer (RFC 9207), so an answer without its name is not from it. */
  namesItself: Schema.Boolean,
});

/** A T3 Connect server the user named. It signs them in itself unless it has a `provider`. */
export const ConnectServer = Schema.Struct({
  /** Its origin, which is also the relay URL and, without a `provider`, the OAuth issuer. */
  url: Schema.String,
  /** Chosen by whoever runs the server: show it beside the host, never in its place. */
  name: Schema.String,
  provider: Schema.optionalKey(SignInProvider),
  authorizationEndpoint: Schema.String,
  tokenEndpoint: Schema.String,
  revocationEndpoint: Schema.optionalKey(Schema.String),
  pushNotifications: Schema.Boolean,
  /** Where it passes on alerts that only the phone can read, when it does. */
  sealedPushGateway: Schema.optionalKey(Schema.String),
});
export type ConnectServer = typeof ConnectServer.Type;

const ConnectServerGrant = Schema.Struct({
  /** What the server takes as proof of the account: its own access token, or its provider's ID token. */
  accessToken: Schema.String,
  /** Null when the provider gives none: the sign-in then ends with the token. */
  refreshToken: Schema.NullOr(Schema.String),
  expiresAtMillis: Schema.Number,
});
export type ConnectServerGrant = typeof ConnectServerGrant.Type;

export const ConnectServerAccount = Schema.Struct({
  /** The server's name for the account, which a machine linked to it reports as its owner. */
  subject: Schema.String,
  email: Schema.NullOr(Schema.String),
  grant: ConnectServerGrant,
});
export type ConnectServerAccount = typeof ConnectServerAccount.Type;

export class ConnectServerUnreachableError extends Schema.TaggedError<ConnectServerUnreachableError>()(
  "ConnectServerUnreachableError",
  { host: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg`Could not reach ${{ host: this.host }}. Check the address and your network.`];
  }
}

export class ConnectServerUnsupportedError extends Schema.TaggedError<ConnectServerUnsupportedError>()(
  "ConnectServerUnsupportedError",
  { host: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`${{ host: this.host }} is not a ${{ product: "T3 Connect" }} server this app can sign in to.`,
    ];
  }
}

export class ConnectServerAccessDeniedError extends Schema.TaggedError<ConnectServerAccessDeniedError>()(
  "ConnectServerAccessDeniedError",
  { host: Schema.String },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg`${{ host: this.host }} did not allow this sign-in.`];
  }
}

export class ConnectServerSignInError extends Schema.TaggedError<ConnectServerSignInError>()(
  "ConnectServerSignInError",
  {
    host: Schema.String,
    stage: Schema.Literals(["callback", "token", "identity"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg`Could not finish signing in to ${{ host: this.host }}. Try again.`];
  }
}

/** The server ended the sign-in. Its tokens are worthless, so the user has to sign in again. */
export class ConnectServerSessionEndedError extends Schema.TaggedError<ConnectServerSessionEndedError>()(
  "ConnectServerSessionEndedError",
  { host: Schema.String },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg`Your sign-in to ${{ host: this.host }} has ended.`];
  }
}

export const isConnectServerSessionEndedError = Schema.is(ConnectServerSessionEndedError);

export const connectServerHost = (server: Pick<ConnectServer, "url">): string =>
  server.url.replace(/^https:\/\//u, "");

/**
 * Who asks for the password when the server does not, for the user to check before they sign in.
 * The provider's page can be on a host of its own, and then both are named.
 */
export const connectServerProviderHost = (
  server: Pick<ConnectServer, "provider" | "authorizationEndpoint">,
): string | null =>
  server.provider === undefined
    ? null
    : [
        ...new Set([
          new URL(server.provider.issuer).host,
          new URL(server.authorizationEndpoint).host,
        ]),
      ].join(", ");

/** The origin a typed address names, or null unless it is only an HTTPS host and port. */
export function parseConnectServerAddress(address: string): string | null {
  const value = address.trim();
  return normalizeSecureRelayUrl(value.includes("://") ? value : `https://${value}`);
}

const DiscoveryDocument = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  revocation_endpoint: Schema.String,
  t3_connect: Schema.Struct({
    version: Schema.Literal(1),
    name: Schema.String,
    push_notifications: Schema.optional(Schema.Boolean),
    sealed_push_gateway: Schema.optional(Schema.String),
  }),
});

/** How a relay names its provider: the format of pingdotgg/t3code#65698 at 3418199dc0e1. */
const ServiceDocument = Schema.Struct({
  oidc: Schema.NullOr(
    Schema.Struct({ issuer: Schema.NonEmptyString, clientId: Schema.NonEmptyString }),
  ),
});

const ProviderDocument = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  revocation_endpoint: Schema.optional(Schema.String),
  authorization_response_iss_parameter_supported: Schema.optional(Schema.Boolean),
});

const TokenResponse = Schema.Struct({
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  expires_in: Schema.Number,
  id_token: Schema.optional(Schema.NonEmptyString),
});
const ProviderTokenResponse = Schema.Struct({
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.optional(Schema.NonEmptyString),
  id_token: Schema.optional(Schema.NonEmptyString),
});

const IdentityClaims = Schema.Struct({
  iss: Schema.String,
  aud: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  sub: Schema.NonEmptyString,
  exp: Schema.optional(Schema.Finite),
  nonce: Schema.optional(Schema.String),
  email: Schema.optional(Schema.String),
});
type IdentityClaims = typeof IdentityClaims.Type;

const OAuthError = Schema.Struct({ error: Schema.String });

const isUnanswered = (error: HttpClientError.HttpClientError): boolean =>
  error.response === undefined || error.response.status >= 500;

const execute = Effect.fn("clientRuntime.connectServer.execute")(function* (
  request: HttpClientRequest.HttpClientRequest,
) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  return yield* client.execute(request).pipe(
    Effect.timeout(REQUEST_TIMEOUT),
    // The addresses the user is shown have to answer themselves.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  );
});

type DiscoveryError = ConnectServerUnreachableError | ConnectServerUnsupportedError;

/** `host` is who to name when nobody answers, and `serverHost` when the answer is of no use. */
const readDocument = Effect.fn("clientRuntime.connectServer.readDocument")(function* <A>(input: {
  readonly url: string;
  readonly schema: Schema.Codec<A, unknown>;
  readonly host: string;
  readonly serverHost: string;
}): Effect.fn.Return<A, DiscoveryError, HttpClient.HttpClient> {
  const unreachable = (cause: unknown) =>
    new ConnectServerUnreachableError({ host: input.host, cause });
  const unsupported = (cause: unknown) =>
    new ConnectServerUnsupportedError({ host: input.serverHost, cause });
  return yield* execute(HttpClientRequest.get(input.url)).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(input.schema)),
    Effect.catchTags({
      HttpClientError: (cause) =>
        Effect.fail(isUnanswered(cause) ? unreachable(cause) : unsupported(cause)),
      SchemaError: (cause) => Effect.fail(unsupported(cause)),
      TimeoutError: (cause) => Effect.fail(unreachable(cause)),
    }),
  );
});

/** A server that runs its own sign-in page. All of it has to stay on the server. */
const discoverOwnSignIn = Effect.fn("clientRuntime.connectServer.discoverOwnSignIn")(function* (
  url: string,
): Effect.fn.Return<ConnectServer, DiscoveryError, HttpClient.HttpClient> {
  const host = connectServerHost({ url });
  const document = yield* readDocument({
    url: `${url}${DISCOVERY_PATH}`,
    schema: DiscoveryDocument,
    host,
    serverHost: host,
  });
  const endpoints = [
    document.authorization_endpoint,
    document.token_endpoint,
    document.revocation_endpoint,
  ];
  if (document.issuer !== url || endpoints.some((endpoint) => !endpoint.startsWith(`${url}/`))) {
    return yield* new ConnectServerUnsupportedError({ host });
  }
  const sealedPushGateway = normalizeSecureRelayUrl(document.t3_connect.sealed_push_gateway ?? "");
  return {
    url,
    name: document.t3_connect.name.trim(),
    authorizationEndpoint: document.authorization_endpoint,
    tokenEndpoint: document.token_endpoint,
    revocationEndpoint: document.revocation_endpoint,
    pushNotifications: document.t3_connect.push_notifications ?? false,
    ...(sealedPushGateway === null ? {} : { sealedPushGateway }),
  };
});

function secureHost(value: string): string | null {
  try {
    const url = new URL(value);
    const secure = url.protocol === "https:" && !url.username && !url.password && !url.hash;
    return secure ? url.host : null;
  } catch {
    return null;
  }
}

/**
 * A server that leaves sign-in to a provider. The server vouches for the provider by naming it,
 * and the provider for its own endpoints, which need not be on its host.
 */
const discoverProvider = Effect.fn("clientRuntime.connectServer.discoverProvider")(function* (
  url: string,
  { issuer, clientId }: { readonly issuer: string; readonly clientId: string },
): Effect.fn.Return<ConnectServer, DiscoveryError, HttpClient.HttpClient> {
  const serverHost = connectServerHost({ url });
  const host = secureHost(issuer);
  if (host === null || /[?|\s]/u.test(issuer) || clientId.trim() !== clientId) {
    return yield* new ConnectServerUnsupportedError({ host: serverHost });
  }
  const document = yield* readDocument({
    url: `${issuer.replace(/\/+$/u, "")}${DISCOVERY_PATH}`,
    schema: ProviderDocument,
    host,
    serverHost,
  });
  const revocationEndpoint = document.revocation_endpoint;
  const endpoints = [
    document.authorization_endpoint,
    document.token_endpoint,
    ...(revocationEndpoint === undefined ? [] : [revocationEndpoint]),
  ];
  if (document.issuer !== issuer || endpoints.some((endpoint) => secureHost(endpoint) === null)) {
    return yield* new ConnectServerUnsupportedError({ host: serverHost });
  }
  return {
    url,
    name: serverHost,
    provider: {
      issuer,
      clientId,
      namesItself: document.authorization_response_iss_parameter_supported ?? false,
    },
    authorizationEndpoint: document.authorization_endpoint,
    tokenEndpoint: document.token_endpoint,
    ...(revocationEndpoint === undefined ? {} : { revocationEndpoint }),
    pushNotifications: false,
  };
});

/** Reads what the server at `url` says about itself, and how it signs people in. */
export const discoverConnectServer = Effect.fn("clientRuntime.connectServer.discover")(function* (
  url: string,
): Effect.fn.Return<ConnectServer, DiscoveryError, HttpClient.HttpClient> {
  const host = connectServerHost({ url });
  // Both at once: a server has one of them, and one that does not answer is waited for only once.
  const [own, service] = yield* Effect.all(
    [
      Effect.result(discoverOwnSignIn(url)),
      Effect.result(
        readDocument({
          url: `${url}${SERVICE_PATH}`,
          schema: ServiceDocument,
          host,
          serverHost: host,
        }),
      ),
    ],
    { concurrency: 2 },
  );
  if (own._tag === "Success") return own.success;
  if (service._tag === "Failure") return yield* own.failure;
  if (service.success.oidc === null) return yield* new ConnectServerUnsupportedError({ host });
  return yield* discoverProvider(url, service.success.oidc);
});

/** What the app must remember between opening the browser and its answer. */
export const ConnectServerSignInRequest = Schema.Struct({
  server: ConnectServer,
  clientId: Schema.String,
  redirectUri: Schema.String,
  state: Schema.String,
  nonce: Schema.String,
  verifier: Schema.String,
});
export type ConnectServerSignInRequest = typeof ConnectServerSignInRequest.Type;

export const makeConnectServerSignInRequest = Effect.fn(
  "clientRuntime.connectServer.makeSignInRequest",
)(function* (input: Pick<ConnectServerSignInRequest, "server" | "clientId" | "redirectUri">) {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const clientId = input.server.provider?.clientId ?? input.clientId;
  const request: ConnectServerSignInRequest = {
    server: input.server,
    clientId,
    redirectUri: input.redirectUri,
    state: Base64Url.encode(yield* random.randomBytes(16)),
    nonce: Base64Url.encode(yield* random.randomBytes(16)),
    verifier: Base64Url.encode(yield* random.randomBytes(32)),
  };
  const authorizationUrl = new URL(
    buildConnectClerkAuthorizeUrl({
      authorizationEndpoint: input.server.authorizationEndpoint,
      clientId,
      redirectUri: input.redirectUri,
      scopes: CONNECT_OAUTH_SCOPES,
      state: request.state,
      challenge: Base64Url.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(request.verifier)),
      ),
    }),
  );
  authorizationUrl.searchParams.set("nonce", request.nonce);
  return { request, authorizationUrl: authorizationUrl.toString() };
});

// Read over TLS from the issuer itself, so its signature adds nothing (OpenID Connect Core 3.1.3.7).
const readClaims = (idToken: string | undefined) =>
  idToken === undefined
    ? Effect.succeed(null)
    : decodeRelayJwt(idToken).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(IdentityClaims)),
        Effect.option,
        Effect.map(Option.getOrNull),
      );

/** The grant, or null when a provider sent no ID token, and whom an ID token names. */
const readTokens = Effect.fnUntraced(function* (
  server: ConnectServer,
  response: HttpClientResponse.HttpClientResponse,
) {
  if (server.provider === undefined) {
    const tokens = yield* HttpClientResponse.schemaBodyJson(TokenResponse)(response);
    const grant: ConnectServerGrant = {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAtMillis: (yield* Clock.currentTimeMillis) + tokens.expires_in * 1_000,
    };
    return { grant, claims: yield* readClaims(tokens.id_token) };
  }
  const tokens = yield* HttpClientResponse.schemaBodyJson(ProviderTokenResponse)(response);
  const claims = yield* readClaims(tokens.id_token);
  if (tokens.id_token === undefined || claims?.exp === undefined) return { grant: null, claims };
  const grant: ConnectServerGrant = {
    accessToken: tokens.id_token,
    refreshToken: tokens.refresh_token ?? null,
    expiresAtMillis: claims.exp * 1_000,
  };
  return { grant, claims };
});

/** The server's name for whom the claims identify, or null when they are not for this sign-in. */
function subjectOf(
  { provider, url }: ConnectServer,
  clientId: string,
  claims: IdentityClaims,
): string | null {
  const audience = [claims.aud].flat();
  if (provider === undefined) {
    return claims.iss === url && audience.includes(clientId) ? claims.sub : null;
  }
  return claims.iss === provider.issuer && audience.length === 1 && audience[0] === clientId
    ? `oidc:${provider.issuer}|${claims.sub}`
    : null;
}

/** Checks the browser's answer against the request and exchanges its code for the account. */
export const completeConnectServerSignIn = Effect.fn("clientRuntime.connectServer.completeSignIn")(
  function* (
    request: ConnectServerSignInRequest,
    callbackUrl: string,
  ): Effect.fn.Return<
    ConnectServerAccount,
    ConnectServerAccessDeniedError | ConnectServerSignInError | ConnectServerUnreachableError,
    HttpClient.HttpClient
  > {
    const { server } = request;
    const host = connectServerHost(server);
    const [address, query = ""] = callbackUrl.split(/[?#]/u);
    const answer = new URLSearchParams(query);
    const issuer = answer.get("iss");
    const isFromIssuer =
      issuer === null
        ? server.provider?.namesItself === false
        : issuer === (server.provider?.issuer ?? server.url);
    if (address !== request.redirectUri || answer.get("state") !== request.state || !isFromIssuer) {
      return yield* new ConnectServerSignInError({ host, stage: "callback" });
    }
    if (answer.get("error") === "access_denied") {
      return yield* new ConnectServerAccessDeniedError({ host });
    }
    const code = answer.get("code");
    if (!code) return yield* new ConnectServerSignInError({ host, stage: "callback" });

    const { grant, claims } = yield* execute(
      HttpClientRequest.post(server.tokenEndpoint).pipe(
        HttpClientRequest.bodyUrlParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: request.redirectUri,
          client_id: request.clientId,
          code_verifier: request.verifier,
        }),
      ),
    ).pipe(
      Effect.flatMap((response) => readTokens(server, response)),
      Effect.catchTags({
        HttpClientError: (cause) =>
          Effect.fail(
            isUnanswered(cause)
              ? new ConnectServerUnreachableError({ host, cause })
              : new ConnectServerSignInError({ host, stage: "token", cause }),
          ),
        SchemaError: (cause) =>
          Effect.fail(new ConnectServerSignInError({ host, stage: "token", cause })),
        TimeoutError: (cause) => Effect.fail(new ConnectServerUnreachableError({ host, cause })),
      }),
    );
    const subject = claims === null ? null : subjectOf(server, request.clientId, claims);
    if (grant === null || subject === null || claims?.nonce !== request.nonce) {
      return yield* new ConnectServerSignInError({ host, stage: "identity" });
    }
    return { subject, email: claims.email ?? null, grant };
  },
);

export const refreshConnectServerGrant = Effect.fn("clientRuntime.connectServer.refresh")(
  function* (input: {
    readonly server: ConnectServer;
    readonly clientId: string;
    readonly account: ConnectServerAccount;
  }): Effect.fn.Return<
    ConnectServerGrant,
    ConnectServerSessionEndedError | ConnectServerUnreachableError,
    HttpClient.HttpClient
  > {
    const { server, account } = input;
    const { refreshToken } = account.grant;
    const clientId = server.provider?.clientId ?? input.clientId;
    const host = connectServerHost(server);
    const unreachable = (cause: unknown) => new ConnectServerUnreachableError({ host, cause });
    if (refreshToken === null) return yield* new ConnectServerSessionEndedError({ host });
    const { grant, claims } = yield* execute(
      HttpClientRequest.post(server.tokenEndpoint).pipe(
        HttpClientRequest.bodyUrlParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: clientId,
        }),
      ),
    ).pipe(
      Effect.flatMap((response) => readTokens(server, response)),
      Effect.catchTags({
        HttpClientError: Effect.fnUntraced(function* (cause) {
          if (cause.response?.status !== 400) return yield* unreachable(cause);
          const { error } = yield* HttpClientResponse.schemaBodyJson(OAuthError)(
            cause.response,
          ).pipe(Effect.mapError(unreachable));
          return yield* error === "invalid_grant"
            ? new ConnectServerSessionEndedError({ host })
            : unreachable(cause);
        }),
        SchemaError: (cause) => Effect.fail(unreachable(cause)),
        TimeoutError: (cause) => Effect.fail(unreachable(cause)),
      }),
      // A lost answer may have spent this refresh token. Servers take it again for a short while
      // (Agent Uplink: a minute) and later end the sign-in, so every attempt fits in that time.
      Effect.retry({
        while: (error) => error._tag === "ConnectServerUnreachableError",
        schedule: Schedule.exponential("1 second"),
        times: 3,
      }),
    );
    if (server.provider !== undefined) {
      // Only a new ID token for the same account keeps the sign-in: the server takes nothing else.
      const subject = claims === null ? null : subjectOf(server, clientId, claims);
      if (subject !== account.subject) return yield* new ConnectServerSessionEndedError({ host });
    }
    if (grant === null) return yield* new ConnectServerSessionEndedError({ host });
    // A provider that does not rotate refresh tokens leaves out the one it already gave.
    return { ...grant, refreshToken: grant.refreshToken ?? refreshToken };
  },
);

export const revokeConnectServerGrant = Effect.fn("clientRuntime.connectServer.revoke")(
  function* (input: {
    readonly server: ConnectServer;
    readonly clientId: string;
    readonly account: ConnectServerAccount;
  }): Effect.fn.Return<void, ConnectServerUnreachableError, HttpClient.HttpClient> {
    const { server } = input;
    const { refreshToken } = input.account.grant;
    // A provider may offer no revocation, and then its tokens only run out.
    if (server.revocationEndpoint === undefined || refreshToken === null) return;
    yield* execute(
      HttpClientRequest.post(server.revocationEndpoint).pipe(
        HttpClientRequest.bodyUrlParams({
          token: refreshToken,
          client_id: server.provider?.clientId ?? input.clientId,
        }),
      ),
    ).pipe(
      Effect.mapError(
        (cause) => new ConnectServerUnreachableError({ host: connectServerHost(server), cause }),
      ),
    );
  },
);
