import { useSyncExternalStore } from "react";
import type {
  PluginClientContext,
  PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { observeWorktreeNames } from "./client/directory";

export default function contribute(client: PluginClientContext) {
  if (!client.addWorkspaceRowBadgeItem) return () => {};
  const names = observeWorktreeNames(client.paseo.workspaces);

  function WorktreeName({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const name = useSyncExternalStore(names.subscribe, () => names.get(workspaceId));
    return name ? <WorkspaceRowBadge label={name} tone="info" /> : null;
  }

  const remove = client.addWorkspaceRowBadgeItem({
    id: "worktree-name",
    title: "Worktree name",
    icon: "FolderGit2",
    Component: WorktreeName,
  });
  return () => {
    remove();
    names.close();
  };
}
