# Trying the phone app in the iOS simulator

Runs the changed app against a small test T3 Connect server on the same Mac. Nothing here touches
T3's servers, a real account, Apple signing or a real phone. The test certificate goes into the
simulator only, never into the Mac's keychain.

## Needs

An Apple silicon Mac with Xcode and one iOS simulator, CocoaPods (`pod --version`), Node 26.15.1 and
pnpm 12.26.0. Free about 25 GB. Do not install any of these without asking whose Mac it is.

## 1. Get the code

```bash
git clone --branch mobile-custom-server https://github.com/andymac4182/t3code t3code-custom-server
cd t3code-custom-server
git fetch origin mobile-custom-server-simulator
git worktree add ../t3code-simulator-check origin/mobile-custom-server-simulator
pnpm install --frozen-lockfile
export PATH="$PWD/node_modules/.bin:$PATH"
export CHECK="$PWD/../t3code-simulator-check/simulator-check"
```

Leave out `.env` for the first run: the build then has no Clerk and offers only your own server.

## 2. Start the test server

```bash
"$CHECK/make-cert.sh" localhost /tmp/t3-connect-certs
node "$CHECK/connect-server.mjs" https://localhost:8443 \
  /tmp/t3-connect-certs/server.pem /tmp/t3-connect-certs/server.key /tmp/t3-connect-server.log
```

Keep it running in its own terminal. It prints each request's path, never a token.

## 3. Boot a simulator and trust the test certificate there

```bash
xcrun simctl list devices available | grep iPhone
xcrun simctl boot <udid> && open -a Simulator
xcrun simctl keychain <udid> add-root-cert /tmp/t3-connect-certs/ca.pem
```

## 4. Build, install and start the app

```bash
cd apps/mobile
T3_NATIVE_CLIENT_BUILD=local T3_NATIVE_CLIENT_CACHE=off T3_NATIVE_CLIENT_VERBOSE=1 \
  vp run mobile:install ios <udid>
vp run dev:client          # keep running, then press i
```

The first build compiles all native code and takes a while. The app is called **T3 Code Dev**.

## 5. What to tap, and what should happen

Take a screenshot at each step: `xcrun simctl io <udid> screenshot 1.png`.

| # | Do | Expect |
| --- | --- | --- |
| 1 | Open the app, then sign in from the welcome page | A sheet titled "Your own T3 Connect server" with an Address field. No Clerk screen |
| 2 | Type `http://localhost:8443`, Continue | "Enter only the server's address, such as t3.example.com." Nothing in the server log |
| 3 | Type `localhost:9999`, Continue | "Could not reach localhost:9999. Check the address and your network." |
| 4 | Type `localhost:8443`, Continue | The host `localhost:8443` with "Simulator test server" under it, and a line that this server sends no notifications |
| 5 | Sign in, then **Do not allow** on the page | The system's sign-in browser opens, not a page inside the app. It closes and the app says localhost:8443 did not allow this sign-in |
| 6 | Sign in, then close the browser with its X | Back on the same screen, no error |
| 7 | Sign in, then **Allow and continue** | The app reloads once and comes back signed in. Log: `POST /oauth/token`, then `GET /v1/environments` |
| 8 | Settings, account row | The row is named `localhost:8443` and shows tester@example.test. The page lists "Test machine", offline |
| 9 | Settings, Notifications | A notice that localhost:8443 does not send notifications |
| 10 | Quit the app, open it again | Still signed in, no browser |
| 11 | `xcrun simctl openurl <udid> "dev.agentuplink.t3code:/oauth/callback?code=x"` | iOS finds no app for it, and the app's server and account are unchanged |
| 12 | Account page, Sign out, confirm | Test machine is gone. Log: `POST /oauth/revoke` with "revoked a known sign-in; 0 left" |

## 6. T3's own sign-in still works

`cp .env.example .env` in the repository root, restart Metro with `vp run dev:client:reset`, and
open the app again. It still has your test server, because iOS keeps saved sign-ins even when an app
is deleted.

| # | Do | Expect |
| --- | --- | --- |
| 13 | Open sign-in | The screen for `localhost:8443`, now with "Use T3 Connect by T3 instead" at the bottom |
| 14 | Tap "Use T3 Connect by T3 instead", then open sign-in | The app reloads. T3's usual Clerk screen, with "Use another T3 Connect server" under it. Do not sign in there |
| 15 | Tap "Use another T3 Connect server", then "Use T3 Connect by T3 instead" | The address screen, then Clerk's screen again without a reload |
| 16 | Sign in to `localhost:8443` as in 4 to 7 | The app reloads and is signed in to `localhost:8443`, no Clerk |

## Report

The screenshots, the server log, and for each step what happened. If the build fails, the last 60
lines of its log. Do not change code to get past a failure.

## Clean up

Stop Metro and the test server, then `xcrun simctl delete <udid>` if you made one for this, and
delete the two folders and `/tmp/t3-connect-*`.
