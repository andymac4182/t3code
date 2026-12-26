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
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { markedTextEnglish, type MarkedText } from "../errors/translatable.ts";

const REQUEST_TIMEOUT = Duration.seconds(10);
const DISCOVERY_PATH = "/.well-known/openid-configuration";

/** A T3 Connect server the user named, which signs them in itself. */
export const ConnectServer = Schema.Struct({
  /** Its origin, which is also the relay URL and the OAuth issuer. */
  url: Schema.String,
  /** Chosen by whoever runs the server: show it beside the host, never in its place. */
  name: Schema.String,
  authorizationEndpoint: Schema.String,
  tokenEndpoint: Schema.String,
  revocationEndpoint: Schema.String,
  pushNotifications: Schema.Boolean,
  /** Where it passes on alerts that only the phone can read, when it does. */
  sealedPushGateway: Schema.optionalKey(Schema.String),
});
export type ConnectServer = typeof ConnectServer.Type;

const ConnectServerGrant = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAtMillis: Schema.Number,
});
export type ConnectServerGrant = typeof ConnectServerGrant.Type;

export const ConnectServerAccount = Schema.Struct({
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

const TokenResponse = Schema.Struct({
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  expires_in: Schema.Number,
});
const SignInTokenResponse = Schema.Struct({
  ...TokenResponse.fields,
  id_token: Schema.NonEmptyString,
});

const IdentityClaims = Schema.Struct({
  iss: Schema.String,
  aud: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  sub: Schema.NonEmptyString,
  nonce: Schema.String,
  email: Schema.optional(Schema.String),
});

const OAuthError = Schema.Struct({ error: Schema.String });

const isUnanswered = (error: HttpClientError.HttpClientError): boolean =>
  error.response === undefined || error.response.status >= 500;

const execute = Effect.fn("clientRuntime.connectServer.execute")(function* (
  request: HttpClientRequest.HttpClientRequest,
) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  return yield* client.execute(request).pipe(
    Effect.timeout(REQUEST_TIMEOUT),
    // The address the user typed is the one they are shown, so it has to answer itself.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  );
});

/** Reads what the server at `url` says about itself, and checks that all of it stays there. */
export const discoverConnectServer = Effect.fn("clientRuntime.connectServer.discover")(function* (
  url: string,
): Effect.fn.Return<
  ConnectServer,
  ConnectServerUnreachableError | ConnectServerUnsupportedError,
  HttpClient.HttpClient
> {
  const host = connectServerHost({ url });
  const document = yield* execute(HttpClientRequest.get(`${url}${DISCOVERY_PATH}`)).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(DiscoveryDocument)),
    Effect.catchTags({
      HttpClientError: (cause) =>
        Effect.fail(
          isUnanswered(cause)
            ? new ConnectServerUnreachableError({ host, cause })
            : new ConnectServerUnsupportedError({ host, cause }),
        ),
      SchemaError: (cause) => Effect.fail(new ConnectServerUnsupportedError({ host, cause })),
      TimeoutError: (cause) => Effect.fail(new ConnectServerUnreachableError({ host, cause })),
    }),
  );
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
  const request: ConnectServerSignInRequest = {
    server: input.server,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    state: Base64Url.encode(yield* random.randomBytes(16)),
    nonce: Base64Url.encode(yield* random.randomBytes(16)),
    verifier: Base64Url.encode(yield* random.randomBytes(32)),
  };
  const authorizationUrl = new URL(
    buildConnectClerkAuthorizeUrl({
      authorizationEndpoint: input.server.authorizationEndpoint,
      clientId: input.clientId,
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

const toGrant = Effect.fnUntraced(function* (response: typeof TokenResponse.Type) {
  return {
    accessToken: response.access_token,
    refreshToken: response.refresh_token,
    expiresAtMillis: (yield* Clock.currentTimeMillis) + response.expires_in * 1_000,
  } satisfies ConnectServerGrant;
});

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
    if (
      address !== request.redirectUri ||
      answer.get("state") !== request.state ||
      answer.get("iss") !== server.url
    ) {
      return yield* new ConnectServerSignInError({ host, stage: "callback" });
    }
    if (answer.get("error") === "access_denied") {
      return yield* new ConnectServerAccessDeniedError({ host });
    }
    const code = answer.get("code");
    if (!code) return yield* new ConnectServerSignInError({ host, stage: "callback" });

    const response = yield* execute(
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
      Effect.flatMap(HttpClientResponse.schemaBodyJson(SignInTokenResponse)),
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
    // Read over TLS from the issuer itself, so its signature adds nothing (OpenID Connect Core 3.1.3.7).
    const claims = yield* decodeRelayJwt(response.id_token).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(IdentityClaims)),
      Effect.mapError((cause) => new ConnectServerSignInError({ host, stage: "identity", cause })),
    );
    if (
      claims.iss !== server.url ||
      claims.nonce !== request.nonce ||
      ![claims.aud].flat().includes(request.clientId)
    ) {
      return yield* new ConnectServerSignInError({ host, stage: "identity" });
    }
    return {
      subject: claims.sub,
      email: claims.email ?? null,
      grant: yield* toGrant(response),
    };
  },
);

export const refreshConnectServerGrant = Effect.fn("clientRuntime.connectServer.refresh")(
  function* (input: {
    readonly server: ConnectServer;
    readonly clientId: string;
    readonly refreshToken: string;
  }): Effect.fn.Return<
    ConnectServerGrant,
    ConnectServerSessionEndedError | ConnectServerUnreachableError,
    HttpClient.HttpClient
  > {
    const host = connectServerHost(input.server);
    const unreachable = (cause: unknown) => new ConnectServerUnreachableError({ host, cause });
    const response = yield* execute(
      HttpClientRequest.post(input.server.tokenEndpoint).pipe(
        HttpClientRequest.bodyUrlParams({
          grant_type: "refresh_token",
          refresh_token: input.refreshToken,
          client_id: input.clientId,
        }),
      ),
    ).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(TokenResponse)),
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
    return yield* toGrant(response);
  },
);

export const revokeConnectServerGrant = Effect.fn("clientRuntime.connectServer.revoke")(
  function* (input: {
    readonly server: ConnectServer;
    readonly clientId: string;
    readonly refreshToken: string;
  }): Effect.fn.Return<void, ConnectServerUnreachableError, HttpClient.HttpClient> {
    yield* execute(
      HttpClientRequest.post(input.server.revocationEndpoint).pipe(
        HttpClientRequest.bodyUrlParams({ token: input.refreshToken, client_id: input.clientId }),
      ),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ConnectServerUnreachableError({ host: connectServerHost(input.server), cause }),
      ),
    );
  },
);
