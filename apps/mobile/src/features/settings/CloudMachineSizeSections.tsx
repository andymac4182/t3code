import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type CloudMachineSizeFormState,
  cloudMachineHardwareText,
  cloudMachineSizeInputHint,
  cloudMachineSizeInputLabel,
  cloudMachineTooDear,
  createCloudMachineSizeForm,
  noCloudMachineSizeForm,
} from "@t3tools/client-runtime/relay";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { CloudMachineSizeInput } from "@t3tools/contracts/cloudMachines";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { useGT, useMessages } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cloudMachines } from "../../state/cloudMachines";
import { useAtomCommand } from "../../state/use-atom-command";

export interface CloudMachineSizeForm {
  readonly state: CloudMachineSizeFormState;
  readonly set: (id: string, value: string | number | null) => void;
  readonly retry: () => void;
}

/** Asks for the provider's inputs once they are wanted. */
export function useCloudMachineSizeForm(accountId: string, wanted: boolean): CloudMachineSizeForm {
  const ask = useAtomCommand(cloudMachines.size, { reportFailure: false });
  const [form] = useState(() =>
    createCloudMachineSizeForm(async (values) => {
      const result = await ask({ accountId, values });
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

/** Whatever inputs the cloud provider has for a size, one section for each. */
export function CloudMachineSizeSections({
  form,
  disabled,
}: {
  readonly form: CloudMachineSizeForm;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { sizing, error } = form.state;
  const price = formatUsd(sizing?.estimatedUsdPerHour ?? 0, locale);
  return (
    <>
      {sizing?.inputs.map((input) => (
        <SizeSection
          key={input.id}
          input={input}
          hint={cloudMachineSizeInputHint(input, sizing.changed, m)}
          disabled={disabled}
          onChange={(value) => form.set(input.id, value)}
        />
      ))}
      <ListSection
        problem={
          error !== null
            ? (thrownErrorMessage(error, m) ?? gt`Could not read the sizes.`)
            : ((sizing === null ? null : cloudMachineTooDear(sizing, locale, m)) ?? undefined)
        }
        footer={
          sizing === null
            ? error === null
              ? gt`Loading…`
              : ""
            : [
                cloudMachineHardwareText(sizing.size, m),
                ...(sizing.estimatedUsdPerHour === 0 ? [] : [gt`about ${{ price }} an hour`]),
              ].join(" · ")
        }
      >
        {error === null ? null : <ListActionRow label={gt`Try again`} onPress={form.retry} />}
      </ListSection>
    </>
  );
}

function SizeSection({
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
  const label = cloudMachineSizeInputLabel(input, m);
  const about = hint === null ? {} : { footer: hint };
  if (input.kind === "choice") {
    return (
      <ListSection title={label} separated {...about}>
        {input.options.map((option) => (
          <ListChoiceRow
            key={option.value}
            label={option.label}
            selected={option.value === input.value}
            disabled={disabled}
            onPress={() => onChange(option.value)}
          />
        ))}
      </ListSection>
    );
  }
  return (
    <ListSection {...about}>
      {/* What the server makes of it comes back as a new value, and then the text starts anew. */}
      <SizeNumberRow
        key={`${input.value}:${input.min}:${input.max}`}
        label={label}
        input={input}
        disabled={disabled}
        onChange={onChange}
      />
    </ListSection>
  );
}

function SizeNumberRow({
  label,
  input,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly input: Extract<CloudMachineSizeInput, { kind: "number" }>;
  readonly disabled: boolean;
  readonly onChange: (value: number | null) => void;
}) {
  const shown = input.value === null ? "" : String(input.value);
  const [text, setText] = useState(shown);
  const commit = (typed: string) => {
    const trimmed = typed.trim().replace(",", ".");
    if (trimmed === "" && input.optional) {
      if (input.value !== null) onChange(null);
      return;
    }
    const value = trimmed === "" ? Number.NaN : Number(trimmed);
    if (!Number.isFinite(value)) setText(shown);
    else if (value !== input.value) onChange(value);
  };
  return (
    <ListInputRow
      label={label}
      value={text}
      onChangeText={setText}
      onEndEditing={commit}
      keyboard="verbatim"
      returnKeyType="done"
      disabled={disabled}
    />
  );
}
