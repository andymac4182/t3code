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
import { useCloudAccount } from "./cloudAccount";
import { ConnectServerProfile } from "./ConnectServerProfile";
import { ConnectServerSignIn } from "./ConnectServerSignIn";
import { connectServerSession } from "./connectServerSession";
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
  readonly onClose: () => void;
}) {
  const { isLoaded, isSignedIn } = useCloudAccount();
  // Fixed once the account loads, so signing out closes the profile instead of flashing the
  // sign-in form, and signing in closes before onboarding presents its own sheet.
  const [shownSignedIn, setShownSignedIn] = useState<boolean | null>(null);
  if (isLoaded && shownSignedIn === null) setShownSignedIn(isSignedIn === true);
  const { onClose } = props;

  // Sign-in and sign-out are reported only through the account's own store (the native views and
  // the T3 Connect page can each change it), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the sheet when the account's store reports a sign-in or sign-out
  useEffect(() => {
    if (shownSignedIn !== null && isLoaded && (isSignedIn === true) !== shownSignedIn) onClose();
  }, [isLoaded, isSignedIn, onClose, shownSignedIn]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {shownSignedIn === null ? null : !shownSignedIn ? (
        <SignInView ownServerFirst={props.ownServerFirst} onClose={onClose} />
      ) : connectServerSession ? (
        <ConnectServerProfile session={connectServerSession} onClose={onClose} />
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

function SignInView({
  ownServerFirst,
  onClose,
}: {
  readonly ownServerFirst: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [usesOtherServer, setUsesOtherServer] = useState(
    ownServerFirst || connectServerSession !== null || !buildHasConnectServer(),
  );
  if (usesOtherServer) {
    return <ConnectServerSignIn onClose={onClose} onLeave={() => setUsesOtherServer(false)} />;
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
          label={gt`Use another ${{ product: "T3 Connect" }} server`}
          onPress={() => setUsesOtherServer(true)}
        />
      </View>
    </>
  );
}
