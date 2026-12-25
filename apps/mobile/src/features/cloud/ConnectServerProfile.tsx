import { connectServerHost, type ConnectServerSession } from "@t3tools/client-runtime/relay";
import { reportAtomCommandResult, settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react-native";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useCloudAccountEmail } from "./cloudAccount";
import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

/** The account on the user's own server, in place of Clerk's profile. */
export function ConnectServerProfile(props: {
  readonly session: ConnectServerSession;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const email = useCloudAccountEmail();
  const host = connectServerHost(props.session.server);

  const signOut = () =>
    Dialog.confirm({
      title: gt`Sign out of ${{ host }}?`,
      message: gt`Computers you reach through this server are removed from this device. They stay on your account.`,
      confirmText: gt`Sign out`,
      destructive: true,
      onConfirm: () =>
        void settlePromise(props.session.signOut).then((result) =>
          reportAtomCommandResult(result, { label: "connect server sign-out" }),
        ),
    });

  return (
    <View collapsable={false} className="flex-1">
      <SheetHeader
        presentation={Platform.OS === "ios" ? "inline" : "native"}
        title={host}
        subtitle={email}
        onClose={props.onClose}
      />
      <T3ConnectProfilePage />
      <View
        className="flex-row justify-center border-t border-border-subtle bg-clerk-page pt-2"
        style={{ paddingBottom: Math.max(insets.bottom, 8) }}
      >
        <Button tone="text" size="compact" label={gt`Sign out`} onPress={signOut} />
      </View>
    </View>
  );
}
