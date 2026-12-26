import { UserButton, useAuth } from "@clerk/react";
import { T, useMessages } from "gt-react";
import { LogInIcon, RotateCwIcon, ServerIcon } from "lucide-react";

import { connectServerHost } from "@t3tools/client-runtime/relay";
import { useCloudAccount } from "../../cloud/cloudAccount";
import { supportsConnectServers } from "../../cloud/connectServerRecord";
import { connectServerSession } from "../../cloud/connectServerSession";
import { usesClerk } from "../../cloud/publicConfig";
import { openConnectServerDialog } from "../cloud/connectServerDialogStore";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { retryClerkLoad, useClerkLoadFailed } from "./clerkLoadFailure";
import { T3_CONNECT_ACCOUNT_PAGES } from "./T3ConnectAccountPages";
import { useT3ConnectAuthPrompt } from "./useT3ConnectAuthPrompt";

export function T3ConnectSidebarSignIn() {
  if (!usesClerk && !connectServerSession) {
    return supportsConnectServers() ? (
      <SidebarMenu>
        <ConnectServerMenuItem />
      </SidebarMenu>
    ) : null;
  }

  return <ConfiguredT3ConnectSidebarSignIn />;
}

function ConnectServerMenuItem() {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton onClick={() => openConnectServerDialog("sign-in")}>
        <ServerIcon />
        <span>
          <T>Use your own server</T>
        </span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

export function T3ConnectSidebarAvatar() {
  if (connectServerSession) {
    return <ConnectServerSidebarAccount host={connectServerHost(connectServerSession.server)} />;
  }
  return usesClerk ? <ConfiguredT3ConnectSidebarAvatar /> : null;
}

function ConnectServerSidebarAccount({ host }: { readonly host: string }) {
  const { isSignedIn } = useCloudAccount();
  if (!isSignedIn) return null;
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton onClick={() => openConnectServerDialog("account")}>
          <ServerIcon />
          <span>{host}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function ConfiguredT3ConnectSidebarAvatar() {
  const { isLoaded, isSignedIn } = useAuth();
  const m = useMessages();

  if (!isLoaded || !isSignedIn) return null;

  return (
    <UserButton
      appearance={{
        elements: {
          avatarBox: "size-7",
          // Clerk's unlayered trigger reset (padding, radius, background) beats layered utilities.
          userButtonTrigger: "mb-1! rounded-lg! p-1! hover:bg-sidebar-row-hover!",
        },
      }}
    >
      {T3_CONNECT_ACCOUNT_PAGES.map((page) => (
        <UserButton.UserProfilePage
          key={page.url}
          label={m(page.label)}
          labelIcon={page.icon}
          url={page.url}
        >
          {page.content}
        </UserButton.UserProfilePage>
      ))}
    </UserButton>
  );
}

function ConfiguredT3ConnectSidebarSignIn() {
  const { isLoaded, isSignedIn } = useCloudAccount();
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();

  if (loadFailed) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={retryClerkLoad}>
            <RotateCwIcon />
            <span>
              <T>Retry T3 Connect</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }
  if (!isLoaded || isSignedIn) return null;

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton onClick={openAuthPrompt}>
          <LogInIcon />
          <span>
            <T>Sign in to T3 Connect</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
      {supportsConnectServers() && !connectServerSession ? <ConnectServerMenuItem /> : null}
    </SidebarMenu>
  );
}
