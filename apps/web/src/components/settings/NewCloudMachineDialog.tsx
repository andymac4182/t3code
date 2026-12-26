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
import type { AvailableCloudMachineOptions } from "@t3tools/contracts/cloudMachines";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { randomUUID } from "~/lib/utils";
import { cloudMachines } from "~/state/cloudMachines";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { CloudMachineSizeFields, useCloudMachineSizeForm } from "./CloudMachineSizeFields";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

/** No name that an admin gives a size can be this. */
const OWN_SIZE = "";

interface NewCloudMachineProps {
  readonly accountId: string;
  readonly options: AvailableCloudMachineOptions;
}

// The popup unmounts when closed, so each open starts empty and with a request of its own.
function NewCloudMachineForm({
  accountId,
  options,
  onStarted,
}: NewCloudMachineProps & { readonly onStarted: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const id = useId();
  const start = useAtomCommand(cloudMachines.start, { reportFailure: false });
  // The same request again answers with the machine it made, so a lost answer makes no second one.
  const [requestId, setRequestId] = useState(randomUUID);
  const choices = cloudMachineRepositories(options);
  const [repository, setRepository] = useState(choices?.[0] ?? "");
  const [branch, setBranch] = useState("");
  const [size, setSize] = useState(options.sizes[0]?.name ?? OWN_SIZE);
  const isOwnSize = size === OWN_SIZE;
  const sizeForm = useCloudMachineSizeForm(accountId, isOwnSize);
  const { sizing, asking, error: sizeError } = sizeForm.state;
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parsed = parseCloudMachineRepository(repository);

  const sizes = [
    ...options.sizes.map((it) => ({
      value: it.name,
      label: `${it.name}: ${cloudMachineSizeText(it, locale, m)}`,
    })),
    ...(options.ownSizes ? [{ value: OWN_SIZE, label: gt`Choose your own size` }] : []),
  ];
  const hasSize =
    !isOwnSize ||
    (sizing !== null &&
      !asking &&
      sizeError === null &&
      cloudMachineTooDear(sizing, locale, m) === null);
  const repositories = choices?.map((value) => ({ value, label: value }));

  const change = (set: (value: string) => void) => (value: string) => {
    set(value);
    setRequestId(randomUUID());
    setError(null);
  };

  const submit = async () => {
    if (parsed === null || starting || !hasSize) return;
    setStarting(true);
    setError(null);
    const trimmed = branch.trim();
    const result = await start({
      accountId,
      requestId,
      size: isOwnSize ? cloudMachineSizeValues(sizing?.inputs ?? []) : size,
      repository: parsed,
      ...(trimmed === "" ? {} : { branch: trimmed }),
    });
    setStarting(false);
    if (result._tag === "Success") return onStarted();
    if (isAtomCommandInterrupted(result)) return;
    setError(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not start the machine.`,
    );
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>New cloud machine</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            It starts with T3 Code on it, fetches the repository and joins your account by itself.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-repository`}>
              <T>Repository</T>
            </Label>
            {repositories === undefined ? (
              <>
                <Input
                  id={`${id}-repository`}
                  dir="ltr"
                  value={repository}
                  onChange={(event) => change(setRepository)(event.target.value)}
                  placeholder="github.com/owner/name"
                  disabled={starting}
                  autoFocus
                />
                <p className="text-xs text-muted-foreground">
                  {gt`Allowed: ${{ repositories: options.repositories.join(", ") }}`}
                </p>
              </>
            ) : (
              <Select
                items={repositories}
                value={repository}
                disabled={starting}
                onValueChange={(value) => {
                  if (value !== null) change(setRepository)(value);
                }}
              >
                <SelectTrigger id={`${id}-repository`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {repositories.map(({ value, label }) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            )}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-branch`}>
              <T>Branch (optional)</T>
            </Label>
            <Input
              id={`${id}-branch`}
              dir="ltr"
              value={branch}
              onChange={(event) => change(setBranch)(event.target.value)}
              disabled={starting}
            />
          </div>
          {options.sizes.length === 0 ? null : (
            <div className="grid gap-1.5">
              <Label htmlFor={`${id}-size`}>
                <T context="how large a machine is">Size</T>
              </Label>
              <Select
                items={sizes}
                value={size}
                disabled={starting}
                onValueChange={(value) => {
                  if (value !== null) change(setSize)(value);
                }}
              >
                <SelectTrigger id={`${id}-size`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {sizes.map(({ value, label }) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          )}
          {isOwnSize ? (
            <CloudMachineSizeFields
              form={{
                ...sizeForm,
                set: (input, value) => {
                  setRequestId(randomUUID());
                  setError(null);
                  sizeForm.set(input, value);
                },
              }}
              disabled={starting}
            />
          ) : null}
          {error === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={starting || parsed === null || !hasSize}>
          {starting ? gt`Starting…` : gt`Start machine`}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function NewCloudMachineDialog({
  open,
  onOpenChange,
  ...props
}: NewCloudMachineProps & {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <NewCloudMachineForm {...props} onStarted={() => onOpenChange(false)} />
      </DialogPopup>
    </Dialog>
  );
}
