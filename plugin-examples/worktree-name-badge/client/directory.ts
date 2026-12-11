import type { PluginClientContext } from "@getpaseo/plugin/client";

type WorkspaceDirectory = Pick<PluginClientContext["paseo"]["workspaces"], "list">;
type DirectorySnapshot = Awaited<ReturnType<WorkspaceDirectory["list"]>>;
type Workspace = Pick<DirectorySnapshot["entries"][number], "id" | "worktreeSlug">;

export function observeWorktreeNames(directory: WorkspaceDirectory) {
  const listeners = new Set<() => void>();
  const names = new Map<string, string>();
  let closed = false;
  let stop = () => {};

  function apply(workspace: Workspace) {
    const name = workspace.worktreeSlug;
    if (names.get(workspace.id) === name) return false;
    if (name) names.set(workspace.id, name);
    else names.delete(workspace.id);
    return true;
  }

  function publish() {
    for (const listener of listeners) listener();
  }

  function reportFailure() {
    if (!closed) console.warn("Worktree name badge could not read the workspace list.");
  }

  // A full directory subscription tracks removals for every row in the snapshot.
  void directory.list({ subscribe: {}, sync: {}, includeBackground: true }).then(({ subscription }) => {
    if (closed) return subscription.release();
    const unsubscribe = subscription.subscribe({
      snapshot(page) {
        names.clear();
        for (const workspace of page.entries) apply(workspace);
        publish();
      },
      update(message) {
        if (message.type !== "workspace_update") return;
        const update = message.payload;
        const updated = update.kind === "upsert" ? apply(update.workspace) : names.delete(update.id);
        if (updated) publish();
      },
      error: reportFailure,
    });
    stop = () => {
      unsubscribe();
      void subscription.release().catch(reportFailure);
    };
  }).catch(reportFailure);

  return {
    get: (workspaceId: string) => names.get(workspaceId),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    close() {
      closed = true;
      listeners.clear();
      stop();
    },
  };
}
