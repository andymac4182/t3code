import {
  type CloudMachineSizeFormState,
  cloudMachineHardwareText,
  cloudMachineSizeInputHint,
  cloudMachineSizeInputLabel,
  cloudMachineTooDear,
  createCloudMachineSizeForm,
  noCloudMachineSizeForm,
} from "@t3tools/client-runtime/relay";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { CloudMachineSizeInput } from "@t3tools/contracts/cloudMachines";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState, useSyncExternalStore } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cloudMachines } from "~/state/cloudMachines";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";

export interface CloudMachineSizeForm {
  readonly state: CloudMachineSizeFormState;
  readonly set: (id: string, value: string | number | null) => void;
  readonly retry: () => void;
}

/** Asks for the provider's inputs once they are wanted. */
export function useCloudMachineSizeForm(
  accountId: string,
  wanted: boolean,
  image?: { readonly kind: string; readonly ref: string },
): CloudMachineSizeForm {
  const ask = useAtomCommand(cloudMachines.size, { reportFailure: false });
  const [form] = useState(() =>
    createCloudMachineSizeForm(async (values) => {
      const result = await ask({ accountId, values, ...(image === undefined ? {} : { image }) });
      return result._tag === "Success"
        ? { done: true, sizing: result.value }
        : { done: false, error: squashAtomCommandFailure(result) };
    }),
  );
  const state = useSyncExternalStore(
    wanted ? form.subscribe : noCloudMachineSizeForm,
    form.getState,
  );
  return {
    state,
    set: (id, value) => void form.set(id, value),
    retry: () => void form.refresh(),
  };
}

/** Whatever inputs the cloud provider has for a size. */
export function CloudMachineSizeFields({
  form,
  disabled,
}: {
  readonly form: CloudMachineSizeForm;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { sizing, error, asking } = form.state;
  return (
    <div className="grid gap-4">
      {sizing?.inputs.map((input) => (
        <SizeField
          key={input.id}
          input={input}
          hint={cloudMachineSizeInputHint(input, sizing.changed, m)}
          disabled={disabled}
          onChange={(value) => form.set(input.id, value)}
        />
      ))}
      {error !== null ? (
        <div role="alert" className="flex items-center justify-between gap-3">
          <p className="text-sm text-destructive">
            {thrownErrorMessage(error, m) ?? gt`Could not read the sizes.`}
          </p>
          <Button type="button" size="xs" variant="outline" onClick={form.retry}>
            <T>Try again</T>
          </Button>
        </div>
      ) : sizing === null ? (
        <Skeleton className="h-9 w-full" />
      ) : (
        <p aria-live="polite" aria-busy={asking} className="text-xs text-muted-foreground">
          {cloudMachineHardwareText(sizing.size, m)}
          {sizing.estimatedUsdPerHour === 0
            ? null
            : ` · ${gt`about ${{ price: formatUsd(sizing.estimatedUsdPerHour, locale) }} an hour`}`}
        </p>
      )}
      {sizing === null || cloudMachineTooDear(sizing, locale, m) === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {cloudMachineTooDear(sizing, locale, m)}
        </p>
      )}
    </div>
  );
}

function SizeField({
  input,
  hint,
  disabled,
  onChange,
}: {
  readonly input: CloudMachineSizeInput;
  readonly hint: string | null;
  readonly disabled: boolean;
  readonly onChange: (value: string | number | null) => void;
}) {
  const m = useMessages();
  const id = useId();
  const label = cloudMachineSizeInputLabel(input, m);
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {input.kind === "choice" ? (
        <Select
          items={input.options}
          value={input.value}
          disabled={disabled}
          onValueChange={(value) => {
            if (value !== null) onChange(value);
          }}
        >
          <SelectTrigger id={id}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {input.options.map(({ value, label: text }) => (
              <SelectItem key={value} value={value}>
                {text}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : (
        // What the server makes of it comes back as a new value, and then the draft starts anew.
        <SizeNumber
          key={`${input.value}:${input.min}:${input.max}`}
          id={id}
          label={label}
          input={input}
          disabled={disabled}
          onChange={onChange}
        />
      )}
      {hint === null ? null : <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function SizeNumber({
  id,
  label,
  input,
  disabled,
  onChange,
}: {
  readonly id: string;
  readonly label: string;
  readonly input: Extract<CloudMachineSizeInput, { kind: "number" }>;
  readonly disabled: boolean;
  readonly onChange: (value: number | null) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(input.value);
  return (
    <NumberField
      id={id}
      value={draft}
      min={input.min}
      max={input.max}
      step={input.step}
      disabled={disabled}
      onValueChange={setDraft}
      onValueCommitted={(value) => {
        if (value === null && !input.optional) setDraft(input.value);
        else if (value !== input.value) onChange(value);
      }}
    >
      <NumberFieldGroup>
        <NumberFieldDecrement aria-label={gt`Less: ${{ name: label }}`} />
        <NumberFieldInput onKeyDown={commitNumberFieldOnEnter} />
        <NumberFieldIncrement aria-label={gt`More: ${{ name: label }}`} />
      </NumberFieldGroup>
    </NumberField>
  );
}
