import type { PluginClientContext } from "@getpaseo/plugin/client";
import { accessDenied } from "./scan.ts";

type Paseo = Pick<PluginClientContext["paseo"], "agents" | "observeEvents">;
type Agent = Pick<
  Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"],
  "id" | "workspaceId" | "archivedAt"
>;

async function openDirectory(paseo: Paseo) {
  const options = { scope: "active" as const, sync: {}, subscribe: {} };
  try {
    return await paseo.agents.list({ ...options, includeBackground: true });
  } catch (error) {
    // Older hosts reject this flag before creating an observation.
    if (
      !(error instanceof Error) ||
      error.message !== "Update the host to use background workspaces."
    ) {
      throw error;
    }
    return paseo.agents.list(options);
  }
}

export function observeAgents(
  paseo: Paseo,
  place: (agentId: string, workspaceId: string | null) => void,
): () => void {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const agents = new Map<string, string>();
  let stop: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;

  function apply(agent: Agent) {
    const workspaceId = agent.archivedAt ? null : (agent.workspaceId ?? null);
    if ((agents.get(agent.id) ?? null) === workspaceId) return;
    place(agent.id, workspaceId);
    if (workspaceId) agents.set(agent.id, workspaceId);
    else agents.delete(agent.id);
  }

  function remove(agentId: string) {
    if (agents.delete(agentId)) place(agentId, null);
  }

  function recover(error: unknown) {
    stop?.();
    stop = undefined;
    if (accessDenied(error)) for (const id of agents.keys()) remove(id);
    if (signal.aborted || retry !== undefined) return;
    const delay = Math.min(30_000, 1_000 * 4 ** Math.min(failures++, 3));
    retry = setTimeout(() => {
      retry = undefined;
      void connect();
    }, delay);
  }

  async function connect() {
    try {
      if (failures) {
        const host = paseo.observeEvents([], { signal });
        try {
          await host.ready;
        } finally {
          await host.release();
        }
      }
      if (signal.aborted) return;
      const { subscription } = await openDirectory(paseo);
      let unsubscribe: (() => void) | undefined;
      const release = () => {
        unsubscribe?.();
        void subscription.release().catch(() => {});
      };
      if (signal.aborted) {
        release();
        return;
      }
      stop = release;
      unsubscribe = subscription.subscribe({
        snapshot({ entries }) {
          if (stop !== release) return;
          failures = 0;
          const known = new Set(entries.map(({ agent }) => agent.id));
          for (const id of agents.keys()) if (!known.has(id)) remove(id);
          for (const { agent } of entries) apply(agent);
        },
        update(message) {
          if (stop !== release || message.type !== "agent_update") return;
          if (message.payload.kind === "remove") remove(message.payload.agentId);
          else apply(message.payload.agent);
        },
        error(error) {
          if (stop === release) recover(error);
        },
      });
      if (stop !== release) unsubscribe();
    } catch (error) {
      recover(error);
    }
  }

  void connect();
  return () => {
    lifetime.abort();
    clearTimeout(retry);
    stop?.();
    stop = undefined;
    for (const id of agents.keys()) remove(id);
  };
}
