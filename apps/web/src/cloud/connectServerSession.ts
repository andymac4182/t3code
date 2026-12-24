import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";
import {
  completeConnectServerSignIn,
  type ConnectServer,
  type ConnectServerAccount,
  ConnectServerSignInRequest,
  createConnectServerSession,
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
  launchConnectServerRecord,
  readConnectServerRecord,
  saveConnectServerRecord,
} from "./connectServerRecord";

const PENDING_SIGN_IN_STORAGE_KEY = "t3code:connect-server-sign-in:v1";
const PendingSignIn = Schema.fromJsonString(
  Schema.Struct({ request: ConnectServerSignInRequest, returnTo: Schema.String }),
);
const encodePendingSignIn = Schema.encodeSync(PendingSignIn);
const decodePendingSignIn = Schema.decodeEffect(PendingSignIn);

const signInClientId =
  typeof window !== "undefined" && window.desktopBridge
    ? CONNECT_DESKTOP_SIGN_IN_CLIENT_ID
    : RelayWebClientId;

const layerCrypto = Layer.merge(SecureRandom.layerWebCrypto, Digest.layerWebCrypto);

/** The user's own server and its account, or null while the app uses the server it was built with. */
export const connectServerSession =
  launchConnectServerRecord === null
    ? null
    : createConnectServerSession({
        record: launchConnectServerRecord,
        clientId: signInClientId,
        save: saveConnectServerRecord,
        // Web Locks need a secure context, which signing in needs too.
        exclusively: (refresh) =>
          navigator.locks.request("t3code:connect-server", () =>
            refresh(readConnectServerRecord()?.account ?? null),
          ),
        runPromise: runtime.runPromise,
      });

connectServerChanges?.addEventListener("message", () => {
  const record = readConnectServerRecord();
  if (record?.server.url !== launchConnectServerRecord?.server.url) {
    window.location.reload();
  } else {
    connectServerSession?.adopt(record?.account ?? null);
  }
});

/** An older desktop app cannot receive the browser's answer. */
export const supportsConnectServers =
  typeof window !== "undefined" &&
  (window.desktopBridge === undefined ||
    window.desktopBridge.receiveConnectServerCallback !== undefined);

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
  const current = connectServerSession?.server.url === server.url ? connectServerSession : null;
  yield* Effect.tryPromise({
    try: () =>
      current
        ? current.signIn(account)
        : saveConnectServerRecord({ server, account, replacedServer: true }),
    catch: (cause) => new ConnectServerSaveError({ cause }),
  });
  return current !== null;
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
  if (!(yield* finishSignIn(server, account))) window.location.reload();
});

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
  window.sessionStorage.setItem(
    PENDING_SIGN_IN_STORAGE_KEY,
    encodePendingSignIn({ request, returnTo }),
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

const takePendingSignIn = Effect.fn("web.connectServer.takePendingSignIn")(function* () {
  const encoded = window.sessionStorage.getItem(PENDING_SIGN_IN_STORAGE_KEY);
  window.sessionStorage.removeItem(PENDING_SIGN_IN_STORAGE_KEY);
  return yield* decodePendingSignIn(encoded ?? "").pipe(
    Effect.mapError((cause) => new ConnectServerBrowserError({ cause })),
  );
});

let callback: Promise<Awaited<ReturnType<typeof runCallback>>> | null = null;

const runCallback = () => {
  const answer = window.location.href;
  // The code works once and must not stay in the history.
  window.history.replaceState(window.history.state, "", CONNECT_WEB_SIGN_IN_CALLBACK_PATH);
  return runtime.runPromiseExit(
    Effect.gen(function* () {
      const { request, returnTo } = yield* takePendingSignIn();
      const account = yield* completeConnectServerSignIn(request, answer);
      yield* finishSignIn(request.server, account);
      window.location.replace(window.location.origin + returnTo);
    }),
  );
};

/** Takes the server's answer from the address and goes back to where the sign-in began. */
export const finishConnectServerCallback = () => (callback ??= runCallback());

/** Back to the server the app was built with. Only offered signed out, when nothing is left here. */
export async function leaveConnectServer(): Promise<void> {
  await saveConnectServerRecord(null);
  window.location.reload();
}
