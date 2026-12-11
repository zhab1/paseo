import type { PluginClientContext } from "@getpaseo/plugin/client";

type WorkspaceApi = Pick<PluginClientContext["paseo"], "workspaces" | "observeEvents">;
type DirectorySnapshot = Awaited<ReturnType<WorkspaceApi["workspaces"]["list"]>>;
type Workspace = Pick<DirectorySnapshot["entries"][number], "id" | "worktreeSlug">;

const retryDelaysMs = [1_000, 4_000, 16_000];

export function observeWorktreeNames(paseo: WorkspaceApi) {
  const listeners = new Set<() => void>();
  const names = new Map<string, string>();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let stop = () => {};
  let failures = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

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
    if (!signal.aborted) console.warn("Worktree name badge could not read the workspace list.");
  }

  function disconnect() {
    const cleanup = stop;
    stop = () => {};
    cleanup();
  }

  function recover() {
    if (signal.aborted || retryTimer !== undefined) return;
    disconnect();
    const delay = retryDelaysMs[failures++];
    if (delay === undefined) reportFailure();
    else {
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void connect();
      }, delay);
    }
    if (names.size > 0) {
      names.clear();
      publish();
    }
  }

  async function connect() {
    if (signal.aborted) return;
    try {
      if (failures > 0) {
        // An empty event subscription waits for the SDK handshake without requesting any events.
        const host = paseo.observeEvents([], { signal });
        try {
          await host.ready;
        } finally {
          void host.release().catch(reportFailure);
        }
        if (signal.aborted) return;
      }
      // A full directory subscription tracks removals for every row in the snapshot.
      const { subscription } = await paseo.workspaces.list({
        subscribe: {},
        sync: {},
        includeBackground: true,
      });
      if (signal.aborted) {
        await subscription.release();
        return;
      }
      const unsubscribe = subscription.subscribe({
        snapshot(page) {
          failures = 0;
          names.clear();
          for (const workspace of page.entries) apply(workspace);
          publish();
        },
        update(message) {
          if (message.type !== "workspace_update") return;
          const update = message.payload;
          const updated =
            update.kind === "upsert" ? apply(update.workspace) : names.delete(update.id);
          if (updated) publish();
        },
        error: recover,
      });
      stop = () => {
        unsubscribe();
        void subscription.release().catch(reportFailure);
      };
      if (signal.aborted) disconnect();
    } catch {
      recover();
    }
  }

  void connect();

  return {
    get: (workspaceId: string) => names.get(workspaceId),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      lifetime.abort();
      clearTimeout(retryTimer);
      listeners.clear();
      disconnect();
    },
  };
}
