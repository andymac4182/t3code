import { useAtomValue } from "@effect/atom-react";
import {
  connectionErrorText,
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  cloudMachineDetailText,
  cloudMachineName,
  cloudMachineStatusText,
  type CloudMachineTone,
  cloudMachineTone,
  isCloudMachinesRefusedError,
} from "@t3tools/client-runtime/relay";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CloudMachine } from "@t3tools/contracts/cloudMachines";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { CloudIcon, EllipsisIcon, PlusIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cloudMachines, useCloudMachines } from "~/state/cloudMachines";
import { useEnvironment } from "~/state/environments";
import { relayEnvironmentDiscovery } from "~/state/relay";
import { useAtomCommand } from "~/state/use-atom-command";
import { ConnectionStatusDot, connectionPhaseDotClassName } from "../ConnectionStatusDot";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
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

/** The cloud machines of the account, for a server that has them. */
export function CloudMachinesSettings() {
  const available = useCloudMachines();
  return available === null ? null : <CloudMachinesSection {...available} />;
}

function CloudMachinesSection({
  accountId,
  options,
}: NonNullable<ReturnType<typeof useCloudMachines>>) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const [creating, setCreating] = useState(false);
  const [showsAll, setShowsAll] = useState(false);
  const { machines, error } = AsyncResult.getOrElse(
    useAtomValue(cloudMachines.machinesAtom(accountId)),
    () => ({ machines: null, error: null }),
  );
  const shown = showsAll ? machines : machines?.slice(0, SHOWN_AT_FIRST);
  const { idleMinutes, pauseKeeps } = options;
  return (
    <SettingsSection
      {...searchableSetting("cloud-machines")}
      description={
        pauseKeeps === null
          ? gt`Machines your server starts for you. All your devices see the same ones.`
          : gt`Machines your server starts for you. All your devices see the same ones, and one that nobody uses for ${{ minutes: idleMinutes }} minutes is paused.`
      }
      headerAction={
        <Button size="xs" variant="ghost-muted" onClick={() => setCreating(true)}>
          <PlusIcon aria-hidden />
          <T>New machine</T>
        </Button>
      }
    >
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
          <T>You have no cloud machines. Start one to work away from this computer.</T>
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
  const register = useAtomCommand(environmentCatalog.register, quiet);
  const forget = useAtomCommand(environmentCatalog.remove, quiet);
  const refreshEnvironments = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, quiet);
  const [asking, setAsking] = useState(false);
  const name = cloudMachineName(machine);
  const target = { accountId, machineId: machine.id };

  /** Whether it was done. Says why not, unless `ask` has an answer to that. */
  const run = async <A, E>(
    title: string,
    action: () => Promise<AtomCommandResult<A, E>>,
    ask?: (code: string, work: ReadonlyArray<string>) => Promise<boolean> | null,
  ): Promise<boolean> => {
    setAsking(true);
    const result = await action();
    setAsking(false);
    if (result._tag === "Success") return true;
    if (isAtomCommandInterrupted(result)) return false;
    const cause = squashAtomCommandFailure(result);
    const answer = isCloudMachinesRefusedError(cause)
      ? (ask?.(cause.code, cause.work) ?? null)
      : null;
    if (answer !== null) return await answer;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(cause, m) ?? gt`An error occurred.`,
      }),
    );
    return false;
  };

  const open = async (environmentId: EnvironmentId) => {
    const opened = await run(gt`Could not open ${{ name }}`, () =>
      register(
        new RelayConnectionRegistration({
          target: new RelayConnectionTarget({ environmentId, label: name }),
        }),
      ),
    );
    if (opened) {
      // It is looked at from now on, like any other environment.
      void refreshEnvironments();
      toastManager.add({ type: "success", title: gt`Connecting to ${{ name }}` });
    }
  };

  const close = async (environmentId: EnvironmentId) => {
    await run(gt`Could not close ${{ name }}`, () => forget(environmentId));
  };

  const handlePause = () =>
    void run(
      gt`Could not pause ${{ name }}`,
      () => pause(target),
      (code) =>
        code === "busy"
          ? (async () =>
              (await requestConfirmDialog(
                gt`Pause ${{ name }} while an agent is working?
The agent stops where it is.`,
                { variant: "destructive" },
              )) === true &&
              (await run(gt`Could not pause ${{ name }}`, () =>
                pause({ ...target, confirmed: ["busy"] }),
              )))()
          : null,
    );

  const deleteAnyway = async (work: ReadonlyArray<string>, version?: number) => {
    const confirmed = await requestConfirmDialog(
      work.length > 0
        ? gt`Delete ${{ name }} and the work on it?
This work is saved nowhere else, and nobody can bring it back:`
        : gt`Delete ${{ name }} and whatever is on it?
It could not be checked for unsaved work, and nobody can bring that back.`,
      { variant: "destructive", details: work.length > 0 ? <WorkList work={work} /> : undefined },
    );
    if (confirmed !== true) return false;
    return await run(gt`Could not delete ${{ name }}`, () =>
      remove({
        ...target,
        confirmed: ["busy", "unsaved_work"],
        ...(version === undefined ? {} : { version }),
      }),
    );
  };

  const handleDelete = async () => {
    const isStopped = machine.state === "paused";
    let deleted: boolean;
    if (isStopped && machine.unsaved !== 0) {
      // Nothing can look at it now, so what the pause found is what there is to say.
      deleted = await deleteAnyway(machine.work, machine.version);
    } else {
      const confirmed = await requestConfirmDialog(
        gt`Delete ${{ name }}?
Its T3 Code conversations are deleted with it. It is checked for unsaved work first.`,
        { variant: "destructive" },
      );
      if (confirmed !== true) return;
      deleted = await run(
        gt`Could not delete ${{ name }}`,
        () => remove(target),
        (code, work) =>
          code === "unsaved_work" ? deleteAnyway(work) : code === "busy" ? deleteWhileBusy() : null,
      );
    }
    if (deleted && machine.environmentId !== undefined && environment !== null) {
      await forget(machine.environmentId);
    }
  };

  const deleteWhileBusy = async () => {
    const confirmed = await requestConfirmDialog(
      gt`Delete ${{ name }} while an agent is working?
Whatever the agent has not pushed is lost.`,
      { variant: "destructive" },
    );
    return (
      confirmed === true &&
      (await run(gt`Could not delete ${{ name }}`, () =>
        remove({ ...target, confirmed: ["busy", "unsaved_work"] }),
      ))
    );
  };

  const tone = cloudMachineTone(machine);
  const isRunning = machine.state === "running";
  const isDeleting = machine.state === "deleting";
  const connection = isRunning ? (environment?.connection ?? null) : null;
  const connectionError = connection === null ? null : connectionErrorText(connection, m);
  const status = cloudMachineStatusText(machine, m);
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
              onClick={() => void run(gt`Could not resume ${{ name }}`, () => resume(target))}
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
                <MenuItem onClick={handlePause}>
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
