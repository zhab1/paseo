import { expect, test } from "vitest";

import type {
  AgentClient,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import { MockLoadTestAgentSession } from "../agent/providers/mock-load-test-agent.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

type HistoryItem = Extract<AgentStreamEvent, { type: "timeline" }>["item"];

function prompt(messageId: string, text: string): HistoryItem {
  return { type: "user_message", messageId, text };
}

test.each(["reload", "unarchive"])(
  "%s reconciles only the current Codex window and keeps older native progress",
  async (action) => {
    const saved = [prompt("older", "Earlier prompt"), prompt("anchor", "Owned anchor")];
    let replay: HistoryItem[] = [];
    let windowsRead = 0;
    let olderReads = 0;
    let fail = false;
    let available = true;
    class PagedSession extends MockLoadTestAgentSession {
      override readonly provider = "codex";

      constructor(
        config: AgentSessionConfig,
        readonly initialTimeline = saved.map((item) => ({ item })),
      ) {
        super({ config, sessionId: "paged-codex" });
      }

      captureOlderHistoryCursor() {
        return "unvisited";
      }

      async readOlderHistoryPage(): Promise<never> {
        olderReads++;
        throw new Error("Ordinary refresh must not read older native pages");
      }

      async *streamHistoryForReconciliation(): AsyncGenerator<AgentStreamEvent> {
        windowsRead++;
        if (fail) throw new Error("The current native history window is unavailable");
        for (const item of replay) yield { type: "timeline", provider: "codex", item };
      }
    }
    const provider: AgentClient = {
      provider: "codex",
      isAvailable: async () => available,
      capabilities: new PagedSession({ provider: "codex", cwd: process.cwd() }).capabilities,
      fetchCatalog: async () => ({ models: [], modes: [] }),
      createSession: async (config) => new PagedSession(config),
      resumeSession: async (_handle, config) =>
        new PagedSession({ provider: "codex", cwd: process.cwd(), ...config }, []),
    };
    const daemon = await createTestPaseoDaemon({ agentClients: { codex: provider } });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    try {
      await client.connect();
      const agent = await client.createAgent({ provider: "codex", cwd: daemon.workDir });
      const timeline = () => client.fetchAgentTimeline(agent.id, { direction: "tail", limit: 20 });
      const before = await timeline();
      expect(before.entries.map(({ item }) => item)).toEqual(saved);
      expect(before.hasOlder).toBe(true);
      await expect(client.listAgentTimelinePrompts(agent.id)).resolves.toMatchObject({
        epoch: before.epoch,
        prompts: [{ preview: "Earlier prompt" }, { preview: "Owned anchor" }],
      });
      expect(olderReads).toBe(0);
      if (action === "unarchive") await client.archiveAgent(agent.id);

      const addition: HistoryItem[] = [
        prompt("external", "External prompt"),
        { type: "assistant_message", messageId: "reply", text: "External reply" },
      ];
      replay = [saved[1], ...addition];
      await client.refreshAgent(agent.id);
      const after = await timeline();
      expect(after.epoch).toBe(before.epoch);
      expect(after.hasOlder).toBe(true);
      expect(after.entries.map(({ item }) => item)).toEqual([...saved, ...addition]);
      expect((await client.fetchAgent(agent.id))?.agent?.archivedAt).toBeNull();
      expect(windowsRead).toBe(1);
      const { entries, window, startCursor, endCursor, hasOlder } = after;
      const ownedHistory = { entries, window, startCursor, endCursor, hasOlder };

      replay = [prompt("external", "Different prompt"), prompt("unexpected", "Do not append")];
      await expect(client.refreshAgent(agent.id)).resolves.toMatchObject({ historyDiverged: true });
      await expect(timeline()).resolves.toMatchObject(ownedHistory);
      expect(windowsRead).toBe(2);

      const { archivedAt } = await client.archiveAgent(agent.id);
      fail = true;
      await expect(client.refreshAgent(agent.id)).rejects.toThrow("history window is unavailable");
      expect((await client.fetchAgent(agent.id))?.agent?.archivedAt).toBe(archivedAt);
      await expect(timeline()).resolves.toMatchObject(ownedHistory);
      available = false;
      await expect(client.listAgentTimelinePrompts(agent.id)).resolves.toMatchObject({
        epoch: after.epoch,
        prompts: [
          { preview: "Earlier prompt" },
          { preview: "Owned anchor" },
          { preview: "External prompt" },
        ],
      });
      expect(olderReads).toBe(0);
    } finally {
      await client.close();
      await daemon.close();
    }
  },
  30_000,
);
