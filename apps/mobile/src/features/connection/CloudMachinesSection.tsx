import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  CLOUD_MACHINES_NEED_SAVING,
  cloudMachineAccountsAtom,
  cloudMachineDetailText,
  cloudMachineName,
  type CloudMachineQuestion,
  cloudMachineQuestionText,
  cloudMachineSetupProblem,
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
  const accounts = useAtomValue(cloudMachineAccountsAtom);
  return accounts.map(({ accountId, server }) => (
    <ServerMachines key={accountId} accountId={accountId} server={server} />
  ));
}

function ServerMachines({
  accountId,
  server,
}: {
  readonly accountId: string;
  readonly server: string;
}) {
  const available = useCloudMachines(accountId);
  return available === null ? null : (
    <View className="mt-5">
      <Machines {...available} server={server} />
    </View>
  );
}

function Machines({
  accountId,
  options,
  server,
}: NonNullable<ReturnType<typeof useCloudMachines>> & { readonly server: string }) {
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
      title={[gt`Cloud machines`, server].join(" · ")}
      separated
      problem={
        error !== null
          ? (errorDisplayMessage(error, m) ?? undefined)
          : options.needsSaving === true
            ? m(CLOUD_MACHINES_NEED_SAVING)
            : undefined
      }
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
        disabled={options.needsSaving === true}
        onPress={() => navigation.navigate("SettingsCloudMachineNew", { accountId })}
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
  const answerSetup = useAtomCommand(cloudMachines.answerSetup, quiet);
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
      ? { done: true as const, value: result.value }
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
    const { relayUrl } = linked.value;
    const result = await attempt(
      register(
        new RelayConnectionRegistration({
          target: new RelayConnectionTarget({
            environmentId,
            label: name,
            ...(relayUrl !== undefined ? { relayUrl } : {}),
          }),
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
  const { environmentId, setup } = machine;

  /** Nothing of a repository runs on a new machine before its person has read it. */
  const askSetup = (command: string) => {
    const say = async (run: boolean, remember: boolean) => {
      const result = await attempt(answerSetup({ ...target, command, run, remember }));
      if (!result.done) fail(gt`Could not answer for ${{ name }}`, result.error);
    };
    void Dialog.choose(
      gt`This repository wants to run a command on the new machine first:`,
      [
        {
          text: gt({ context: "verb, runs a command" })`Run it`,
          onPress: () => void say(true, false),
        },
        {
          text: gt`Run it, also on my next machines`,
          onPress: () => void say(true, true),
        },
        {
          text: gt({ context: "verb, does not run a command" })`Skip`,
          onPress: () => void say(false, false),
        },
      ],
      `${command}\n\n${gt`It has the internet and a copy of the repository, but not your sign-ins. Run it only if you trust the repository.`}`,
    );
  };
  const choices: AlertButton[] = [
    ...(isRunning && setup?.state === "asks"
      ? [{ text: gt`Answer the repository's question`, onPress: () => askSetup(setup.command) }]
      : []),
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
  const description = [
    cloudMachineStatusText(machine, m),
    cloudMachineDetailText(machine, locale, m),
    isRunning ? cloudMachineSetupProblem(setup, m) : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <ListActionRow
      icon="cloud"
      label={name}
      description={description}
      loading={asking}
      disabled={machine.state === "deleting"}
      onPress={() => void Dialog.choose(name, choices)}
    />
  );
}
