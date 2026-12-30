import { toServerClock } from "@t3tools/client-runtime/clock";
import type {
  CreateSealedLinkResult,
  SealedDevice,
  SealedLinkUnavailableReason,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SealedConnectionsMode } from "@t3tools/contracts/settings";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";
import { msg, T, useGT, useMessages } from "gt-react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { authEnvironment } from "~/state/auth";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";

const MODES: Record<SealedConnectionsMode, string> = {
  off: msg("Off"),
  on: msg("Allowed"),
  only: msg("Required"),
};

const DESCRIPTIONS: Record<SealedConnectionsMode, string> = {
  off: msg(
    "Lets devices connect in a way that the T3 Connect server cannot read. Experimental, and not yet reviewed by outside experts.",
  ),
  on: msg(
    "Devices you add below connect in a way that the T3 Connect server cannot read. Others still connect as before, and new ones need approval. Experimental.",
  ),
  only: msg(
    "Only paired desktops can connect. This disconnects browsers, phones and older apps, even on a private network. Experimental.",
  ),
};

const UNAVAILABLE: Record<SealedLinkUnavailableReason, string> = {
  off: msg("Turn encrypted connections on first."),
  "no-connector": msg("This machine has no T3 relay connector."),
  "not-serving": msg(
    "This machine needs a private listening address or a working T3 Connect link to pair a device.",
  ),
  "not-at-the-machine": msg(
    "Make the link on the machine itself, so that the T3 Connect server never sees it.",
  ),
};

/** What this machine does with connections that the T3 Connect server cannot read. */
export function SealedConnectionsRow({
  environmentId,
  mode,
  onModeChange,
  canManage,
}: {
  readonly environmentId: EnvironmentId;
  readonly mode: SealedConnectionsMode;
  readonly onModeChange: (mode: SealedConnectionsMode) => void;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <SettingsRow
      title={gt`Encrypted connections`}
      description={m(DESCRIPTIONS[mode])}
      control={
        <Select
          value={mode}
          disabled={!canManage}
          onValueChange={async (value) => {
            if (value === null || value === mode) return;
            if (value === "only") {
              const confirmed = await requestConfirmDialog(m(DESCRIPTIONS.only), {
                variant: "destructive",
              });
              if (!confirmed) return;
            }
            onModeChange(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Encrypted connections`}>
            <SelectValue>{(value: SealedConnectionsMode) => m(MODES[value])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {SealedConnectionsMode.literals.map((value) => (
              <SelectItem key={value} value={value}>
                {m(MODES[value])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      {mode === "off" ? null : (
        <SealedDevices
          key={canManage ? "manage" : "read"}
          environmentId={environmentId}
          canManage={canManage}
        />
      )}
    </SettingsRow>
  );
}

function SealedDevices({
  environmentId,
  canManage,
}: {
  readonly environmentId: EnvironmentId;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const devices = useEnvironmentQuery(
    authEnvironment.sealedDevices({ environmentId, input: null }),
  );
  const createLink = useAtomCommand(authEnvironment.createSealedLink, { reportFailure: false });
  const removeDevice = useAtomCommand(authEnvironment.removeSealedDevice, {
    reportFailure: false,
  });
  const [problem, setProblem] = useState<string | null>(null);

  const failed = (
    result: Parameters<typeof isAtomCommandInterrupted>[0] &
      Parameters<typeof squashAtomCommandFailure>[0],
  ) => {
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setProblem(thrownErrorMessage(error, m) ?? gt`Something went wrong. Try again.`);
  };

  const issue = async () => {
    setProblem(null);
    const result = await createLink({ environmentId, input: {} });
    if (result._tag === "Failure") {
      failed(result);
      return null;
    }
    if (result.value.type === "unavailable") {
      setProblem(m(UNAVAILABLE[result.value.reason]));
      return null;
    }
    return result.value;
  };

  const remove = async (device: SealedDevice) => {
    const confirmed = await requestConfirmDialog(
      gt`Remove ${{ device: device.name }}? Its encrypted connections end within seconds. If you lost it, also revoke it under authorized clients.`,
    );
    if (!confirmed) return;
    const result = await removeDevice({ environmentId, input: { id: device.id } });
    if (result._tag === "Failure") return failed(result);
    devices.refresh();
  };

  return (
    <div className="mt-3 space-y-3 text-sm">
      {devices.data?.devices.map((device) => (
        <div key={device.id} className="flex items-center gap-3">
          <span className="min-w-0 flex-1 truncate">{device.name}</span>
          <Button
            size="xs"
            variant="outline"
            disabled={!canManage}
            aria-label={gt`Remove ${{ device: device.name }}`}
            onClick={() => void remove(device)}
          >
            <T>Remove</T>
          </Button>
        </div>
      ))}
      <SealedInvitation
        environmentId={environmentId}
        canManage={canManage}
        issue={issue}
        onDone={devices.refresh}
      />
      {problem ? <p className="text-xs text-destructive">{problem}</p> : null}
    </div>
  );
}

type Invitation = Extract<CreateSealedLinkResult, { type: "link" }>;

export function SealedInvitation({
  environmentId,
  canManage,
  issue,
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly canManage: boolean;
  readonly issue: () => Promise<Invitation | null>;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>();
  const [invitation, setInvitation] = useState<Invitation | "pending" | null>(null);
  const issued = invitation === "pending" ? null : invitation;
  const expired = useDeadlinePassed(
    issued === null ? null : issued.expiresAt.epochMilliseconds - toServerClock(environmentId, 0),
  );
  if (expired) setInvitation(null);
  const link = issued?.link ?? null;

  const addDevice = async () => {
    setInvitation("pending");
    setInvitation(await issue());
  };

  return link === null ? (
    <Button
      size="xs"
      variant="outline"
      disabled={!canManage || invitation === "pending"}
      onClick={() => void addDevice()}
    >
      <T>Add a device</T>
    </Button>
  ) : (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Input
          readOnly
          dir="ltr"
          data-broadcast-field
          aria-label={gt`Link for one device`}
          value={link}
          onFocus={(event) => event.target.select()}
        />
        <Button
          size="icon-sm"
          variant="outline"
          aria-label={gt`Copy link`}
          onClick={() => copyToClipboard(link)}
        >
          {isCopied ? <CheckIcon /> : <CopyIcon />}
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setInvitation(null);
            onDone();
          }}
        >
          <T>Done</T>
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        <T>
          Paste it in T3 Code on the other computer, under Add environment. It lets one device in,
          once, within 10 minutes. Whoever has it can use it, so send it in a way you trust.
        </T>
      </p>
    </div>
  );
}
