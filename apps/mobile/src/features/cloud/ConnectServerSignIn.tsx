import { errorDisplayMessage, resolveMarkedText } from "@t3tools/client-runtime/errors";
import { managedConfigProblem } from "@t3tools/client-runtime/managed-app-config";
import {
  type ConnectServer,
  connectServerHost,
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
import { launchManagedAppConfig, managedConnectServerUrl } from "../../lib/managedAppConfig";
import { canReceiveSealedAlerts } from "../agent-awareness/sealedAlerts";
import {
  connectServerRegistry,
  findConnectServer,
  removeConnectServer,
  signInToConnectServer,
} from "./connectServerSession";
import { buildHasConnectServer } from "./publicConfig";

/** Sign-in to a T3 Connect server the user names: its address, then its own page in the browser. */
export function ConnectServerSignIn(props: {
  readonly initialServerUrl?: string | null;
  readonly onClose: () => void;
  /** Back to the server the build came with, when the user had not left it yet. */
  readonly onLeave: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const initialSession =
    props.initialServerUrl != null
      ? connectServerRegistry.getSession(props.initialServerUrl)
      : null;
  const [server, setServer] = useState<ConnectServer | null>(initialSession?.server ?? null);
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
    const url = managedConnectServerUrl ?? parseConnectServerAddress(address);
    if (url === null) {
      setProblem(gt`Enter only the server's address, such as ${{ example: "t3.example.com" }}.`);
      return;
    }
    const found = await run(() => settleAsyncResult(() => findConnectServer(url)));
    setServer(found);
    return found;
  };

  const signInToManaged = async () => {
    const found = await find();
    if (found) {
      const signedIn = await run(() => settleAsyncResult(() => signInToConnectServer(found)));
      if (signedIn) props.onClose();
    }
  };

  const leave = () => {
    if (initialSession !== null) {
      void removeConnectServer(initialSession.server.url).then(() => props.onClose());
    } else {
      props.onLeave();
    }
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
        {launchManagedAppConfig.status === "invalid" ? (
          <Text textRole="footnote" className="px-4 text-danger-foreground">
            {resolveMarkedText(managedConfigProblem(launchManagedAppConfig), m)}
          </Text>
        ) : server === null &&
          managedConnectServerUrl &&
          launchManagedAppConfig.status === "active" ? (
          <>
            <ListSection
              problem={problem}
              footer={gt`You sign in on this server's own page in your browser. This app never sees your password.`}
            >
              <ListRowLayout
                icon="server.rack"
                label={connectServerHost({ url: managedConnectServerUrl })}
                description={gt`Managed by ${{ organization: launchManagedAppConfig.config.organization }}.`}
              />
            </ListSection>
            <Button
              fullWidth
              tone="primary"
              label={gt`Sign in`}
              loading={busy}
              onPress={() => void signInToManaged()}
            />
          </>
        ) : server === null ? (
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
              footer={gt`You sign in on this server's own page in your browser. This app never sees your password.`}
            >
              <ListRowLayout
                icon="server.rack"
                label={connectServerHost(server)}
                description={server.name}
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
              onPress={() =>
                void run(() => settleAsyncResult(() => signInToConnectServer(server))).then(
                  (signedIn) => {
                    if (signedIn) props.onClose();
                  },
                )
              }
            />
            {managedConnectServerUrl === undefined ? (
              <Button
                fullWidth
                tone="text"
                label={gt`Use another address`}
                disabled={busy}
                onPress={() => setServer(null)}
              />
            ) : null}
          </>
        )}
        {buildHasConnectServer() ? (
          <Button
            fullWidth
            tone="text"
            label={
              initialSession === null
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
