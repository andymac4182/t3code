import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { cloudProviderName, isCloudMachinesRefusedError } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CloudMachineTeam } from "@t3tools/contracts/cloudMachines";
import { formatUsd } from "@t3tools/shared/usageFormat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cloudMachines } from "~/state/cloudMachines";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogPopup } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { Textarea } from "../ui/textarea";
import { type ChangeCloudMachineTeam, TeamDialogForm } from "./CloudMachineTeamDialog";
import { CloudMachineTeamForm } from "./CloudMachineTeamForm";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type Editing =
  | { readonly what: "provider" | "settings" | "github" }
  | { readonly what: "ai"; readonly name: string; readonly title: string };

/** What the admins of a team decide about everyone's cloud machines. */
export function CloudMachineTeamSettings({
  accountId,
  server,
  searchTarget,
}: {
  readonly searchTarget: boolean;
  readonly accountId: string;
  readonly server: string;
}) {
  const setting = useSearchableSetting()("cloud-machines-team");
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const result = useAtomValue(cloudMachines.teamAtom(accountId));
  const team = AsyncResult.getOrElse(result, () => null);
  const change = useAtomCommand(cloudMachines.changeTeam, { reportFailure: false });
  const [editing, setEditing] = useState<Editing | null>(null);

  const save: ChangeCloudMachineTeam = async (wanted) => {
    const done = await change({ accountId, change: wanted });
    if (done._tag === "Success") {
      setEditing(null);
      return null;
    }
    if (isAtomCommandInterrupted(done)) return null;
    const error = squashAtomCommandFailure(done);
    const why = thrownErrorMessage(error, m) ?? gt`Could not save this.`;
    // The server's own words are in English, and say what exactly to look at.
    return isCloudMachinesRefusedError(error) && error.detail !== undefined
      ? `${why} (${error.detail})`
      : why;
  };

  const ends = (hint: string | null) =>
    hint === null || hint === ""
      ? gt`Connected`
      : gt`Connected with the key that ends in ${{ hint }}`;

  return (
    <SettingsSection
      id={searchTarget ? setting.id : undefined}
      title={[setting.title, server].join(" · ")}
      description={gt`What you decide here is for everyone who signs in to your server. Only admins see it.`}
    >
      {team === null ? (
        result._tag === "Failure" ? (
          <p role="alert" className="px-3 py-2.5 text-xs text-destructive sm:px-4">
            {errorDisplayMessage(result.cause, m)}
          </p>
        ) : (
          <div className="px-3 py-3 sm:px-4">
            <Skeleton className="h-9 w-full" />
          </div>
        )
      ) : (
        <>
          <SettingsRow
            title={gt`Cloud provider`}
            description={
              team.provider === null
                ? gt`Your team's own account, where its machines run and are paid for.`
                : `${cloudProviderName(team.provider.driver)}: ${ends(team.provider.keyHint)}`
            }
            status={
              team.bookedThisMonthUsd === 0
                ? undefined
                : gt`About ${{ price: formatUsd(team.bookedThisMonthUsd, locale) }} this month`
            }
            control={
              <EditButton
                isSet={team.provider !== null}
                onClick={() => setEditing({ what: "provider" })}
              />
            }
          />
          <SettingsRow
            title={gt`Machines and limits`}
            description={
              team.provider === null
                ? gt`Connect a cloud provider first.`
                : team.needsSaving === true
                  ? gt`Your server was updated. Open this, check the sizes and press Save, so that people can start machines again.`
                  : team.settings === null
                    ? gt`Choose what machines start with, and which repositories they may open. Nobody can start one before that.`
                    : gt`What machines start with, which repositories they may open, their sizes and what they may cost.`
            }
            control={
              <EditButton
                isSet={team.settings !== null}
                disabled={team.provider === null}
                onClick={() => setEditing({ what: "settings" })}
              />
            }
          />
          <SettingsRow
            title={gt`GitHub App`}
            description={
              team.github === null
                ? gt`Your team's own app at GitHub, for private repositories and for pushing.`
                : team.github.write
                  ? gt`${{ app: team.github.app }}: machines can fetch and push`
                  : gt`${{ app: team.github.app }}: machines can only fetch`
            }
            control={
              <EditButton
                isSet={team.github !== null}
                onClick={() => setEditing({ what: "github" })}
              />
            }
          />
          {team.offers.ai.map(({ name, title }) => (
            <SettingsRow
              key={name}
              title={gt`${{ provider: title }} key`}
              description={
                team.ai[name] === undefined
                  ? gt`Agents on cloud machines use it through your server. It never reaches a machine.`
                  : ends(team.ai[name].keyHint)
              }
              status={
                team.aiTokensThisMonth === 0
                  ? undefined
                  : gt`${{ tokens: team.aiTokensThisMonth.toLocaleString(locale) }} tokens this month`
              }
              control={
                <EditButton
                  isSet={team.ai[name] !== undefined}
                  onClick={() => setEditing({ what: "ai", name, title })}
                />
              }
            />
          ))}
        </>
      )}
      <Dialog
        open={editing !== null}
        onOpenChange={(open) => (open ? undefined : setEditing(null))}
      >
        <DialogPopup className="max-w-lg">
          {team === null || editing === null ? null : editing.what === "ai" ? (
            <AiKeyForm
              name={editing.name}
              title={editing.title}
              isSet={team.ai[editing.name] !== undefined}
              save={save}
            />
          ) : editing.what === "provider" ? (
            <ProviderForm team={team} save={save} />
          ) : editing.what === "settings" ? (
            <CloudMachineTeamForm accountId={accountId} settings={team.settings} save={save} />
          ) : (
            <GitHubForm team={team} save={save} />
          )}
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}

function EditButton({
  isSet,
  disabled = false,
  onClick,
}: {
  readonly isSet: boolean;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  return (
    <Button size="xs" variant="outline" disabled={disabled} onClick={onClick}>
      {isSet ? gt`Change` : gt`Set up`}
    </Button>
  );
}

interface TeamFormProps {
  readonly team: CloudMachineTeam;
  readonly save: ChangeCloudMachineTeam;
}

function ProviderForm({ team, save }: TeamFormProps) {
  const gt = useGT();
  const id = useId();
  const { providers } = team.offers;
  const [driver, setDriver] = useState(team.provider?.driver ?? providers[0]?.driver ?? "");
  const [key, setKey] = useState("");
  const needsKey = providers.find((it) => it.driver === driver)?.needsKey === true;
  const items = providers.map((it) => ({ value: it.driver, label: cloudProviderName(it.driver) }));
  const isReady = driver !== "" && (!needsKey || key.trim() !== "");
  return (
    <TeamDialogForm
      title={gt`Cloud provider`}
      description={gt`Machines run in your team's own account there, so it pays the provider. Set a spending limit there too, if it has one.`}
      change={
        isReady
          ? { what: "provider", payload: { driver, ...(needsKey ? { key: key.trim() } : {}) } }
          : null
      }
      removal={
        team.provider === null
          ? undefined
          : {
              change: { what: "provider", payload: null },
              question: gt`Disconnect the cloud provider? Nobody can start a machine until you connect one again.`,
            }
      }
      save={save}
    >
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-driver`}>
          <T>Provider</T>
        </Label>
        <Select
          items={items}
          value={driver}
          onValueChange={(value) => {
            if (value !== null) setDriver(value);
          }}
        >
          <SelectTrigger id={`${id}-driver`}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {items.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {needsKey ? (
        <div className="grid gap-1.5">
          <Label htmlFor={`${id}-key`}>
            <T>API key</T>
          </Label>
          <SecretInput
            id={`${id}-key`}
            configured={team.provider?.driver === driver}
            value={key}
            onChange={(event) => setKey(event.target.value)}
          />
        </div>
      ) : null}
    </TeamDialogForm>
  );
}

function GitHubForm({ team, save }: TeamFormProps) {
  const gt = useGT();
  const id = useId();
  const [clientId, setClientId] = useState(team.github?.clientId ?? "");
  const [privateKey, setPrivateKey] = useState("");
  const [write, setWrite] = useState(team.github?.write ?? true);
  return (
    <TeamDialogForm
      title={gt`GitHub App`}
      description={gt`Register an app at GitHub that may read and write contents, and install it on the repositories you choose. Each machine then gets access to its own repository only.`}
      change={
        clientId.trim() === "" || privateKey.trim() === ""
          ? null
          : {
              what: "github",
              payload: { clientId: clientId.trim(), privateKey: `${privateKey.trim()}\n`, write },
            }
      }
      removal={
        team.github === null
          ? undefined
          : {
              change: { what: "github", payload: null },
              question: gt`Remove the GitHub App? Machines can then only fetch public repositories, and push nothing.`,
            }
      }
      save={save}
    >
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-client`}>
          <T>Client ID</T>
        </Label>
        <Input
          id={`${id}-client`}
          dir="ltr"
          value={clientId}
          onChange={(event) => setClientId(event.target.value)}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-key`}>
          <T>Private key</T>
        </Label>
        <Textarea
          id={`${id}-key`}
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          className="[&_textarea]:[-webkit-text-security:disc] [&_textarea]:[text-security:disc]"
          value={privateKey}
          onChange={(event) => setPrivateKey(event.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          <T>The whole file that GitHub gave you.</T>
        </p>
      </div>
      <div className="flex items-center gap-2">
        <Checkbox
          id={`${id}-write`}
          checked={write}
          onCheckedChange={(checked) => setWrite(checked)}
        />
        <Label htmlFor={`${id}-write`}>
          <T>Machines may push</T>
        </Label>
      </div>
    </TeamDialogForm>
  );
}

function AiKeyForm({
  name,
  title,
  isSet,
  save,
}: {
  readonly name: string;
  readonly title: string;
  readonly isSet: boolean;
  readonly save: ChangeCloudMachineTeam;
}) {
  const gt = useGT();
  const id = useId();
  const [key, setKey] = useState("");
  return (
    <TeamDialogForm
      title={gt`${{ provider: title }} key`}
      description={gt`Your team pays ${{ provider: title }} for what agents use. Set a spending limit there too, because your server counts tokens and not money.`}
      change={key.trim() === "" ? null : { what: "ai", name, payload: { key: key.trim() } }}
      removal={
        isSet
          ? {
              change: { what: "ai", name, payload: null },
              question: gt`Remove this key? Agents on cloud machines stop within seconds.`,
            }
          : undefined
      }
      save={save}
    >
      <div className="grid gap-1.5">
        <Label htmlFor={id}>
          <T>API key</T>
        </Label>
        <SecretInput
          id={id}
          configured={isSet}
          value={key}
          onChange={(event) => setKey(event.target.value)}
        />
      </div>
    </TeamDialogForm>
  );
}
