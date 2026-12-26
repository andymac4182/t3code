import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { finishConnectServerCallback } from "../../cloud/connectServerSession";
import { Button } from "../ui/button";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";

/** Where the user's own T3 Connect server returns its sign-in. It leaves by itself when that works. */
export function ConnectServerCallbackSurface() {
  const gt = useGT();
  const m = useMessages();
  const [failure, setFailure] = useState<{ readonly error: unknown } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- exchanges the one-time code in the page's address once the page shows
  useEffect(() => {
    let mounted = true;
    void finishConnectServerCallback().then((result) => {
      if (mounted && result._tag === "Failure") {
        setFailure({ error: squashAtomCommandFailure(result) });
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  return (
    <StandalonePage>
      <StandalonePageHeader
        context="T3 Connect"
        title={failure ? gt`Could not sign in` : gt`Signing you in`}
        description={
          failure
            ? (errorDisplayMessage(failure.error, m) ?? gt`Try again in a moment.`)
            : gt`One moment…`
        }
      />
      {failure ? (
        <div className="mt-6">
          <Button type="button" onClick={() => window.location.replace("/")}>
            <T>Go home</T>
          </Button>
        </div>
      ) : null}
    </StandalonePage>
  );
}
