import { useNavigation } from "@react-navigation/native";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  cloudMachineRepositories,
  cloudMachineSizeText,
  parseCloudMachineRepository,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { uuidv4 } from "../../lib/uuid";
import { cloudMachines, useCloudMachines } from "../../state/cloudMachines";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsCloudMachineNewRouteScreen() {
  const gt = useGT();
  const available = useCloudMachines();
  return (
    <SettingsScreen title={gt`New cloud machine`}>
      {available === null ? null : <NewMachineForm {...available} />}
    </SettingsScreen>
  );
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
  const [size, setSize] = useState(options.sizes[0]?.name ?? "");
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string>();
  const parsed = parseCloudMachineRepository(repository);

  const change = (set: (value: string) => void) => (value: string) => {
    set(value);
    setRequestId(uuidv4());
    setProblem(undefined);
  };

  const submit = async () => {
    if (parsed === null || starting) return;
    setStarting(true);
    setProblem(undefined);
    const trimmed = branch.trim();
    const result = await start({
      accountId,
      requestId,
      size,
      repository: parsed,
      ...(trimmed === "" ? {} : { branch: trimmed }),
    });
    setStarting(false);
    if (result._tag === "Success") return navigation.goBack();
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
        footer={gt`It starts with T3 Code on it and joins your account by itself. Clone the repository there once you have opened it.`}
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
      <ListSection title={gt({ context: "how large a machine is" })`Size`} problem={problem}>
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
      </ListSection>
      <Button
        label={starting ? gt`Starting…` : gt`Start machine`}
        disabled={starting || parsed === null || size === ""}
        onPress={() => void submit()}
      />
    </ScrollView>
  );
}
