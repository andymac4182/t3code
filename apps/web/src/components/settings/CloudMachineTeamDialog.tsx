import type { CloudMachineTeamChange } from "@t3tools/client-runtime/relay";
import { T, useGT } from "gt-react";
import { type ReactNode, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { Button } from "../ui/button";
import {
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";

/** Answers with why it did not work, and with null when it did. */
export type ChangeCloudMachineTeam = (change: CloudMachineTeamChange) => Promise<string | null>;

/** A dialog that saves one thing, and can take it away again. */
export function TeamDialogForm({
  title,
  description,
  change,
  removal,
  save,
  children,
}: {
  readonly title: string;
  readonly description: string;
  /** Null while something is missing. */
  readonly change: CloudMachineTeamChange | null;
  readonly removal?:
    | { readonly change: CloudMachineTeamChange; readonly question: string }
    | undefined;
  readonly save: ChangeCloudMachineTeam;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (wanted: CloudMachineTeamChange) => {
    setSaving(true);
    setError(null);
    const why = await save(wanted);
    setSaving(false);
    setError(why);
  };
  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (change !== null && !saving) void send(change);
      }}
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <fieldset disabled={saving} className="grid gap-4">
          {children}
          {error === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </fieldset>
      </DialogPanel>
      <DialogFooter>
        {removal === undefined ? null : (
          <Button
            type="button"
            variant="destructive-outline"
            className="sm:me-auto"
            disabled={saving}
            onClick={async () => {
              if (await requestConfirmDialog(removal.question, { variant: "destructive" })) {
                await send(removal.change);
              }
            }}
          >
            <T>Remove</T>
          </Button>
        )}
        <DialogClose render={<Button type="button" variant="outline" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={saving || change === null}>
          {saving ? gt`Checking…` : gt`Save`}
        </Button>
      </DialogFooter>
    </form>
  );
}
