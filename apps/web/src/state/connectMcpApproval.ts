import {
  type ConnectMcpApprovalCall,
  createConnectMcpApprovalCommand,
} from "@t3tools/client-runtime/state/connectMcpApproval";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Result from "effect/Result";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { relayEnvironmentDiscovery } from "./relay";

const connectMcpApproval = createConnectMcpApprovalCommand(connectionAtomRuntime);

/** One agent sign-in call to `environmentId`, sent with this account's T3 Connect session. */
export async function runConnectMcpApproval(
  environmentId: EnvironmentId,
  call: ConnectMcpApprovalCall,
) {
  const relayUrl = appAtomRegistry
    .get(relayEnvironmentDiscovery.stateValueAtom)
    .environments.get(environmentId)?.relayUrl;
  const result = await runAtomCommand(
    appAtomRegistry,
    connectMcpApproval,
    {
      environmentId,
      call,
      ...(relayUrl !== undefined ? { relayUrl } : {}),
    },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? Result.succeed(result.value)
    : Result.fail(squashAtomCommandFailure(result));
}
