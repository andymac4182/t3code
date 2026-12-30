import {
  cloudMachineSettingsDraft,
  type CloudMachineSettingsField,
  cloudMachineSettingsRequest,
  cloudMachineSizeName,
  cloudMachineSizeText,
  cloudMachineSizeValues,
} from "@t3tools/client-runtime/relay";
import type {
  CloudMachineLimits,
  CloudMachineSettings,
  CloudMachineSizeValues,
} from "@t3tools/contracts/cloudMachines";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useId, useState } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import { CloudMachineSizeFields, useCloudMachineSizeForm } from "./CloudMachineSizeFields";
import { type ChangeCloudMachineTeam, TeamDialogForm } from "./CloudMachineTeamDialog";

/** What the machines of a team start with, how large they are, and what they may cost. */
export function CloudMachineTeamForm({
  accountId,
  settings,
  save,
}: {
  readonly accountId: string;
  readonly settings: CloudMachineSettings | null;
  readonly save: ChangeCloudMachineTeam;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const id = useId();
  const [draft, setDraft] = useState(() => cloudMachineSettingsDraft(settings));
  /** New ones are not in the settings yet, and are shown as the provider described them. */
  const [described, setDescribed] = useState<Readonly<Record<string, string>>>({});
  const [adding, setAdding] = useState(false);
  const { request, wrong } = cloudMachineSettingsRequest(draft, settings);
  const isWrong = (field: CloudMachineSettingsField) => wrong?.has(field) === true;
  const limit = (field: keyof CloudMachineLimits, label: string) => (
    <NumberInput
      label={label}
      placeholder={gt`No limit`}
      isWrong={isWrong(field)}
      value={draft.limits[field]}
      onChange={(value) => setDraft({ ...draft, limits: { ...draft.limits, [field]: value } })}
    />
  );
  return (
    <TeamDialogForm
      title={gt`Machines and limits`}
      description={gt`New machines follow this from now on. Those that run keep what they have.`}
      change={request === null ? null : { what: "settings", payload: request }}
      save={save}
    >
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-image`}>
          <T>Image</T>
        </Label>
        <Input
          id={`${id}-image`}
          dir="ltr"
          value={draft.image}
          onChange={(event) => setDraft({ ...draft, image: event.target.value })}
        />
        <Hint>
          <T>What a machine starts from, with T3 Code in it, as the provider names it.</T>
        </Hint>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-repositories`}>
          <T>Repositories</T>
        </Label>
        <Textarea
          id={`${id}-repositories`}
          dir="ltr"
          rows={3}
          placeholder={"github.com/owner/name\ngithub.com/owner/*"}
          aria-invalid={isWrong("repositories") || undefined}
          value={draft.repositories}
          onChange={(event) => setDraft({ ...draft, repositories: event.target.value })}
        />
        <Hint>
          <T>One to a line. A star allows all of an owner's.</T>
        </Hint>
      </div>
      <div className="grid gap-2">
        <div className="flex items-center gap-2">
          <Checkbox
            id={`${id}-own-sizes`}
            checked={draft.ownSizes}
            onCheckedChange={(ownSizes) => setDraft({ ...draft, ownSizes })}
          />
          <Label htmlFor={`${id}-own-sizes`}>
            <T>People may choose the size of a machine themselves</T>
          </Label>
        </div>
        {Object.keys(draft.sizes).map((name) => {
          const known = settings?.sizes[name];
          return (
            <div key={name} className="flex items-center justify-between gap-3 text-sm">
              <span className="min-w-0 truncate">
                {name}:{" "}
                {described[name] ??
                  (known === undefined
                    ? null
                    : cloudMachineSizeText(
                        { ...known, estimatedUsdPerHour: known.usdPerHour },
                        locale,
                        m,
                      ))}
              </span>
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                aria-label={gt`Remove ${{ name }}`}
                onClick={() => {
                  const sizes = Object.fromEntries(
                    Object.entries(draft.sizes).filter(([other]) => other !== name),
                  );
                  setDraft({ ...draft, sizes });
                }}
              >
                <T>Remove</T>
              </Button>
            </div>
          );
        })}
        {adding ? (
          <NewSize
            accountId={accountId}
            image={{ kind: settings?.image.kind ?? "oci", ref: draft.image.trim() }}
            onAdd={(name, values, text) => {
              setDraft({ ...draft, sizes: { ...draft.sizes, [name]: { values } } });
              setDescribed({ ...described, [name]: text });
              setAdding(false);
            }}
            onCancel={() => setAdding(false)}
          />
        ) : (
          <div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={draft.image.trim() === ""}
              onClick={() => setAdding(true)}
            >
              <T>Add a size to choose from</T>
            </Button>
          </div>
        )}
        {isWrong("sizes") ? (
          <Hint>
            <T>Add a size, or let people choose their own.</T>
          </Hint>
        ) : null}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {limit("runningPerUser", gt`Running machines per person`)}
        {limit("running", gt`Running machines for the team`)}
        {limit("usdPerHour", gt`US dollars an hour for one machine`)}
        {limit("monthlyUsd", gt`US dollars a month for the team`)}
        {limit("monthlyAiTokensPerMachine", gt`AI tokens a month for one machine`)}
        {limit("monthlyAiTokens", gt`AI tokens a month for the team`)}
        <NumberInput
          label={gt`Minutes until an unused machine is paused`}
          hint={gt`${{ min: 5 }} to ${{ max: 1440 }}`}
          isWrong={isWrong("idleMinutes")}
          value={draft.idleMinutes}
          onChange={(idleMinutes) => setDraft({ ...draft, idleMinutes })}
        />
        <NumberInput
          label={gt`Days until a paused machine without unsaved work is deleted`}
          hint={gt`${{ min: 1 }} to ${{ max: 365 }}`}
          isWrong={isWrong("keepDays")}
          value={draft.keepDays}
          onChange={(keepDays) => setDraft({ ...draft, keepDays })}
        />
      </div>
    </TeamDialogForm>
  );
}

const Hint = ({ children }: { readonly children: ReactNode }) => (
  <p className="text-xs text-muted-foreground">{children}</p>
);

function NumberInput({
  label,
  hint,
  placeholder,
  isWrong,
  value,
  onChange,
}: {
  readonly label: string;
  readonly hint?: string;
  readonly placeholder?: string;
  readonly isWrong: boolean;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="grid content-between gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        inputMode="decimal"
        placeholder={placeholder}
        aria-invalid={isWrong || undefined}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint === undefined ? null : <Hint>{hint}</Hint>}
    </div>
  );
}

function NewSize({
  accountId,
  image,
  onAdd,
  onCancel,
}: {
  readonly accountId: string;
  readonly image: { readonly kind: string; readonly ref: string };
  readonly onAdd: (name: string, values: CloudMachineSizeValues, text: string) => void;
  readonly onCancel: () => void;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const id = useId();
  const [typed, setTyped] = useState("");
  const form = useCloudMachineSizeForm(accountId, true, image);
  const { sizing, asking, error } = form.state;
  const name = cloudMachineSizeName(typed);
  return (
    <div className="grid gap-4 rounded-lg border border-border p-3">
      <div className="grid gap-1.5">
        <Label htmlFor={id}>
          <T context="what a machine size is called">Name</T>
        </Label>
        <Input id={id} value={typed} onChange={(event) => setTyped(event.target.value)} autoFocus />
      </div>
      <CloudMachineSizeFields form={form} disabled={false} />
      <div className="flex justify-end gap-2">
        <Button type="button" size="xs" variant="outline" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button
          type="button"
          size="xs"
          disabled={name === null || sizing === null || asking || error !== null}
          onClick={() => {
            if (name === null || sizing === null) return;
            const { size, estimatedUsdPerHour } = sizing;
            onAdd(
              name,
              cloudMachineSizeValues(sizing.inputs),
              cloudMachineSizeText({ ...size, estimatedUsdPerHour }, locale, m),
            );
          }}
        >
          <T>Add</T>
        </Button>
      </div>
    </div>
  );
}
