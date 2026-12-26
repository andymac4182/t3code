import {
  completeConnectServerSignIn,
  type ConnectServer,
  createConnectServerSession,
  discoverConnectServer,
  makeConnectServerSignInRequest,
} from "@t3tools/client-runtime/relay";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import { CONNECT_MOBILE_SIGN_IN_REDIRECT_URI } from "@t3tools/shared/connectAuth";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { reloadAppAsync } from "expo";
import * as WebBrowser from "expo-web-browser";
import { msg } from "gt-react-native";
import { Platform } from "react-native";

import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";
import { runtime } from "../../lib/runtime";
import { launchConnectServerRecord, saveConnectServerRecord } from "./connectServerRecord";

// iOS answers while its sign-in browser is still sliding away, and says nothing when it is gone.
// A reload in that time cannot dismiss Welcome, which then stays frozen over the new app.
const BROWSER_DISMISSAL = "1 second";

/** The user's own server and its account, or null while the app uses the server it was built with. */
export const connectServerSession =
  launchConnectServerRecord === null || launchConnectServerRecord === "unreadable"
    ? null
    : createConnectServerSession({
        record: launchConnectServerRecord,
        clientId: RelayMobileClientId,
        save: saveConnectServerRecord,
        runPromise: runtime.runPromise,
      });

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
  if (connectServerSession?.server.url === server.url) {
    yield* Effect.promise(() => connectServerSession.signIn(server, account));
    return true;
  }
  yield* Effect.promise(() => saveConnectServerRecord({ server, account, replacedServer: true }));
  if (Platform.OS === "ios") yield* Effect.sleep(BROWSER_DISMISSAL);
  yield* Effect.promise(() => reloadAppAsync("T3 Connect server changed"));
  return true;
});

/** Succeeds with false when the user closes the browser. */
export const signInToConnectServer = (server: ConnectServer) =>
  runtime.runPromiseExit(signIn(server));

/** Back to the server the app was built with. Only offered signed out, when nothing is left here. */
export async function leaveConnectServer(): Promise<void> {
  await saveConnectServerRecord(null);
  await reloadAppAsync("T3 Connect server changed");
}
