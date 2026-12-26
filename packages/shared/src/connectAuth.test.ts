import { describe, expect, it } from "vite-plus/test";

import {
  CONNECT_DESKTOP_SIGN_IN_CLIENT_ID,
  buildConnectAuthorizeRequestUrl,
  buildConnectClerkAuthorizeUrl,
  connectDesktopSignInRequest,
  connectLoopbackRedirectUri,
  readConnectAuthorizeRequest,
} from "./connectAuth.ts";

describe("connectAuth", () => {
  it("round-trips state, challenge, and loopback port through the authorize URL fragment", () => {
    const url = buildConnectAuthorizeRequestUrl({
      hostedAppUrl: "https://app.t3.codes",
      state: "q7mK9xV2pL4nR8sT6wYzAQ",
      challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      loopbackPort: 34338,
    });
    const parsed = new URL(url);

    expect(parsed.origin).toBe("https://app.t3.codes");
    expect(parsed.pathname).toBe("/connect");
    expect(parsed.search).toBe("");
    expect(readConnectAuthorizeRequest(parsed)).toEqual({
      state: "q7mK9xV2pL4nR8sT6wYzAQ",
      challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      loopbackPort: 34338,
    });
    expect(connectLoopbackRedirectUri(34338)).toBe("http://127.0.0.1:34338/callback");
  });

  it("rejects authorize requests missing state, challenge, or port", () => {
    expect(readConnectAuthorizeRequest(new URL("https://app.t3.codes/connect"))).toBeNull();
    expect(
      readConnectAuthorizeRequest(new URL("https://app.t3.codes/connect#state=abc&port=34338")),
    ).toBeNull();
    expect(
      readConnectAuthorizeRequest(new URL("https://app.t3.codes/connect#challenge=abc&port=34338")),
    ).toBeNull();
    expect(
      readConnectAuthorizeRequest(new URL("https://app.t3.codes/connect#state=abc&challenge=abc")),
    ).toBeNull();
  });

  it("rejects authorize requests whose loopback port is corrupted", () => {
    for (const port of ["", "abc", "-1", "0", "65536", "34338x", "34 38"]) {
      const url = new URL(
        `https://app.t3.codes/connect#state=state-1&challenge=challenge-1&port=${encodeURIComponent(port)}`,
      );
      expect(readConnectAuthorizeRequest(url), port).toBeNull();
    }
  });

  it("receives a desktop sign-in only at its own loopback address", () => {
    const authorizationUrl = (overrides: { redirectUri?: string; endpoint?: string } = {}) =>
      buildConnectClerkAuthorizeUrl({
        authorizationEndpoint: overrides.endpoint ?? "https://home.t3.example.test/oauth/authorize",
        clientId: CONNECT_DESKTOP_SIGN_IN_CLIENT_ID,
        redirectUri: overrides.redirectUri ?? connectLoopbackRedirectUri(23_456),
        scopes: ["openid"],
        state: "q7mK9xV2pL4nR8sT6wYzAQ",
        challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      });
    const request = connectDesktopSignInRequest(authorizationUrl());
    const answer = `${request.redirectUri}?code=abc&state=${request.state}`;
    expect(request.readCallback(answer)).toBe(answer);
    expect(() => request.readCallback(`${request.redirectUri}?code=abc&state=forged`)).toThrow();

    for (const refused of [
      { redirectUri: "http://0.0.0.0:23456/callback" },
      { redirectUri: "http://127.0.0.1:23456/other" },
      { endpoint: "http://home.t3.example.test/oauth/authorize" },
    ]) {
      expect(() => connectDesktopSignInRequest(authorizationUrl(refused))).toThrow();
    }
  });
});
