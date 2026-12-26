import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type ConnectServer,
  connectServerHost,
  connectServerProviderHost,
  parseConnectServerAddress,
} from "@t3tools/client-runtime/relay";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { canReceiveSealedAlerts } from "../agent-awareness/sealedAlerts";
import {
  connectServerSession,
  findConnectServer,
  leaveConnectServer,
  signInToConnectServer,
} from "./connectServerSession";
import { buildHasConnectServer } from "./publicConfig";

/** Sign-in to a T3 Connect server the user names: its address, then its own page in the browser. */
export function ConnectServerSignIn(props: {
  readonly onClose: () => void;
  /** Back to the server the build came with, when the user had not left it yet. */
  readonly onLeave: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const [server, setServer] = useState<ConnectServer | null>(connectServerSession?.server ?? null);
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  const run = async <A, E>(command: () => Promise<AtomCommandResult<A, E>>) => {
    setBusy(true);
    setProblem(undefined);
    const result = await command();
    setBusy(false);
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      setProblem(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
      );
    }
    return null;
  };

  const find = async () => {
    const url = parseConnectServerAddress(address);
    if (url === null) {
      setProblem(gt`Enter only the server's address, such as ${{ example: "t3.example.com" }}.`);
      return;
    }
    setServer(await run(() => settleAsyncResult(() => findConnectServer(url))));
  };

  const providerHost = server === null ? null : connectServerProviderHost(server);

  const leave = () => {
    if (connectServerSession === null) props.onLeave();
    else void leaveConnectServer();
  };

  return (
    <View collapsable={false} className="flex-1">
      <SheetHeader
        presentation={Platform.OS === "ios" ? "inline" : "native"}
        title={gt`Your own ${{ product: "T3 Connect" }} server`}
        onClose={props.onClose}
      />
      <ScreenScrollView
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerStyle={{
          gap: 20,
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        {server === null ? (
          <>
            <ListSection
              problem={problem}
              footer={gt`For a server that you or your organization runs. Its machines are reached through it and never through ${{ company: "T3" }}.`}
            >
              <ListInputRow
                label={gt`Address`}
                keyboard="url"
                placeholder="t3.example.com"
                autoFocus
                returnKeyType="done"
                value={address}
                disabled={busy}
                onChangeText={(next) => {
                  setAddress(next);
                  setProblem(undefined);
                }}
                onSubmit={() => void find()}
              />
            </ListSection>
            <Button
              fullWidth
              tone="primary"
              label={gt`Continue`}
              disabled={address.trim().length === 0}
              loading={busy}
              onPress={() => void find()}
            />
          </>
        ) : (
          <>
            <ListSection
              problem={problem}
              footer={
                providerHost === null
                  ? gt`You sign in on this server's own page in your browser. This app never sees your password.`
                  : gt`This server leaves sign-in to ${{ provider: providerHost }}. You sign in on its page in your browser, and it tells ${{ host: connectServerHost(server) }} who you are. This app never sees your password.`
              }
            >
              <ListRowLayout
                icon="server.rack"
                label={connectServerHost(server)}
                description={
                  providerHost === null
                    ? server.name
                    : gt`Sign-in page: ${{ provider: providerHost }}`
                }
              />
            </ListSection>
            {server.pushNotifications || canReceiveSealedAlerts(server.sealedPushGateway) ? null : (
              <Text textRole="footnote" className="px-4 text-foreground-muted">
                {gt`This server does not send notifications, so this device only shows what agents are doing while the app is open.`}
              </Text>
            )}
            <Button
              fullWidth
              tone="primary"
              label={gt`Sign in`}
              loading={busy}
              onPress={() => void run(() => settleAsyncResult(() => signInToConnectServer(server)))}
            />
            <Button
              fullWidth
              tone="text"
              label={gt`Use another address`}
              disabled={busy}
              onPress={() => setServer(null)}
            />
          </>
        )}
        {buildHasConnectServer() ? (
          <Button
            fullWidth
            tone="text"
            label={
              connectServerSession === null
                ? gt`Use ${{ product: "T3 Connect" }} by ${{ company: "T3" }} instead`
                : gt`Stop using your own server`
            }
            disabled={busy}
            onPress={leave}
          />
        ) : null}
      </ScreenScrollView>
    </View>
  );
}
