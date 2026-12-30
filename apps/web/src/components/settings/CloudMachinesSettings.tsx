import { useAtomValue } from "@effect/atom-react";
import {
  connectionErrorText,
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  CLOUD_MACHINES_NEED_SAVING,
  cloudMachineDetailText,
  cloudMachineName,
  cloudMachineStatusText,
  type CloudMachineTone,
  cloudMachineTone,
  type CloudMachineQuestion,
  cloudMachineQuestionText,
  cloudMachineSetupProblem,
  deleteCloudMachine,
  pauseCloudMachine,
} from "@t3tools/client-runtime/relay";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AvailableCloudMachineOptions, CloudMachine } from "@t3tools/contracts/cloudMachines";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { CloudIcon, EllipsisIcon, PlusIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { Fragment, useId, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cloudMachines, cloudMachineSettingsAtom } from "~/state/cloudMachines";
import { useEnvironment } from "~/state/environments";
import { relayEnvironmentDiscovery } from "~/state/relay";
import { useAtomCommand } from "~/state/use-atom-command";
import { ConnectionStatusDot, connectionPhaseDotClassName } from "../ConnectionStatusDot";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Label } from "../ui/label";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { CloudMachineTeamSettings } from "./CloudMachineTeamSettings";
import { NewCloudMachineDialog } from "./NewCloudMachineDialog";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** An account can have hundreds. */
const SHOWN_AT_FIRST = 20;

const DOT: Readonly<Record<CloudMachineTone, string>> = {
  running: "bg-success",
  changing: "bg-warning",
  paused: "bg-muted-foreground/35",
  failed: "bg-destructive",
};

export function CloudMachinesSettings() {
  const { servers, firstAvailable, firstAdmin } = useAtomValue(cloudMachineSettingsAtom);
  return servers.map(({ accountId, server, options, isAdmin }) => (
    <Fragment key={accountId}>
      {options === null ? null : (
        <CloudMachinesSection
          accountId={accountId}
          options={options}
          server={server}
          searchTarget={accountId === firstAvailable}
        />
      )}
      {isAdmin ? (
        <CloudMachineTeamSettings
          accountId={accountId}
          server={server}
          searchTarget={accountId === firstAdmin}
        />
      ) : null}
    </Fragment>
  ));
}

function CloudMachinesSection({
  accountId,
  options,
  server,
  searchTarget,
}: {
  readonly searchTarget: boolean;
  readonly server: string;
  readonly accountId: string;
  readonly options: AvailableCloudMachineOptions;
}) {
  const setting = useSearchableSetting()("cloud-machines");
  const gt = useGT();
  const m = useMessages();
  const [creating, setCreating] = useState(false);
  const [showsAll, setShowsAll] = useState(false);
  const { machines, error } = AsyncResult.getOrElse(
    useAtomValue(cloudMachines.machinesAtom(accountId)),
    () => ({ machines: null, error: null }),
  );
  const shown = showsAll ? machines : machines?.slice(0, SHOWN_AT_FIRST);
  const { idleMinutes, pauseKeeps, needsSaving = false } = options;
  return (
    <SettingsSection
      id={searchTarget ? setting.id : undefined}
      title={[setting.title, server].join(" · ")}
      description={
        pauseKeeps === null
          ? gt`Machines your server starts for you. All your devices see the same ones.`
          : gt`Machines your server starts for you. All your devices see the same ones, and one that nobody uses for ${{ minutes: idleMinutes }} minutes is paused.`
      }
      headerAction={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={needsSaving}
          onClick={() => setCreating(true)}
        >
          <PlusIcon aria-hidden />
          <T>New machine</T>
        </Button>
      }
    >
      {needsSaving ? (
        <p role="status" className="px-3 py-2.5 text-xs text-warning-foreground sm:px-4">
          {m(CLOUD_MACHINES_NEED_SAVING)}
        </p>
      ) : null}
      {error === null ? null : (
        <p role="alert" className="px-3 py-2.5 text-xs text-destructive sm:px-4">
          {errorDisplayMessage(error, m)}
        </p>
      )}
      {shown === null || shown === undefined ? (
        error === null ? (
          <CloudMachinesSkeleton />
        ) : null
      ) : shown.length === 0 ? (
        <p className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
          <T>You have no cloud machines. Start one to run T3 Code in the cloud.</T>
        </p>
      ) : (
        shown.map((machine) => (
          <CloudMachineRow
            key={machine.id}
            accountId={accountId}
            machine={machine}
            canPause={pauseKeeps !== null}
          />
        ))
      )}
      {machines !== null && shown !== machines && machines.length > SHOWN_AT_FIRST ? (
        <div className="px-3 py-2 sm:px-4">
          <Button size="xs" variant="ghost" onClick={() => setShowsAll(true)}>
            {gt`Show all ${{ count: machines.length }}`}
          </Button>
        </div>
      ) : null}
      <NewCloudMachineDialog
        open={creating}
        onOpenChange={setCreating}
        accountId={accountId}
        options={options}
      />
    </SettingsSection>
  );
}

function CloudMachinesSkeleton() {
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-2">
          <Skeleton shape="pill" className="h-4 w-40" />
          <Skeleton shape="pill" className="h-3 w-24" />
        </div>
      </div>
    </div>
  );
}

function CloudMachineRow({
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
  const environment = useEnvironment(machine.environmentId ?? null);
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
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
      }),
    );

  const attempt = async <A, E>(action: Promise<AtomCommandResult<A, E>>) => {
    setAsking(true);
    const result = await action;
    setAsking(false);
    return result._tag === "Success"
      ? { done: true as const, value: result.value }
      : { done: false as const, error: squashAtomCommandFailure(result) };
  };

  const ask = async (question: CloudMachineQuestion) => {
    const { title, detail, lost } = cloudMachineQuestionText(question, name, m);
    const details = lost.length === 0 ? undefined : <WorkList work={lost} />;
    return (
      (await requestConfirmDialog(`${title}\n${detail}`, { variant: "destructive", details })) ===
      true
    );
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
    toastManager.add({ type: "success", title: gt`Connecting to ${{ name }}` });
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
    if (result.outcome === "done" && machine.environmentId !== undefined && environment !== null) {
      await forget(machine.environmentId);
    }
  };

  const tone = cloudMachineTone(machine);
  const isRunning = machine.state === "running";
  const isDeleting = machine.state === "deleting";
  const connection = isRunning ? (environment?.connection ?? null) : null;
  const connectionError = connection === null ? null : connectionErrorText(connection, m);
  const status = cloudMachineStatusText(machine, m);
  const setupProblem = isRunning ? cloudMachineSetupProblem(machine.setup, m) : null;
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <ConnectionStatusDot
              dotClassName={
                connection === null ? DOT[tone] : connectionPhaseDotClassName(connection.phase)
              }
              pingClassName={tone === "changing" ? "bg-warning/60 duration-2000" : null}
              tooltipText={status}
            />
            <CloudIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <p className="truncate text-sm font-medium" dir="ltr">
              {name}
            </p>
          </div>
          <p className="mt-1 truncate text-xs text-muted-foreground">
            {status} · {cloudMachineDetailText(machine, locale, m)}
          </p>
          {connectionError ? (
            <p className="mt-1 text-xs text-destructive">{connectionError}</p>
          ) : null}
          {setupProblem ? (
            <p className="mt-1 text-xs text-muted-foreground">{setupProblem}</p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isRunning && machine.environmentId !== undefined ? (
            environment === null ? (
              <Button size="sm" disabled={asking} onClick={() => void open(machine.environmentId!)}>
                <T context="verb, opens a cloud machine">Open</T>
              </Button>
            ) : (
              <span className="px-2 text-xs text-muted-foreground">
                {connection?.phase === "connected" ? gt`Connected` : gt`Connecting…`}
              </span>
            )
          ) : machine.state === "paused" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={asking}
              onClick={() => void handleResume()}
            >
              <T context="verb, starts a paused machine again">Resume</T>
            </Button>
          ) : null}
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={asking || isDeleting}
                  aria-label={gt`Actions for ${{ name }}`}
                />
              }
            >
              <EllipsisIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              {environment !== null && machine.environmentId !== undefined ? (
                <MenuItem onClick={() => void close(machine.environmentId!)}>
                  <T>Close on this device</T>
                </MenuItem>
              ) : null}
              {isRunning && canPause ? (
                <MenuItem onClick={() => void handlePause()}>
                  <T context="verb, stops a machine for now">Pause</T>
                </MenuItem>
              ) : null}
              <MenuItem variant="destructive" onClick={() => void handleDelete()}>
                <T context="verb, deletes a machine">Delete…</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </div>
      {isRunning && machine.setup?.state === "asks" ? (
        <SetupQuestion
          key={machine.setup.command}
          target={target}
          command={machine.setup.command}
        />
      ) : null}
    </div>
  );
}

/** Nothing of a repository runs on a new machine before its person has read it. */
function SetupQuestion({
  target,
  command,
}: {
  readonly target: { readonly accountId: string; readonly machineId: string };
  readonly command: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const answer = useAtomCommand(cloudMachines.answerSetup, { reportFailure: false });
  const [remember, setRemember] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const say = async (run: boolean) => {
    setAnswering(true);
    setError(null);
    const result = await answer({ ...target, command, run, remember: run && remember });
    setAnswering(false);
    if (result._tag === "Success") return;
    setError(thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`);
  };

  return (
    <div className="mt-3 grid gap-3 rounded-lg border border-border p-3">
      <p className="text-sm">
        <T>This repository wants to run a command on the new machine first:</T>
      </p>
      <pre
        dir="ltr"
        className="max-h-40 overflow-auto rounded-md bg-muted px-3 py-2 text-xs whitespace-pre-wrap break-all"
      >
        {command}
      </pre>
      <p className="text-xs text-muted-foreground">
        <T>
          It has the internet and a copy of the repository, but not your sign-ins. Run it only if
          you trust the repository.
        </T>
      </p>
      <div className="flex items-center gap-2">
        <Checkbox
          id={id}
          checked={remember}
          disabled={answering}
          onCheckedChange={(checked) => setRemember(checked === true)}
        />
        <Label htmlFor={id}>
          <T>Run the same command without asking on my next machines</T>
        </Label>
      </div>
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="outline" disabled={answering} onClick={() => void say(false)}>
          <T context="verb, does not run a command">Skip</T>
        </Button>
        <Button size="sm" disabled={answering} onClick={() => void say(true)}>
          <T context="verb, runs a command">Run it</T>
        </Button>
      </div>
    </div>
  );
}

function WorkList({ work }: { readonly work: ReadonlyArray<string> }) {
  return (
    <ul dir="ltr" className="list-disc space-y-1 ps-5 text-sm">
      {work.map((line) => (
        <li key={line} className="break-words">
          {line}
        </li>
      ))}
    </ul>
  );
}
