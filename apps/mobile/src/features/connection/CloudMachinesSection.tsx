import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  cloudMachineDetailText,
  cloudMachineName,
  type CloudMachineQuestion,
  cloudMachineQuestionText,
  cloudMachineStatusText,
  deleteCloudMachine,
  pauseCloudMachine,
} from "@t3tools/client-runtime/relay";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { CloudMachine } from "@t3tools/contracts/cloudMachines";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { type AlertButton, View } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cloudMachines, useCloudMachines } from "../../state/cloudMachines";
import { environmentPresentations } from "../../state/presentation";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";

/** An account can have hundreds. */
const SHOWN_AT_FIRST = 20;

/** The cloud machines of the account, for a server that has them. */
export function CloudMachinesSection() {
  const available = useCloudMachines();
  return available === null ? null : (
    <View className="mt-5">
      <Machines {...available} />
    </View>
  );
}

function Machines({ accountId, options }: NonNullable<ReturnType<typeof useCloudMachines>>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const [showsAll, setShowsAll] = useState(false);
  const { machines, error } = AsyncResult.getOrElse(
    useAtomValue(cloudMachines.machinesAtom(accountId)),
    () => ({ machines: null, error: null }),
  );
  const shown = (showsAll ? machines : machines?.slice(0, SHOWN_AT_FIRST)) ?? [];
  const count = machines?.length ?? 0;
  return (
    <ListSection
      title={gt`Cloud machines`}
      separated
      problem={error === null ? undefined : (errorDisplayMessage(error, m) ?? undefined)}
      footer={
        machines === null
          ? gt`Loading…`
          : count === 0
            ? gt`You have no cloud machines. Start one to run T3 Code in the cloud.`
            : gt`Machines your server starts for you. All your devices see the same ones.`
      }
    >
      {shown.map((machine) => (
        <MachineRow
          key={machine.id}
          accountId={accountId}
          machine={machine}
          canPause={options.pauseKeeps !== null}
        />
      ))}
      {count > shown.length ? (
        <ListActionRow label={gt`Show all ${{ count }}`} onPress={() => setShowsAll(true)} />
      ) : null}
      <ListActionRow
        icon="plus"
        label={gt`New machine`}
        onPress={() => navigation.navigate("SettingsCloudMachineNew")}
      />
    </ListSection>
  );
}

function MachineRow({
  accountId,
  machine,
  canPause,
}: {
  readonly accountId: string;
  readonly machine: CloudMachine;
  readonly canPause: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const isOpen = useAtomValue(environmentPresentations.presentationsAtom, (presentations) =>
    machine.environmentId === undefined ? false : presentations.has(machine.environmentId),
  );
  const quiet = { reportFailure: false };
  const pause = useAtomCommand(cloudMachines.pause, quiet);
  const resume = useAtomCommand(cloudMachines.resume, quiet);
  const remove = useAtomCommand(cloudMachines.remove, quiet);
  const waitForLink = useAtomCommand(cloudMachines.waitForLink, quiet);
  const register = useAtomCommand(environmentCatalog.register, quiet);
  const forget = useAtomCommand(environmentCatalog.remove, quiet);
  const refreshEnvironments = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, quiet);
  const [asking, setAsking] = useState(false);
  const name = cloudMachineName(machine);
  const target = { accountId, machineId: machine.id };

  const fail = (title: string, error: unknown) =>
    Dialog.alert(title, thrownErrorMessage(error, m) ?? gt`An error occurred.`);

  const attempt = async <A, E>(action: Promise<AtomCommandResult<A, E>>) => {
    setAsking(true);
    const result = await action;
    setAsking(false);
    return result._tag === "Success"
      ? { done: true as const }
      : { done: false as const, error: squashAtomCommandFailure(result) };
  };

  const ask = (question: CloudMachineQuestion) => {
    const { title, detail, lost } = cloudMachineQuestionText(question, name, m);
    return new Promise<boolean>((resolve) => {
      void Dialog.confirm({
        title,
        message: [detail, ...lost].join("\n"),
        confirmText:
          question.kind === "pause-busy"
            ? gt({ context: "verb, stops a machine for now" })`Pause`
            : gt({ context: "verb, deletes a machine" })`Delete`,
        destructive: true,
        onConfirm: () => resolve(true),
        onCancel: () => resolve(false),
      });
    });
  };

  const open = async (environmentId: EnvironmentId) => {
    const linked = await attempt(waitForLink({ accountId, environmentId }));
    if (!linked.done) return fail(gt`Could not open ${{ name }}`, linked.error);
    const result = await attempt(
      register(
        new RelayConnectionRegistration({
          target: new RelayConnectionTarget({ environmentId, label: name }),
        }),
      ),
    );
    if (!result.done) return fail(gt`Could not open ${{ name }}`, result.error);
    // It is looked at from now on, like any other environment.
    void refreshEnvironments();
  };

  const close = async (environmentId: EnvironmentId) => {
    const result = await attempt(forget(environmentId));
    if (!result.done) fail(gt`Could not close ${{ name }}`, result.error);
  };

  const handleResume = async () => {
    const result = await attempt(resume(target));
    if (!result.done) fail(gt`Could not resume ${{ name }}`, result.error);
  };

  const handlePause = async () => {
    const result = await pauseCloudMachine({
      attempt: (change) => attempt(pause({ ...target, ...change })),
      ask,
    });
    if (result.outcome === "failed") fail(gt`Could not pause ${{ name }}`, result.error);
  };

  const handleDelete = async () => {
    const result = await deleteCloudMachine(machine, {
      attempt: (change) => attempt(remove({ ...target, ...change })),
      ask,
    });
    if (result.outcome === "failed") fail(gt`Could not delete ${{ name }}`, result.error);
    if (result.outcome === "done" && isOpen && machine.environmentId !== undefined) {
      await forget(machine.environmentId);
    }
  };

  const isRunning = machine.state === "running";
  const { environmentId } = machine;
  const choices: AlertButton[] = [
    ...(isRunning && environmentId !== undefined && !isOpen
      ? [
          {
            text: gt({ context: "verb, opens a cloud machine" })`Open`,
            onPress: () => void open(environmentId),
          },
        ]
      : []),
    ...(isOpen && environmentId !== undefined
      ? [{ text: gt`Close on this device`, onPress: () => void close(environmentId) }]
      : []),
    ...(machine.state === "paused"
      ? [
          {
            text: gt({ context: "verb, starts a paused machine again" })`Resume`,
            onPress: () => void handleResume(),
          },
        ]
      : []),
    ...(isRunning && canPause
      ? [
          {
            text: gt({ context: "verb, stops a machine for now" })`Pause`,
            onPress: () => void handlePause(),
          },
        ]
      : []),
    {
      text: gt({ context: "verb, deletes a machine" })`Delete…`,
      style: "destructive",
      onPress: () => void handleDelete(),
    },
  ];
  const detail = cloudMachineDetailText(machine, locale, m);
  return (
    <ListActionRow
      icon="cloud"
      label={name}
      description={`${cloudMachineStatusText(machine, m)} · ${detail}`}
      loading={asking}
      disabled={machine.state === "deleting"}
      onPress={() => void Dialog.choose(name, choices)}
    />
  );
}
