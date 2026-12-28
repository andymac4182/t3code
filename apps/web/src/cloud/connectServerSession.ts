import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";
import {
  completeConnectServerSignIn,
  type ConnectServer,
  type ConnectServerAccount,
  ConnectServerSignInRequest,
  createConnectServerRegistry,
  discoverConnectServer,
  makeConnectServerSignInRequest,
} from "@t3tools/client-runtime/relay";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import {
  CONNECT_DESKTOP_SIGN_IN_CLIENT_ID,
  CONNECT_WEB_SIGN_IN_CALLBACK_PATH,
  connectLoopbackRedirectUri,
} from "@t3tools/shared/connectAuth";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { runtime } from "../lib/runtime";
import {
  connectServerChanges,
  launchConnectServerRecords,
  readConnectServerRecords,
  saveConnectServerRecords,
} from "./connectServerRecord";

const PENDING_SIGN_IN_STORAGE_KEY = "t3code:connect-server-sign-in:v1";
const PendingSignInEntry = Schema.Struct({
  request: ConnectServerSignInRequest,
  returnTo: Schema.String,
});
const PendingSignInList = Schema.fromJsonString(Schema.Array(PendingSignInEntry));
const PendingSignInSingle = Schema.fromJsonString(PendingSignInEntry);
const encodePendingSignIns = Schema.encodeSync(PendingSignInList);
const decodePendingSignIns = Schema.decodeOption(PendingSignInList);
const decodePendingSignInSingle = Schema.decodeOption(PendingSignInSingle);

const signInClientId =
  typeof window !== "undefined" && window.desktopBridge
    ? CONNECT_DESKTOP_SIGN_IN_CLIENT_ID
    : RelayWebClientId;

const layerCrypto = Layer.merge(SecureRandom.layerWebCrypto, Digest.layerWebCrypto);

/** All custom T3 Connect servers the user has added, managed live alongside hosted T3 Connect. */
export const connectServerRegistry = createConnectServerRegistry({
  initialRecords: launchConnectServerRecords,
  clientId: signInClientId,
  save: saveConnectServerRecords,
  // Web Locks need a secure context, which signing in needs too.
  exclusively: (refresh) =>
    navigator.locks.request("t3code:connect-server", () => refresh(readConnectServerRecords())),
  runPromise: runtime.runPromise,
});

connectServerChanges?.addEventListener("message", () => {
  connectServerRegistry.adopt(readConnectServerRecords());
});

class ConnectServerBrowserError extends Schema.TaggedError<ConnectServerBrowserError>()(
  "ConnectServerBrowserError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("The sign-in did not come back from your browser. Try again.")];
  }
}

class ConnectServerSaveError extends Schema.TaggedError<ConnectServerSaveError>()(
  "ConnectServerSaveError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Could not save the sign-in on this computer.")];
  }
}

export const findConnectServer = (url: string) =>
  runtime.runPromiseExit(discoverConnectServer(url));

const finishSignIn = Effect.fn("web.connectServer.finishSignIn")(function* (
  server: ConnectServer,
  account: ConnectServerAccount,
) {
  yield* Effect.tryPromise({
    try: () => connectServerRegistry.signIn(server, account),
    catch: (cause) => new ConnectServerSaveError({ cause }),
  });
});

const signInOnDesktop = Effect.fn("web.connectServer.signInOnDesktop")(function* (
  server: ConnectServer,
  receiveCallback: (authorizationUrl: string) => Promise<string>,
) {
  // The operating system hands out the ports above these itself.
  const port = yield* Random.nextIntBetween(20_000, 32_000);
  const { request, authorizationUrl } = yield* makeConnectServerSignInRequest({
    server,
    clientId: signInClientId,
    redirectUri: connectLoopbackRedirectUri(port),
  });
  const callbackUrl = yield* Effect.tryPromise({
    try: () => receiveCallback(authorizationUrl),
    catch: (cause) => new ConnectServerBrowserError({ cause }),
  });
  const account = yield* completeConnectServerSignIn(request, callbackUrl);
  yield* finishSignIn(server, account);
});

function readPendingSignIns(): ReadonlyArray<typeof PendingSignInEntry.Type> {
  const encoded = window.sessionStorage.getItem(PENDING_SIGN_IN_STORAGE_KEY);
  if (encoded === null) return [];
  const list = decodePendingSignIns(encoded);
  if (list._tag === "Some") return list.value;
  const single = decodePendingSignInSingle(encoded);
  return single._tag === "Some" ? [single.value] : [];
}

const leaveForSignIn = Effect.fn("web.connectServer.leaveForSignIn")(function* (
  server: ConnectServer,
) {
  const { request, authorizationUrl } = yield* makeConnectServerSignInRequest({
    server,
    clientId: signInClientId,
    redirectUri: `${window.location.origin}${CONNECT_WEB_SIGN_IN_CALLBACK_PATH}`,
  });
  const returnTo = window.location.pathname + window.location.search + window.location.hash;
  // This tab's own storage: only the tab that asked can take the answer.
  const existing = readPendingSignIns().filter((entry) => entry.request.server.url !== server.url);
  window.sessionStorage.setItem(
    PENDING_SIGN_IN_STORAGE_KEY,
    encodePendingSignIns([...existing, { request, returnTo }]),
  );
  window.location.assign(authorizationUrl);
  return yield* Effect.never;
});

/** Settles once signed in. In a browser tab it never does, because the tab goes to the server. */
export function signInToConnectServer(server: ConnectServer) {
  const receiveCallback = window.desktopBridge?.receiveConnectServerCallback;
  return runtime.runPromiseExit(
    (receiveCallback ? signInOnDesktop(server, receiveCallback) : leaveForSignIn(server)).pipe(
      Effect.provide(layerCrypto),
    ),
  );
}

const takePendingSignIn = Effect.fn("web.connectServer.takePendingSignIn")(function* (
  answerUrl: string,
) {
  const pending = readPendingSignIns();
  const state = (() => {
    try {
      return new URL(answerUrl).searchParams.get("state");
    } catch {
      return null;
    }
  })();
  const matched =
    (state !== null ? pending.find((entry) => entry.request.state === state) : undefined) ??
    (pending.length === 1 ? pending[0] : undefined);
  if (matched === undefined) {
    window.sessionStorage.removeItem(PENDING_SIGN_IN_STORAGE_KEY);
    return yield* new ConnectServerBrowserError({ cause: "No matching pending sign-in request." });
  }
  const remaining = pending.filter((entry) => entry !== matched);
  if (remaining.length === 0) {
    window.sessionStorage.removeItem(PENDING_SIGN_IN_STORAGE_KEY);
  } else {
    window.sessionStorage.setItem(PENDING_SIGN_IN_STORAGE_KEY, encodePendingSignIns(remaining));
  }
  return matched;
});

let callback: Promise<Awaited<ReturnType<typeof runCallback>>> | null = null;

const runCallback = () => {
  const answer = window.location.href;
  // The code works once and must not stay in the history.
  window.history.replaceState(window.history.state, "", CONNECT_WEB_SIGN_IN_CALLBACK_PATH);
  return runtime.runPromiseExit(
    Effect.gen(function* () {
      const { request, returnTo } = yield* takePendingSignIn(answer);
      const account = yield* completeConnectServerSignIn(request, answer);
      yield* finishSignIn(request.server, account);
      window.location.replace(window.location.origin + returnTo);
    }),
  );
};

/** Takes the server's answer from the address and goes back to where the sign-in began. */
export const finishConnectServerCallback = () => (callback ??= runCallback());

/** Removes a custom server (signing out first if needed) without reloading the page. */
export async function removeConnectServer(serverUrl: string): Promise<void> {
  await connectServerRegistry.remove(serverUrl);
}
