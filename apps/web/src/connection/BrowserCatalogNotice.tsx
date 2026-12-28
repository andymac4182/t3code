import { useGT } from "gt-react";
import { useStore } from "zustand";

import { Alert, AlertAction, AlertTitle } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { browserCatalogIssue } from "./browserCatalogIssue";

export function BrowserCatalogNotice() {
  const issue = useStore(browserCatalogIssue);
  const gt = useGT();
  if (issue === null) return null;

  const message = {
    blocked: gt`Close other T3 Code tabs to finish updating your saved connections.`,
    timeout: gt`Close other T3 Code tabs, then reload this tab to open your saved connections.`,
    outdated: gt`This tab is out of date. Reload to use your saved connections.`,
    unavailable: gt`Local storage is unavailable or full. Try again after freeing space or allowing storage.`,
  }[issue];
  return (
    <div className="fixed inset-x-4 top-16 z-[150] mx-auto max-w-lg rounded-xl bg-background shadow-lg">
      <Alert variant="warning" role={issue === "blocked" ? "status" : "alert"}>
        <AlertTitle>{message}</AlertTitle>
        {issue !== "blocked" && (
          <AlertAction>
            <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
              {gt`Reload`}
            </Button>
          </AlertAction>
        )}
      </Alert>
    </div>
  );
}
