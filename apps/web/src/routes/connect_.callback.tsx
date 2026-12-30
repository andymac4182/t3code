import { createFileRoute } from "@tanstack/react-router";

import { ConnectServerCallbackSurface } from "../components/cloud/ConnectServerCallbackSurface";

export const Route = createFileRoute("/connect_/callback")({
  component: ConnectServerCallbackSurface,
});
