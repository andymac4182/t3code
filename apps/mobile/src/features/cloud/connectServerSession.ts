import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";
import {
  completeConnectServerSignIn,
  type ConnectServer,
  type ConnectServerSession,
  createConnectServerRegistry,
  discoverConnectServer,
  makeConnectServerSignInRequest,
} from "@t3tools/client-runtime/relay";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import { CONNECT_MOBILE_SIGN_IN_REDIRECT_URI } from "@t3tools/shared/connectAuth";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as WebBrowser from "expo-web-browser";
import { msg } from "gt-react-native";

import { runtime } from "../../lib/runtime";
import { launchConnectServerRecords, saveConnectServerRecords } from "./connectServerRecord";

/** All custom T3 Connect servers saved on this device, managed live alongside hosted T3 Connect. */
export const connectServerRegistry = createConnectServerRegistry({
  initialRecords: launchConnectServerRecords === "unreadable" ? [] : launchConnectServerRecords,
  clientId: RelayMobileClientId,
  save: saveConnectServerRecords,
  runPromise: runtime.runPromise,
});

/** First saved custom server session, kept for compatibility with single-server helpers. */
export const connectServerSession: ConnectServerSession | null =
  connectServerRegistry.getSessions()[0] ?? null;

class SignInBrowserError extends Schema.TaggedError<SignInBrowserError>()("SignInBrowserError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Could not open the sign-in page.")];
  }
}

export const findConnectServer = (url: string) =>
  runtime.runPromiseExit(discoverConnectServer(url));

const signIn = Effect.fn("mobile.connectServer.signIn")(function* (server: ConnectServer) {
  const { request, authorizationUrl } = yield* makeConnectServerSignInRequest({
    server,
    clientId: RelayMobileClientId,
    redirectUri: CONNECT_MOBILE_SIGN_IN_REDIRECT_URI,
  });
  // The system's sign-in browser: the app cannot see what is typed there. Without shared cookies,
  // signing in again offers a choice of account.
  const answer = yield* Effect.tryPromise({
    try: () =>
      WebBrowser.openAuthSessionAsync(authorizationUrl, request.redirectUri, {
        preferEphemeralSession: true,
      }),
    catch: (cause) => new SignInBrowserError({ cause }),
  });
  if (answer.type !== "success") return false;
  const account = yield* completeConnectServerSignIn(request, answer.url);
  yield* Effect.promise(() => connectServerRegistry.signIn(server, account));
  return true;
});

/** Succeeds with false when the user closes the browser. */
export const signInToConnectServer = (server: ConnectServer) =>
  runtime.runPromiseExit(signIn(server));

/** Removes one custom server (signing out first if needed) without reloading the app. */
export async function removeConnectServer(serverUrl: string): Promise<void> {
  await connectServerRegistry.remove(serverUrl);
}

/** Legacy helper: removes all saved custom servers. */
export async function leaveConnectServer(): Promise<void> {
  for (const session of connectServerRegistry.getSessions()) {
    await connectServerRegistry.remove(session.server.url);
  }
}
