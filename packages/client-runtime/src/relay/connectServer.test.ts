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
  type ConnectServerAccount,
  discoverConnectServer,
  makeConnectServerSignInRequest,
  parseConnectServerAddress,
} from "./connectServer.ts";
import {
  type ConnectServerRecord,
  createConnectServerRegistry,
  createConnectServerSession,
  decodeConnectServerRecords,
  encodeConnectServerRecords,
} from "./connectServerSession.ts";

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

  it("merges changes from different tabs and never publishes a failed sign-in", async () => {
    let saved: ReadonlyArray<ConnectServerRecord> = [];
    let saving = true;
    const openTab = () =>
      createConnectServerRegistry({
        initialRecords: saved,
        clientId: "t3-web",
        exclusively: (update) => update(saved),
        save: async (records) => {
          if (!saving) throw new Error("Store unavailable");
          saved = records;
        },
        runPromise: () => Promise.reject(new Error("unexpected network call")),
      });
    const a = openTab();
    const b = openTab();
    const work = { ...SERVER, url: "https://work.example.test" };
    const user = account(Number.MAX_SAFE_INTEGER);
    await a.signIn(SERVER, user);
    await b.signIn(work, user);
    expect(saved.map((entry) => entry.server.url)).toEqual([SERVER.url, work.url]);
    await a.signOut(SERVER.url);
    expect(saved.map((entry) => entry.account)).toEqual([null, user]);
    await a.remove(SERVER.url);
    expect(saved.map((entry) => entry.server.url)).toEqual([work.url]);
    saving = false;
    await expect(b.signIn(SERVER, user)).rejects.toThrow("Store unavailable");
    expect(b.getSession(SERVER.url)).toBeNull();
    await expect(b.signIn(work, { ...user, subject: "user_2" })).rejects.toThrow();
    expect(b.getSession(work.url)?.getAccount()?.subject).toBe(user.subject);
  });

  it("coalesces legacy aliases of one origin and preserves the selected account", () => {
    const raw = encodeConnectServerRecords([
      { server: { ...SERVER, url: SERVER.url.toUpperCase() + ":443/" }, account: account(0) },
      { server: SERVER, account: null },
    ]);
    expect(decodeConnectServerRecords(raw!)).toEqual([{ server: SERVER, account: account(0) }]);
  });

  it("decodes legacy v1 and v2 multi-server records and manages multiple servers independently", async () => {
    const workServer = {
      ...SERVER,
      url: "https://work.t3.example.test",
      name: "Work",
      authorizationEndpoint: "https://work.t3.example.test/oauth/authorize",
      tokenEndpoint: "https://work.t3.example.test/oauth/token",
      revocationEndpoint: "https://work.t3.example.test/oauth/revoke",
    };
    const v1 = decodeConnectServerRecords(
      JSON.stringify({ server: SERVER, account: account(Number.MAX_SAFE_INTEGER) }),
    );
    expect(v1?.map((entry) => entry.server.url)).toEqual([SERVER.url]);

    const encodedV2 = encodeConnectServerRecords([
      { server: SERVER, account: account(Number.MAX_SAFE_INTEGER) },
      { server: workServer, account: null },
    ]);
    expect(encodedV2).not.toBeNull();
    const v2 = decodeConnectServerRecords(encodedV2!);
    expect(v2?.map((entry) => entry.server.url)).toEqual([SERVER.url, workServer.url]);
    expect(encodeConnectServerRecords([])).toBeNull();

    const savedSnapshots: Array<ReadonlyArray<ConnectServerRecord>> = [];
    const registry = createConnectServerRegistry({
      initialRecords: [{ server: SERVER, account: account(Number.MAX_SAFE_INTEGER) }],
      clientId: "t3-web",
      save: async (records) => {
        savedSnapshots.push(records);
      },
      runPromise: () => Promise.reject(new Error("unexpected network call")),
    });

    await registry.signIn(workServer, {
      ...account(Number.MAX_SAFE_INTEGER),
      subject: "user_work",
      email: "work@example.test",
    });
    expect(registry.getSessions().map((session) => session.server.url)).toEqual([
      SERVER.url,
      workServer.url,
    ]);

    await registry.signOut(SERVER.url);
    expect(registry.getSession(SERVER.url)?.getAccount()).toBeNull();
    expect(registry.getSession(workServer.url)?.getAccount()?.subject).toBe("user_work");

    await registry.remove(SERVER.url);
    expect(registry.getSessions().map((session) => session.server.url)).toEqual([workServer.url]);
    expect(savedSnapshots.at(-1)?.map((entry) => entry.server.url)).toEqual([workServer.url]);
  });
});
