import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type ConnectServer,
  connectServerHost,
  connectServerProviderHost,
  type ConnectServerSession,
  parseConnectServerAddress,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  reportAtomCommandResult,
  settleAsyncResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type * as Exit from "effect/Exit";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useRef, useState } from "react";

import { useConnectServerAccount } from "../../cloud/cloudAccount";
import {
  connectServerSession,
  findConnectServer,
  leaveConnectServer,
  signInToConnectServer,
} from "../../cloud/connectServerSession";
import { isElectron } from "../../env";
import { T3ConnectUserProfilePage } from "../clerk/T3ConnectUserProfilePage";
import { useClerkAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import {
  closeConnectServerDialog,
  type ConnectServerDialogView,
  openConnectServerDialog,
} from "./connectServerDialogStore";

/** Sign-in to a T3 Connect server the user names, and their account there once signed in. */
export function ConnectServerDialog({ view }: { readonly view: ConnectServerDialogView }) {
  const [open, setOpen] = useState(true);
  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) closeConnectServerDialog();
      }}
    >
      <DialogPopup className={view === "account" ? "max-w-2xl" : "max-w-md"}>
        {view === "choose" ? (
          <ChooseView />
        ) : view === "account" && connectServerSession ? (
          <AccountView session={connectServerSession} onClose={() => setOpen(false)} />
        ) : (
          <SignInView onClose={() => setOpen(false)} />
        )}
      </DialogPopup>
    </Dialog>
  );
}

/** Only for a page with Clerk: everywhere else the user's own server is the one way to sign in. */
function ChooseView() {
  const { openAuthPrompt } = useClerkAuthPrompt();
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Sign in to T3 Connect</T>
        </DialogTitle>
        <DialogDescription>
          <T>Use your T3 account, or a server that you or your organization runs.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button variant="outline" onClick={() => openConnectServerDialog("sign-in")}>
          <T>Use your own server</T>
        </Button>
        {/* Clerk's sign-in is its own modal, so this dialog closes first. */}
        <Button
          onClick={() => {
            closeConnectServerDialog();
            openAuthPrompt();
          }}
        >
          <T>Continue with T3</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function SignInView({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const [server, setServer] = useState<ConnectServer | null>(connectServerSession?.server ?? null);
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Going back retires a sign-in still open in the browser, so its late failure shows nothing.
  const attemptRef = useRef(0);

  const run = async <A, E>(command: () => Promise<Exit.Exit<A, E>>) => {
    const attempt = ++attemptRef.current;
    setBusy(true);
    setProblem(null);
    const result = await settleAsyncResult(command);
    if (attempt !== attemptRef.current) return null;
    setBusy(false);
    if (result._tag === "Success") return result;
    if (!isAtomCommandInterrupted(result)) {
      setProblem(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
      );
    }
    return null;
  };

  const find = async () => {
    const url = parseConnectServerAddress(address);
    if (url === null) {
      setProblem(gt`Enter only the server's address, such as ${{ example: "t3.example.com" }}.`);
      return;
    }
    const found = await run(() => findConnectServer(url));
    if (found) setServer(found.value);
  };

  const signIn = async (chosen: ConnectServer) => {
    if (await run(() => signInToConnectServer(chosen))) onClose();
  };

  const chooseAnother = () => {
    attemptRef.current += 1;
    setBusy(false);
    setProblem(null);
    setServer(null);
  };

  const host = server === null ? null : connectServerHost(server);
  const providerHost = server === null ? null : connectServerProviderHost(server);
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Your own T3 Connect server</T>
        </DialogTitle>
        <DialogDescription>
          {host === null ? (
            <T>
              For a server that you or your organization runs. Its machines are reached through it
              and never through T3.
            </T>
          ) : providerHost !== null ? (
            <T>
              This server leaves sign-in to <Var>{providerHost}</Var>. You sign in on its page in
              your browser, and it tells <Var>{host}</Var> who you are. This app never sees your
              password.
            </T>
          ) : isElectron ? (
            <T>
              You sign in on this server's own page in your browser. This app never sees your
              password.
            </T>
          ) : (
            <T>You sign in on this server's own page and come back here.</T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            if (busy) return;
            void (server === null ? find() : signIn(server));
          }}
        >
          {server === null ? (
            <div className="grid gap-1.5">
              <Label htmlFor="connect-server-address">
                <T>Address</T>
              </Label>
              <Input
                id="connect-server-address"
                placeholder="t3.example.com"
                value={address}
                autoFocus
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                onChange={(event) => {
                  setAddress(event.target.value);
                  setProblem(null);
                }}
              />
            </div>
          ) : (
            <div className="rounded-lg border px-3 py-2.5">
              <p className="truncate text-sm font-medium">{host}</p>
              {providerHost === null ? (
                <p dir="auto" className="truncate text-xs text-muted-foreground">
                  {server.name}
                </p>
              ) : (
                <p className="text-xs break-words text-muted-foreground">
                  <T>
                    Sign-in page: <Var>{providerHost}</Var>
                  </T>
                </p>
              )}
            </div>
          )}
        </form>
        {problem ? (
          <p role="alert" className="text-sm text-destructive-foreground">
            {problem}
          </p>
        ) : null}
        {server !== null && busy && isElectron ? (
          <p role="status" className="text-sm text-muted-foreground">
            <T>Finish the sign-in in your browser.</T>
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        {server !== null ? (
          <Button variant="outline" onClick={chooseAnother}>
            <T>Use another address</T>
          </Button>
        ) : connectServerSession ? (
          <Button variant="outline" disabled={busy} onClick={() => void leaveConnectServer()}>
            <T>Stop using your own server</T>
          </Button>
        ) : (
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
        )}
        <Button
          type="submit"
          form={formId}
          disabled={busy || (server === null && address.trim() === "")}
        >
          {server === null ? <T>Continue</T> : <T>Sign in</T>}
        </Button>
      </DialogFooter>
    </>
  );
}

function AccountView({
  session,
  onClose,
}: {
  readonly session: ConnectServerSession;
  readonly onClose: () => void;
}) {
  const account = useConnectServerAccount();
  const signOut = async () => {
    reportAtomCommandResult(await settlePromise(session.signOut), {
      label: "connect server sign-out",
    });
    onClose();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{connectServerHost(session.server)}</DialogTitle>
        {account?.email ? <DialogDescription>{account.email}</DialogDescription> : null}
      </DialogHeader>
      <DialogPanel>
        {/* No page for mobile clients: they are listed for push notifications, which only T3 sends. */}
        <T3ConnectUserProfilePage />
      </DialogPanel>
      <DialogFooter>
        <p className="flex-1 self-center text-xs text-muted-foreground">
          <T>
            Signing out of <Var>{connectServerHost(session.server)}</Var> removes the machines you
            reach through it from this device. They stay on your account.
          </T>
        </p>
        <Button variant="outline" onClick={() => void signOut()}>
          <T>Sign out</T>
        </Button>
      </DialogFooter>
    </>
  );
}
