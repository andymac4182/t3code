import { describe, expect, it, vi } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as RpcHttp from "../rpc/http.ts";
import {
  completeConnectServerSignIn,
  type ConnectServer,
  type ConnectServerAccount,
  connectServerProviderHost,
  discoverConnectServer,
  makeConnectServerSignInRequest,
  parseConnectServerAddress,
} from "./connectServer.ts";
import { type ConnectServerRecord, createConnectServerSession } from "./connectServerSession.ts";

const URL_UNDER_TEST = "https://home.t3.example.test";
const REDIRECT_URI = "dev.example:/oauth/callback";
const DOCUMENT = {
  issuer: URL_UNDER_TEST,
  authorization_endpoint: `${URL_UNDER_TEST}/oauth/authorize`,
  token_endpoint: `${URL_UNDER_TEST}/oauth/token`,
  revocation_endpoint: `${URL_UNDER_TEST}/oauth/revoke`,
  t3_connect: { version: 1, name: "Home" },
};
const SERVER = {
  url: URL_UNDER_TEST,
  name: "Home",
  authorizationEndpoint: DOCUMENT.authorization_endpoint,
  tokenEndpoint: DOCUMENT.token_endpoint,
  revocationEndpoint: DOCUMENT.revocation_endpoint,
  pushNotifications: false,
};

const ISSUER = "https://login.example.test/realms/t3";
const PROVIDER_DOCUMENT = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/auth`,
  token_endpoint: "https://tokens.example.test/token",
  revocation_endpoint: `${ISSUER}/revoke`,
};
const PROVIDER_SERVER: ConnectServer = {
  url: URL_UNDER_TEST,
  name: "home.t3.example.test",
  provider: { issuer: ISSUER, clientId: "t3-app", namesItself: false },
  authorizationEndpoint: PROVIDER_DOCUMENT.authorization_endpoint,
  tokenEndpoint: PROVIDER_DOCUMENT.token_endpoint,
  revocationEndpoint: PROVIDER_DOCUMENT.revocation_endpoint,
  pushNotifications: false,
};

type Handler = (form: URLSearchParams, url: string) => Response | Promise<Response>;

const layerServer = (handler: Handler) =>
  Layer.mergeAll(
    RpcHttp.layerRemoteHttpClient(async (input, init) => {
      const body = init?.body;
      const form = body instanceof Uint8Array ? new TextDecoder().decode(body) : String(body ?? "");
      return await handler(new URLSearchParams(form), String(input));
    }),
    SecureRandom.layerWebCrypto,
    Digest.layerWebCrypto,
  );

function idToken(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "EdDSA" })}.${encode(claims)}.c2lnbmF0dXJl`;
}

describe("parseConnectServerAddress", () => {
  it.each([
    ["home.t3.example.com", "https://home.t3.example.com"],
    [" https://Home.t3.example.com/ ", "https://home.t3.example.com"],
    ["home.t3.example.com:8443", "https://home.t3.example.com:8443"],
    ["http://home.t3.example.com", null],
    ["home.t3.example.com/tenant", null],
    ["home.t3.example.com?server=other", null],
    ["t3.codes@evil.example", null],
    ["", null],
  ])("reads %j as %j", (address, expected) => {
    expect(parseConnectServerAddress(address)).toBe(expected);
  });
});

describe("discoverConnectServer", () => {
  it.effect("accepts a server that keeps sign-in on its own origin", () =>
    Effect.gen(function* () {
      expect(yield* discoverConnectServer(URL_UNDER_TEST)).toEqual(SERVER);
    }).pipe(Effect.provide(layerServer(() => Response.json(DOCUMENT)))),
  );

  it.effect.each([
    ["https://push.example.test/", "https://push.example.test"],
    ["http://push.example.test", undefined],
  ])("reads the gateway %s for sealed alerts", ([gateway, expected]) =>
    Effect.gen(function* () {
      expect(yield* discoverConnectServer(URL_UNDER_TEST)).toEqual({
        ...SERVER,
        ...(expected ? { sealedPushGateway: expected } : {}),
      });
    }).pipe(
      Effect.provide(
        layerServer(() =>
          Response.json({
            ...DOCUMENT,
            t3_connect: { ...DOCUMENT.t3_connect, sealed_push_gateway: gateway },
          }),
        ),
      ),
    ),
  );

  it.effect.each([
    ["another issuer", { ...DOCUMENT, issuer: "https://other.example.test" }],
    [
      "a token endpoint elsewhere",
      { ...DOCUMENT, token_endpoint: `${URL_UNDER_TEST}.evil.example/oauth/token` },
    ],
    ["an ordinary OpenID provider", { ...DOCUMENT, t3_connect: undefined }],
    ["a version this app does not know", { ...DOCUMENT, t3_connect: { version: 2, name: "x" } }],
  ])("refuses %s", ([, document]) =>
    Effect.gen(function* () {
      const error = yield* discoverConnectServer(URL_UNDER_TEST).pipe(Effect.flip);
      expect(error._tag).toBe("ConnectServerUnsupportedError");
    }).pipe(Effect.provide(layerServer(() => Response.json(document)))),
  );
});

describe("discoverConnectServer with a provider on another host", () => {
  // What pingdotgg/t3code#65698 serves at 3418199dc0e1.
  const SERVICE = { oidc: { issuer: ISSUER, clientId: "t3-app" }, managedTunnels: true };
  const discover = (service: unknown, provider: unknown) =>
    discoverConnectServer(URL_UNDER_TEST).pipe(
      Effect.provide(
        layerServer((_form, url) => {
          if (url === `${URL_UNDER_TEST}/.well-known/t3-relay`) return Response.json(service);
          if (url === `${ISSUER}/.well-known/openid-configuration`) return Response.json(provider);
          return new Response(null, { status: 404 });
        }),
      ),
    );

  it.effect("uses the provider and the client ID the server names", () =>
    Effect.gen(function* () {
      const server = yield* discover(SERVICE, PROVIDER_DOCUMENT);
      expect(server).toEqual(PROVIDER_SERVER);
      expect(connectServerProviderHost(server)).toBe("login.example.test");

      const { request, authorizationUrl } = yield* makeConnectServerSignInRequest({
        server,
        clientId: "t3-mobile",
        redirectUri: REDIRECT_URI,
      }).pipe(Effect.provide(layerServer(() => new Response(null, { status: 500 }))));
      expect(request.clientId).toBe("t3-app");
      expect(new URL(authorizationUrl).searchParams.get("client_id")).toBe("t3-app");
      expect(authorizationUrl.startsWith(`${ISSUER}/auth?`)).toBe(true);
    }),
  );

  it.effect("names the host of the sign-in page too when it is not the provider's", () =>
    Effect.gen(function* () {
      const server = yield* discover(SERVICE, {
        ...PROVIDER_DOCUMENT,
        authorization_endpoint: "https://accounts.example.test/authorize",
      });
      expect(connectServerProviderHost(server)).toBe("login.example.test, accounts.example.test");
    }),
  );

  it.effect("prefers the server's own sign-in page, which names no provider", () =>
    Effect.gen(function* () {
      const server = yield* discoverConnectServer(URL_UNDER_TEST).pipe(
        Effect.provide(
          layerServer((_form, url) =>
            Response.json(url.endsWith("/t3-relay") ? SERVICE : DOCUMENT),
          ),
        ),
      );
      expect(server).toEqual(SERVER);
      expect(connectServerProviderHost(server)).toBeNull();
    }),
  );

  it.effect.each([
    ["a relay that signs in with Clerk", { oidc: null, managedTunnels: true }, PROVIDER_DOCUMENT],
    [
      "a provider without TLS",
      { oidc: { issuer: "http://login.example.test", clientId: "t3-app" } },
      PROVIDER_DOCUMENT,
    ],
    [
      "a provider address with a user name",
      { oidc: { issuer: "https://t3@login.example.test", clientId: "t3-app" } },
      PROVIDER_DOCUMENT,
    ],
    ["another issuer", SERVICE, { ...PROVIDER_DOCUMENT, issuer: "https://other.example.test" }],
    [
      "a token endpoint without TLS",
      SERVICE,
      { ...PROVIDER_DOCUMENT, token_endpoint: "http://login.example.test/token" },
    ],
  ] as const)("refuses %s", ([, service, provider]) =>
    Effect.gen(function* () {
      const error = yield* discover(service, provider).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "ConnectServerUnsupportedError",
        host: "home.t3.example.test",
      });
    }),
  );

  it.effect("says which of the two hosts does not answer", () =>
    Effect.gen(function* () {
      const error = yield* discoverConnectServer(URL_UNDER_TEST).pipe(
        Effect.flip,
        Effect.provide(
          layerServer((_form, url) => {
            if (url.startsWith(ISSUER)) throw new TypeError("no route");
            return url.endsWith("/t3-relay")
              ? Response.json(SERVICE)
              : new Response(null, { status: 404 });
          }),
        ),
      );
      expect(error).toMatchObject({
        _tag: "ConnectServerUnreachableError",
        host: "login.example.test",
      });
    }),
  );
});

describe("completeConnectServerSignIn", () => {
  const signIn = (options: {
    readonly answer?: Record<string, string>;
    readonly claims?: Record<string, unknown>;
  }) => {
    const exchanges: Array<Record<string, string>> = [];
    let nonce = "";
    const layer = layerServer((form) => {
      exchanges.push(Object.fromEntries(form));
      return Response.json({
        access_token: "access-1",
        refresh_token: "refresh-1",
        expires_in: 3_600,
        id_token: idToken({
          iss: URL_UNDER_TEST,
          aud: "t3-mobile",
          sub: "user_1",
          nonce,
          email: "andy@example.test",
          ...options.claims,
        }),
      });
    });
    return Effect.gen(function* () {
      const { request, authorizationUrl } = yield* makeConnectServerSignInRequest({
        server: SERVER,
        clientId: "t3-mobile",
        redirectUri: REDIRECT_URI,
      });
      const asked = new URL(authorizationUrl).searchParams;
      nonce = asked.get("nonce")!;
      const answer = new URLSearchParams({
        code: "code-1",
        state: asked.get("state")!,
        iss: URL_UNDER_TEST,
        ...options.answer,
      });
      const result = yield* completeConnectServerSignIn(
        request,
        `${REDIRECT_URI}?${answer.toString()}`,
      ).pipe(Effect.result);
      return { result, exchanges, asked };
    }).pipe(Effect.provide(layer));
  };

  it.effect("exchanges the code with the verifier behind the challenge", () =>
    Effect.gen(function* () {
      const { result, exchanges, asked } = yield* signIn({});
      expect(result).toMatchObject({
        success: {
          subject: "user_1",
          email: "andy@example.test",
          grant: { accessToken: "access-1", refreshToken: "refresh-1" },
        },
      });
      const verifier = new TextEncoder().encode(exchanges[0]!.code_verifier);
      const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", verifier));
      expect(asked.get("code_challenge")).toBe(Buffer.from(digest).toString("base64url"));
      expect(asked.get("code_challenge_method")).toBe("S256");
    }),
  );

  it.effect.each([
    { from: "another state", answer: { state: "forged" } },
    { from: "another issuer", answer: { iss: "https://other.example.test" } },
    { from: "a refusal", answer: { error: "access_denied" } },
  ])("never sends the code after $from", ({ answer }) =>
    Effect.gen(function* () {
      const { result, exchanges } = yield* signIn({ answer });
      expect(result._tag).toBe("Failure");
      expect(exchanges).toEqual([]);
    }),
  );

  it.effect.each([
    { from: "another sign-in", claims: { nonce: "replayed" } },
    { from: "another client", claims: { aud: ["t3-web"] } },
    { from: "another issuer", claims: { iss: "https://other.example.test" } },
  ])("refuses an identity from $from", ({ claims }) =>
    Effect.gen(function* () {
      const { result } = yield* signIn({ claims });
      expect(result).toMatchObject({
        failure: { _tag: "ConnectServerSignInError", stage: "identity" },
      });
    }),
  );
});

describe("completeConnectServerSignIn with a provider on another host", () => {
  const signIn = (options: {
    readonly server?: ConnectServer;
    readonly answer?: Record<string, string>;
    readonly claims?: Record<string, unknown>;
    readonly tokens?: Record<string, unknown>;
  }) => {
    const asked: Array<{ readonly url: string; readonly form: Record<string, string> }> = [];
    let nonce = "";
    const layer = layerServer((form, url) => {
      asked.push({ url, form: Object.fromEntries(form) });
      return Response.json({
        access_token: "provider-access",
        refresh_token: "refresh-1",
        expires_in: 60,
        id_token: idToken({
          iss: ISSUER,
          aud: "t3-app",
          sub: "user_1",
          nonce,
          exp: 5_000,
          ...options.claims,
        }),
        ...options.tokens,
      });
    });
    return Effect.gen(function* () {
      const { request } = yield* makeConnectServerSignInRequest({
        server: options.server ?? PROVIDER_SERVER,
        clientId: "t3-mobile",
        redirectUri: REDIRECT_URI,
      });
      nonce = request.nonce;
      const answer = new URLSearchParams({
        code: "code-1",
        state: request.state,
        ...options.answer,
      });
      const result = yield* completeConnectServerSignIn(
        request,
        `${REDIRECT_URI}?${answer.toString()}`,
      ).pipe(Effect.result);
      return { result, asked };
    }).pipe(Effect.provide(layer));
  };

  it.effect("keeps the ID token for the server, and names the account as the relay does", () =>
    Effect.gen(function* () {
      const { result, asked } = yield* signIn({});
      expect(result).toMatchObject({
        success: {
          subject: `oidc:${ISSUER}|user_1`,
          grant: { refreshToken: "refresh-1", expiresAtMillis: 5_000_000 },
        },
      });
      const token = result._tag === "Success" ? result.success.grant.accessToken : "";
      expect(token.split(".")).toHaveLength(3);
      expect(asked).toMatchObject([
        { url: PROVIDER_DOCUMENT.token_endpoint, form: { client_id: "t3-app" } },
      ]);
    }),
  );

  it.effect("signs in without a refresh token", () =>
    Effect.gen(function* () {
      const { result } = yield* signIn({ tokens: { refresh_token: undefined } });
      expect(result).toMatchObject({ success: { grant: { refreshToken: null } } });
    }),
  );

  const naming: ConnectServer = {
    ...PROVIDER_SERVER,
    provider: { ...PROVIDER_SERVER.provider!, namesItself: true },
  };
  it.effect.each([
    { from: "another provider", server: PROVIDER_SERVER, answer: { iss: "https://evil.example" } },
    { from: "a provider that left out its name", server: naming, answer: {} },
  ])("never sends the code after an answer from $from", ({ server, answer }) =>
    Effect.gen(function* () {
      const { result, asked } = yield* signIn({ server, answer });
      expect(result._tag).toBe("Failure");
      expect(asked).toEqual([]);
    }),
  );

  it.effect.each([
    { from: "another sign-in", claims: { nonce: "replayed" }, tokens: {} },
    { from: "no sign-in it names", claims: { nonce: undefined }, tokens: {} },
    { from: "another client", claims: { aud: "t3-mobile" }, tokens: {} },
    { from: "several clients", claims: { aud: ["t3-app", "other"] }, tokens: {} },
    { from: "the server itself", claims: { iss: URL_UNDER_TEST }, tokens: {} },
    { from: "a token that never ends", claims: { exp: undefined }, tokens: {} },
    { from: "no ID token", claims: {}, tokens: { id_token: undefined } },
  ])("refuses an identity from $from", ({ claims, tokens }) =>
    Effect.gen(function* () {
      const { result } = yield* signIn({ claims, tokens });
      expect(result).toMatchObject({
        failure: { _tag: "ConnectServerSignInError", stage: "identity" },
      });
    }),
  );
});

describe("createConnectServerSession", () => {
  const account = (expiresAtMillis: number): ConnectServerAccount => ({
    subject: "user_1",
    email: null,
    grant: { accessToken: "access-1", refreshToken: "refresh-1", expiresAtMillis },
  });

  const open = Effect.fnUntraced(function* (
    record: Partial<ConnectServerRecord>,
    handler: Handler,
    savedElsewhere?: () => ConnectServerAccount | null,
    savedServer = SERVER,
  ) {
    const runPromise = yield* FiberSet.makeRuntimePromise();
    const saved: ConnectServerRecord[] = [];
    const users: Array<string | null> = [];
    const session = createConnectServerSession({
      record: { server: SERVER, account: null, ...record },
      clientId: "t3-mobile",
      save: async (next) => {
        saved.push(next);
      },
      ...(savedElsewhere && {
        exclusively: (refresh) => refresh({ server: savedServer, account: savedElsewhere() }),
      }),
      runPromise: (effect) => runPromise(Effect.provide(effect, layerServer(handler))),
    });
    session.addListener(({ user }) => users.push(user?.id ?? null));
    return { session, saved, users };
  });

  it.effect(
    "refreshes an expired token once for every reader and saves the new refresh token",
    () =>
      Effect.gen(function* () {
        let refreshes = 0;
        const { session, saved } = yield* open({ account: account(0) }, () => {
          refreshes += 1;
          return Response.json({
            access_token: "access-2",
            refresh_token: "refresh-2",
            expires_in: 3_600,
          });
        });

        expect(
          yield* Effect.promise(() => Promise.all([session.readToken(), session.readToken()])),
        ).toEqual(["access-2", "access-2"]);
        expect(refreshes).toBe(1);
        expect(saved.at(-1)?.account?.grant.refreshToken).toBe("refresh-2");
      }),
  );

  it.effect("keeps what the server says about itself when the user signs in again", () =>
    Effect.gen(function* () {
      const { session, saved } = yield* open({}, () => new Response(null, { status: 500 }));
      const now = { ...SERVER, name: "Home 2", sealedPushGateway: "https://push.example.test" };
      yield* Effect.promise(() => session.signIn(now, account(0)));
      expect(session.server).toEqual(now);
      expect(saved.at(-1)?.server).toEqual(now);

      // Another window that was open the whole time.
      const other = yield* open({}, () => new Response(null, { status: 500 }));
      other.session.adopt(saved.at(-1) ?? null);
      expect(other.session.server).toEqual(now);
    }),
  );

  it.effect("signs out only when the server ends the sign-in, not when it fails to answer", () =>
    Effect.gen(function* () {
      let answer = new Response(null, { status: 503 });
      const { session, saved, users } = yield* open({ account: account(0) }, () => answer);

      const failure = expect(session.readToken()).rejects.toMatchObject({
        _tag: "ConnectServerUnreachableError",
      });
      yield* TestClock.adjust("1 minute");
      yield* Effect.promise(() => failure);
      expect(session.getAccount()).not.toBeNull();

      answer = Response.json({ error: "invalid_grant" }, { status: 400 });
      expect(yield* Effect.promise(session.readToken)).toBeNull();
      expect(saved.at(-1)?.account).toBeNull();
      expect(users).toEqual([`${URL_UNDER_TEST}#user_1`, null]);
    }),
  );

  // The server ends a sign-in whose spent refresh token comes back later than a minute.
  it.effect("asks again within the minute when the server's answer is lost", () =>
    Effect.gen(function* () {
      const asked: Array<string | null> = [];
      const { session } = yield* open({ account: account(0) }, (form) => {
        asked.push(form.get("refresh_token"));
        if (asked.length === 1) throw new TypeError("connection lost");
        return Response.json({
          access_token: "access-2",
          refresh_token: "refresh-2",
          expires_in: 3_600,
        });
      });

      const token = session.readToken().catch((error: unknown) => error);
      yield* TestClock.adjust("59 seconds");
      expect(yield* Effect.promise(() => token)).toBe("access-2");
      expect(asked).toEqual(["refresh-1", "refresh-1"]);
    }),
  );

  it.effect("keeps the token for cleanup after a sign-out, then revokes it", () =>
    Effect.gen(function* () {
      const revoked: Array<string | null> = [];
      const { session, saved } = yield* open(
        { account: account(Number.MAX_SAFE_INTEGER) },
        (form, url) => {
          expect(url).toBe(SERVER.revocationEndpoint);
          revoked.push(form.get("token"));
          return new Response(null);
        },
      );

      yield* Effect.promise(session.signOut);
      expect(saved.at(-1)).toEqual({ server: SERVER, account: null });
      expect(yield* Effect.promise(session.readToken)).toBe("access-1");

      yield* Effect.promise(session.finishSignOut);
      expect(revoked).toEqual(["refresh-1"]);
      expect(yield* Effect.promise(session.readToken)).toBeNull();
    }),
  );

  it.effect("uses the tokens another window saved instead of a spent refresh token", () =>
    Effect.gen(function* () {
      let saved: ConnectServerAccount | null = {
        ...account(Number.MAX_SAFE_INTEGER),
        grant: {
          accessToken: "access-2",
          refreshToken: "refresh-2",
          expiresAtMillis: Number.MAX_SAFE_INTEGER,
        },
      };
      const refused = () => Response.json({ error: "invalid_grant" }, { status: 400 });
      const { session } = yield* open({ account: account(0) }, refused, () => saved);
      expect(yield* Effect.promise(session.readToken)).toBe("access-2");

      saved = null;
      const signedOut = yield* open({ account: account(0) }, refused, () => saved);
      expect(yield* Effect.promise(signedOut.session.readToken)).toBeNull();
      expect(signedOut.users).toEqual([`${URL_UNDER_TEST}#user_1`, null]);
    }),
  );

  it.effect("never uses tokens another window saved for another server", () =>
    Effect.gen(function* () {
      const asked: string[] = [];
      const { session } = yield* open(
        { account: account(0) },
        (_form, url) => {
          asked.push(url);
          return new Response(null, { status: 503 });
        },
        () => ({
          ...account(Number.MAX_SAFE_INTEGER),
          grant: {
            accessToken: "other-access",
            refreshToken: "other-refresh",
            expiresAtMillis: Number.MAX_SAFE_INTEGER,
          },
        }),
        { ...SERVER, url: "https://other.t3.example.test" },
      );
      expect(yield* Effect.promise(session.readToken)).toBeNull();
      expect(asked).toEqual([]);
    }),
  );

  describe("with a provider on another host", () => {
    const SUBJECT = `oidc:${ISSUER}|user_1`;
    const signedIn = (refreshToken: string | null): ConnectServerAccount => ({
      subject: SUBJECT,
      email: null,
      grant: { accessToken: "id-1", refreshToken, expiresAtMillis: 0 },
    });
    const renewed = (claims: Record<string, unknown> = {}) =>
      idToken({ iss: ISSUER, aud: "t3-app", sub: "user_1", exp: 9_999_999_999, ...claims });

    it.effect("renews the ID token and keeps a refresh token the provider does not change", () =>
      Effect.gen(function* () {
        const asked: Array<Record<string, string>> = [];
        const { session, saved } = yield* open(
          { server: PROVIDER_SERVER, account: signedIn("refresh-1") },
          (form, url) => {
            expect(url).toBe(PROVIDER_DOCUMENT.token_endpoint);
            asked.push(Object.fromEntries(form));
            return Response.json({ access_token: "provider-access", id_token: renewed() });
          },
        );
        expect(yield* Effect.promise(session.readToken)).toBe(renewed());
        expect(asked).toMatchObject([{ client_id: "t3-app", refresh_token: "refresh-1" }]);
        expect(saved.at(-1)?.account?.grant.refreshToken).toBe("refresh-1");
      }),
    );

    it.effect.each([
      { when: "no new ID token", refreshToken: "refresh-1", id: undefined },
      { when: "another account", refreshToken: "refresh-1", id: renewed({ sub: "user_2" }) },
      { when: "another client", refreshToken: "refresh-1", id: renewed({ aud: "other" }) },
      { when: "no refresh token", refreshToken: null, id: renewed() },
    ])("ends the sign-in on $when", ({ refreshToken, id }) =>
      Effect.gen(function* () {
        const { session, saved } = yield* open(
          { server: PROVIDER_SERVER, account: signedIn(refreshToken) },
          () => Response.json({ access_token: "provider-access", id_token: id }),
        );
        expect(yield* Effect.promise(session.readToken)).toBeNull();
        expect(saved.at(-1)?.account).toBeNull();
      }),
    );

    it.effect("never sends a signed-out account's tokens to the provider that came after", () =>
      Effect.gen(function* () {
        const asked: string[] = [];
        const { session } = yield* open(
          { server: PROVIDER_SERVER, account: signedIn("refresh-1") },
          (_form, url) => {
            asked.push(url);
            return new Response(null);
          },
        );
        yield* Effect.promise(session.signOut);
        yield* Effect.promise(() =>
          session.signIn(
            { ...PROVIDER_SERVER, revocationEndpoint: "https://new.example.test/revoke" },
            signedIn("refresh-2"),
          ),
        );
        yield* Effect.promise(session.finishSignOut);
        expect(asked).toEqual([PROVIDER_DOCUMENT.revocation_endpoint]);
      }),
    );

    it.effect("only forgets the tokens when the provider offers no revocation", () =>
      Effect.gen(function* () {
        const { revocationEndpoint: _, ...server } = PROVIDER_SERVER;
        const { session } = yield* open({ server, account: signedIn("refresh-1") }, () => {
          throw new Error("asked");
        });
        yield* Effect.promise(session.signOut);
        yield* Effect.promise(session.finishSignOut);
        expect(yield* Effect.promise(session.readToken)).toBeNull();
      }),
    );
  });

  it.effect("reports a sign-out before the first account on a new server, once", () =>
    Effect.gen(function* () {
      const { users, saved } = yield* open(
        { account: account(Number.MAX_SAFE_INTEGER), replacedServer: true },
        () => new Response(null),
      );
      expect(users).toEqual([null, `${URL_UNDER_TEST}#user_1`]);
      yield* Effect.promise(() => vi.waitFor(() => expect(saved).toHaveLength(1)));
      expect(saved[0]).not.toHaveProperty("replacedServer");
    }),
  );
});
