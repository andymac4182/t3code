import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  cloudMachineRepositories,
  cloudMachineSizeText,
  cloudMachineSizeValues,
  cloudMachineTooDear,
  parseCloudMachineRepository,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { uuidv4 } from "../../lib/uuid";
import { cloudMachines, useCloudMachines } from "../../state/cloudMachines";
import { useAtomCommand } from "../../state/use-atom-command";
import { CloudMachineSizeSections, useCloudMachineSizeForm } from "./CloudMachineSizeSections";
import { SettingsScreen } from "./components/SettingsScreen";

/** No name that an admin gives a size can be this. */
const OWN_SIZE = "";

export function SettingsCloudMachineNewRouteScreen({
  route,
}: StaticScreenProps<{ readonly accountId: string }>) {
  const gt = useGT();
  const accountId = route.params?.accountId;
  return (
    <SettingsScreen title={gt`New cloud machine`}>
      {accountId ? (
        <AccountMachine key={accountId} accountId={accountId} />
      ) : (
        <ErrorBanner message={gt`Could not start the machine.`} />
      )}
    </SettingsScreen>
  );
}

function AccountMachine({ accountId }: { readonly accountId: string }) {
  const available = useCloudMachines(accountId);
  return available === null ? null : <NewMachineForm {...available} />;
}

function NewMachineForm({ accountId, options }: NonNullable<ReturnType<typeof useCloudMachines>>) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const start = useAtomCommand(cloudMachines.start, { reportFailure: false });
  // The same request again answers with the machine it made, so a lost answer makes no second one.
  const [requestId, setRequestId] = useState(uuidv4);
  const choices = cloudMachineRepositories(options);
  const [repository, setRepository] = useState(choices?.[0] ?? "");
  const [branch, setBranch] = useState("");
  const [size, setSize] = useState(options.sizes[0]?.name ?? OWN_SIZE);
  const isOwnSize = size === OWN_SIZE;
  const sizeForm = useCloudMachineSizeForm(accountId, isOwnSize);
  const { sizing, asking, error: sizeError } = sizeForm.state;
  const hasSize =
    !isOwnSize ||
    (sizing !== null &&
      !asking &&
      sizeError === null &&
      cloudMachineTooDear(sizing, locale, m) === null);
  const [starting, setStarting] = useState(false);
  const pending = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A late server reply must not navigate away from another account's form.
  useEffect(
    () => () => {
      pending.current = false;
    },
    [],
  );
  const [problem, setProblem] = useState<string>();
  const parsed = parseCloudMachineRepository(repository);

  const change = (set: (value: string) => void) => (value: string) => {
    set(value);
    setRequestId(uuidv4());
    setProblem(undefined);
  };

  const submit = async () => {
    if (parsed === null || pending.current || !hasSize) return;
    pending.current = true;
    setStarting(true);
    setProblem(undefined);
    const trimmed = branch.trim();
    const result = await start({
      accountId,
      requestId,
      size: isOwnSize ? cloudMachineSizeValues(sizing?.inputs ?? []) : size,
      repository: parsed,
      ...(trimmed === "" ? {} : { branch: trimmed }),
    });
    if (!pending.current) return;
    pending.current = false;
    setStarting(false);
    if (result._tag === "Success") {
      if (navigation.isFocused()) navigation.goBack();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setProblem(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not start the machine.`,
    );
  };

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      className="flex-1"
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      <ListSection
        title={gt`Repository`}
        separated
        footer={gt`It starts with T3 Code on it, fetches the repository and joins your account by itself.`}
      >
        {choices === null ? (
          <ListInputRow
            accessibilityLabel={gt`Repository`}
            value={repository}
            onChangeText={change(setRepository)}
            placeholder={options.repositories.join(", ")}
            keyboard="url"
            disabled={starting}
          />
        ) : (
          choices.map((choice) => (
            <ListChoiceRow
              key={choice}
              label={choice}
              selected={choice === repository}
              disabled={starting}
              onPress={() => change(setRepository)(choice)}
            />
          ))
        )}
        <ListInputRow
          accessibilityLabel={gt`Branch (optional)`}
          value={branch}
          onChangeText={change(setBranch)}
          placeholder={gt`Branch (optional)`}
          keyboard="verbatim"
          disabled={starting}
        />
      </ListSection>
      {options.sizes.length === 0 ? null : (
        <ListSection title={gt({ context: "how large a machine is" })`Size`} separated>
          {options.sizes.map((choice) => (
            <ListChoiceRow
              key={choice.name}
              label={choice.name}
              description={cloudMachineSizeText(choice, locale, m)}
              selected={choice.name === size}
              disabled={starting}
              onPress={() => change(setSize)(choice.name)}
            />
          ))}
          {options.ownSizes ? (
            <ListChoiceRow
              label={gt`Choose your own size`}
              selected={isOwnSize}
              disabled={starting}
              onPress={() => change(setSize)(OWN_SIZE)}
            />
          ) : null}
        </ListSection>
      )}
      {isOwnSize ? (
        <CloudMachineSizeSections
          form={{
            ...sizeForm,
            set: (input, value) => {
              setRequestId(uuidv4());
              setProblem(undefined);
              sizeForm.set(input, value);
            },
          }}
          disabled={starting}
        />
      ) : null}
      {problem === undefined ? null : <ErrorBanner message={problem} />}
      <Button
        label={starting ? gt`Starting…` : gt`Start machine`}
        disabled={starting || parsed === null || !hasSize}
        onPress={() => void submit()}
      />
    </ScrollView>
  );
}
