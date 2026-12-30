import {
  AuthView,
  type UserProfileCustomPage,
  UserProfileView,
} from "@clerk/expo/native-components";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { useCloudAccount, useConnectServerSessions } from "./cloudAccount";
import { ConnectServerProfile } from "./ConnectServerProfile";
import { ConnectServerSignIn } from "./ConnectServerSignIn";
import { buildHasConnectServer } from "./publicConfig";
import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

const USER_PROFILE_CUSTOM_PAGES = [
  {
    path: "t3-connect",
    label: "T3 Connect",
    icon: "globe",
    content: <T3ConnectProfilePage />,
  },
] satisfies UserProfileCustomPage[];

/** Sign-in or the profile. Signing in or out finishes its job, so it closes. */
export function AccountView(props: {
  /** Sign-in starts at the user's own server instead of the one the build came with. */
  readonly ownServerFirst: boolean;
  /** Specific saved custom server to view or sign into, when chosen from Settings. */
  readonly serverUrl?: string | null;
  readonly onClose: () => void;
}) {
  const { isLoaded, isSignedIn } = useCloudAccount();
  const customSessions = useConnectServerSessions();
  const selectedCustom =
    props.serverUrl != null
      ? (customSessions.find((session) => session.server.url === props.serverUrl) ?? null)
      : null;

  // Opening a specific signed-in custom server or adding a new custom server never depends on Clerk.
  if (props.ownServerFirst) {
    if (selectedCustom && selectedCustom.getAccount() !== null) {
      return (
        <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
          <ConnectServerProfile session={selectedCustom} onClose={props.onClose} />
        </View>
      );
    }
    return (
      <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
        <ConnectServerSignIn
          initialServerUrl={props.serverUrl ?? null}
          onClose={props.onClose}
          onLeave={props.onClose}
        />
      </View>
    );
  }

  return <HostedAccountView isLoaded={isLoaded} isSignedIn={isSignedIn} onClose={props.onClose} />;
}

function HostedAccountView(props: {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly onClose: () => void;
}) {
  const { isLoaded, isSignedIn, onClose } = props;
  // Fixed once the account loads, so signing out closes the profile instead of flashing the
  // sign-in form, and signing in closes before onboarding presents its own sheet.
  const [shownSignedIn, setShownSignedIn] = useState<boolean | null>(null);
  if (isLoaded && shownSignedIn === null) setShownSignedIn(isSignedIn === true);

  // Sign-in and sign-out are reported only through the account's own store (the native views and
  // the T3 Connect page can each change it), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the sheet when the account's store reports a sign-in or sign-out
  useEffect(() => {
    if (shownSignedIn !== null && isLoaded && (isSignedIn === true) !== shownSignedIn) onClose();
  }, [isLoaded, isSignedIn, onClose, shownSignedIn]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {shownSignedIn === null ? null : !shownSignedIn ? (
        <SignInView onClose={onClose} />
      ) : (
        <UserProfileView
          customPages={USER_PROFILE_CUSTOM_PAGES}
          isDismissible={false}
          onHostBack={onClose}
        />
      )}
    </View>
  );
}

function SignInView({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [usesOtherServer, setUsesOtherServer] = useState(!buildHasConnectServer());
  if (usesOtherServer) {
    return (
      <ConnectServerSignIn
        initialServerUrl={null}
        onClose={onClose}
        onLeave={() => setUsesOtherServer(false)}
      />
    );
  }
  return (
    <>
      <AuthView isDismissible={false} onHostBack={onClose} />
      <View
        className="flex-row justify-center border-t border-border-subtle pt-2"
        style={{ paddingBottom: Math.max(insets.bottom, 8) }}
      >
        <Button
          tone="text"
          size="compact"
          label={gt`Use your own server`}
          onPress={() => setUsesOtherServer(true)}
        />
      </View>
    </>
  );
}
