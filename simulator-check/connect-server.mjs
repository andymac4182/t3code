// A small T3 Connect server for trying the app's sign-in: it follows the sign-in contract, signs
// everyone in as one made-up person and knows one made-up machine that is always offline.
// Usage: node connect-server.mjs <origin> <cert.pem> <key.pem> [log-file]
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:https";

const [origin, certFile, keyFile, logFile] = process.argv.slice(2);
const NAME = "Simulator test server";
const CLIENTS = {
  "t3-mobile": (uri) => uri === "dev.agentuplink.t3code:/oauth/callback",
  "t3-desktop": (uri) => /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(uri),
  "t3-web": (uri) => /^http:\/\/(127\.0\.0\.1|localhost):\d+\/connect\/callback$/.test(uri),
};
const EMAIL = "tester@example.test";
const codes = new Map();
const accessTokens = new Set();
const refreshTokens = new Map();
let machines = [
  {
    environmentId: "env-simulator-test",
    label: "Test machine",
    linkedAt: "2026-12-24T12:00:00.000Z",
    endpoint: {
      httpBaseUrl: "https://machine.example.test",
      wsBaseUrl: "wss://machine.example.test",
      providerKind: "cloudflare_tunnel",
    },
  },
];

const log = (line) => {
  console.log(line);
  if (logFile) appendFileSync(logFile, `${line}\n`);
};
const token = () => randomBytes(24).toString("base64url");
const sha256 = (value) => createHash("sha256").update(value).digest("base64url");
const jwt = (claims) =>
  [{ alg: "EdDSA" }, claims].map((v) => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".") +
  ".dGVzdA";
const escape = (value) => value.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (action) => `<!doctype html><meta name=viewport content="width=device-width">
<title>${NAME}</title>
<body style="font:17px system-ui;margin:3rem 1.5rem;text-align:center">
<h1 style="font-size:1.4rem">${NAME}</h1>
<p>T3 Code wants to see your machines.<br>Signing in as ${EMAIL}</p>
<p><a id=allow style="display:block;padding:1rem;border-radius:12px;background:#111;color:#fff;text-decoration:none" href="${escape(action)}">Allow and continue</a>
<p><a id=deny href="${escape(action.replace(/code=[^&]*/, "error=access_denied"))}">Do not allow</a>`;

const grant = (client) => {
  const access = token();
  const refresh = token();
  accessTokens.add(access);
  refreshTokens.set(refresh, { client, access });
  return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 };
};
const unauthorized = {
  _tag: "RelayAuthInvalidError",
  code: "auth_invalid",
  reason: "invalid_bearer",
  traceId: "stand-in",
};

function answer(request, url, form) {
  const route = `${request.method} ${url.pathname}`;
  const bearer = (request.headers.authorization ?? "").replace(/^(Bearer|DPoP) /, "");
  if (route === "GET /.well-known/openid-configuration") {
    return [200, {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      code_challenge_methods_supported: ["S256"],
      t3_connect: { version: 1, name: NAME },
    }];
  }
  if (route === "GET /oauth/authorize") {
    const q = url.searchParams;
    const client = q.get("client_id");
    const redirectUri = q.get("redirect_uri") ?? "";
    if (!CLIENTS[client]?.(redirectUri)) return [400, "<h1>Unknown app or return address</h1>"];
    if (!q.get("state") || !q.get("code_challenge") || q.get("code_challenge_method") !== "S256") {
      return [400, "<h1>state and PKCE are required</h1>"];
    }
    const code = token();
    codes.set(code, {
      client,
      redirectUri,
      challenge: q.get("code_challenge"),
      nonce: q.get("nonce"),
    });
    return [200, page(`${redirectUri}?${new URLSearchParams({ code, state: q.get("state"), iss: origin })}`)];
  }
  if (route === "POST /oauth/token") {
    const client = form.get("client_id");
    if (form.get("grant_type") === "refresh_token") {
      const old = refreshTokens.get(form.get("refresh_token"));
      if (!old || old.client !== client) return [400, { error: "invalid_grant" }];
      refreshTokens.delete(form.get("refresh_token"));
      return [200, grant(client)];
    }
    const asked = codes.get(form.get("code"));
    codes.delete(form.get("code"));
    if (
      !asked ||
      asked.client !== client ||
      asked.redirectUri !== form.get("redirect_uri") ||
      asked.challenge !== sha256(form.get("code_verifier") ?? "")
    ) {
      return [400, { error: "invalid_grant" }];
    }
    const now = Math.floor(Date.now() / 1000);
    return [200, {
      ...grant(client),
      id_token: jwt({ iss: origin, aud: client, sub: "tester", nonce: asked.nonce, email: EMAIL, iat: now, exp: now + 3600 }),
    }];
  }
  if (route === "POST /oauth/revoke") {
    const revoked = refreshTokens.get(form.get("token"));
    if (revoked) {
      accessTokens.delete(revoked.access);
      refreshTokens.delete(form.get("token"));
    }
    log(`   revoked a ${revoked ? "known" : "unknown"} sign-in; ${refreshTokens.size} left`);
    return [200, ""];
  }
  if (route === "POST /v1/client/dpop-token") {
    if (!accessTokens.has(form.get("subject_token")) || form.get("resource") !== origin) return [401, unauthorized];
    const access = token();
    accessTokens.add(access);
    return [200, {
      access_token: access,
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
      token_type: "DPoP",
      expires_in: 300,
      scope: form.get("scope"),
    }];
  }
  if (!url.pathname.startsWith("/v1/") && !url.pathname.startsWith("/v2/")) return [404, { error: "not_found" }];
  if (!accessTokens.has(bearer)) return [401, unauthorized];
  if (route === "GET /v1/environments") return [200, { environments: machines }];
  if (route === "GET /v1/client/host-requests") return [200, { requests: [] }];
  if (route === "GET /v1/client/devices" || route === "GET /v2/client/devices") return [200, { devices: [] }];
  if (route === "GET /v1/client/t3chat-link") return [200, { available: false, link: null }];
  if (route === "GET /v1/mobile/agent-activity") return [200, { aggregate: null }];
  if (url.pathname.startsWith("/v1/mobile/")) return [200, { ok: true }];
  const status = url.pathname.match(/^\/v1\/environments\/([^/]+)\/status$/);
  if (status) {
    return [200, {
      environmentId: status[1],
      endpoint: machines[0].endpoint,
      status: "offline",
      checkedAt: new Date().toISOString(),
    }];
  }
  const unlink = url.pathname.match(/^\/v1\/client\/environment-links\/([^/]+)$/);
  if (unlink && request.method === "DELETE") {
    machines = machines.filter((machine) => machine.environmentId !== unlink[1]);
    return [200, { ok: true }];
  }
  return [404, { error: "not_found" }];
}

createServer({ cert: readFileSync(certFile), key: readFileSync(keyFile) }, async (request, response) => {
  const url = new URL(request.url, origin);
  let body = "";
  for await (const chunk of request) body += chunk;
  const [status, payload] =
    request.method === "OPTIONS" ? [204, ""] : answer(request, url, new URLSearchParams(body));
  // The path only: a query or body can hold a code or a token.
  log(`${status} ${request.method} ${url.pathname} host=${request.headers.host}`);
  const isPage = typeof payload === "string";
  response.writeHead(status, {
    "content-type": isPage ? "text/html; charset=utf-8" : "application/json",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type, dpop, traceparent, b3, tracestate",
    "access-control-allow-methods": "GET, POST, DELETE",
  });
  response.end(isPage ? payload : JSON.stringify(payload));
}).listen(new URL(origin).port || 443, () => log(`listening on ${origin}`));
