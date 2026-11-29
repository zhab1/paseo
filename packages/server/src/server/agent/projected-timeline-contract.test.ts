import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import pino from "pino";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { createDaemonTestContext } from "../test-utils/daemon-test-context.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createMessageCollector } from "../test-utils/message-collector.js";
import { asInternals } from "../test-utils/class-mocks.js";
import { CodexAppServerAgentSession } from "./providers/codex-app-server-agent.js";
import { createFakeCodexAppServer } from "./providers/codex/test-utils/fake-app-server.js";
import type { AgentClient, AgentStreamEvent } from "./agent-sdk-types.js";
import { PAGED_HISTORY_ORIGIN } from "./agent-timeline-store.js";

test("projects Codex child history and confines old-client degradation to the child transcript", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "paseo-projected-contract-"));
  const app = createFakeCodexAppServer();
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd },
    null,
    pino({ level: "silent" }),
    async () => app.child,
  );
  await session.connect();
  const provider: AgentClient = {
    provider: "codex",
    capabilities: session.capabilities,
    isAvailable: async () => true,
    createSession: async () => session,
    resumeSession: async () => session,
    fetchCatalog: async () => ({ models: [], modes: [] }),
  };
  const ctx = await createDaemonTestContext({
    pluginsEnabled: false,
    relayEnabled: false,
    agentClients: { codex: provider },
  });
  const legacy = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    capabilities: { [CLIENT_CAPS.projectedSubagentTimeline]: false },
  });
  await legacy.connect();
  const messages = createMessageCollector(legacy);
  const observation = legacy.observeEvents(["agent.provider_subagents.update"]);
  const unsubscribe = observation.subscribe({ snapshot() {}, update() {} });
  await observation.ready;
  try {
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Projected contract",
    });
    app.startsTurn({ threadId: "thread-1" });
    app.startsSubAgent({ callId: "spawn-child", threadId: "child-thread", agentPath: "child" });
    for (const delta of ["A", "B", "C"]) {
      app.child.stdout.write(
        JSON.stringify({
          method: "item/agentMessage/delta",
          params: { threadId: "child-thread", itemId: "message-1", delta },
        }) + "\n",
      );
    }
    await expect
      .poll(() => ctx.daemon.daemon.agentManager.listProviderSubagents(agent.id).length)
      .toBe(1);
    await expect
      .poll(
        () =>
          ctx.daemon.daemon.agentManager.fetchProviderSubagentTimeline(agent.id, "child-thread")
            .window.maxSeq,
      )
      .toBe(PAGED_HISTORY_ORIGIN + 2);
    const child = await ctx.client.fetchProviderSubagentTimeline(agent.id, "child-thread", {
      limit: 1,
    });
    expect(child.projection).toBe("projected");
    expect(child.rows).toMatchObject([
      { seqStart: PAGED_HISTORY_ORIGIN, seqEnd: PAGED_HISTORY_ORIGIN + 2, item: { text: "ABC" } },
    ]);
    const catchUp = await ctx.client.fetchProviderSubagentTimeline(agent.id, "child-thread", {
      direction: "after",
      cursor: { epoch: child.epoch, seq: PAGED_HISTORY_ORIGIN },
    });
    expect(catchUp.rows).toMatchObject([{ item: { text: "ABC" } }]);
    const oldChild = await legacy.fetchProviderSubagentTimeline(agent.id, "child-thread");
    expect(oldChild.rows).toMatchObject([{ seq: PAGED_HISTORY_ORIGIN + 2, item: { text: "ABC" } }]);
    expect(oldChild.hasOlder).toBe(false);
    expect(oldChild.hasNewer).toBe(false);
    expect((await legacy.listProviderSubagents(agent.id)).subagents).toHaveLength(1);
    expect(
      messages.messages.some(
        (message) =>
          message.type === "agent.provider_subagents.update" && message.payload.kind === "upsert",
      ),
    ).toBe(true);
    expect(
      messages.messages.some(
        (message) =>
          message.type === "agent.provider_subagents.update" && message.payload.kind === "timeline",
      ),
    ).toBe(false);
    const root = await legacy.fetchAgentTimeline(agent.id, { projection: "canonical", limit: 0 });
    expect(root.error).toBeNull();
    expect(root.projection).toBe("projected");
    expect(root.entries).toHaveLength(1);
    expect((await legacy.buildAgentForkContext(agent.id)).attachment.text).toContain(
      "[Child] child",
    );
    app.assertNoErrors();
  } finally {
    unsubscribe();
    messages.unsubscribe();
    await legacy.close();
    await ctx.cleanup();
    await rm(cwd, { recursive: true, force: true });
  }
}, 30_000);

test.each([
  ["completed", "completed"],
  ["interrupted", "canceled"],
  ["failed", "failed"],
  ["inProgress", "running"],
] as const)(
  "resuming Codex derives child status from its latest %s turn",
  async (turnStatus, status) => {
    const app = createFakeCodexAppServer({
      "thread/turns/list": () => ({ data: [{ id: "turn", status: turnStatus, items: [] }] }),
      "thread/read": (params) => {
        const { threadId } = params as { threadId: string };
        return {
          thread: {
            id: threadId,
            turns: [
              {
                id: "turn",
                status: threadId === "child" ? turnStatus : "completed",
                items:
                  threadId === "root"
                    ? [
                        {
                          type: "collabAgentToolCall",
                          id: "spawn",
                          tool: "spawnAgent",
                          status: "completed",
                          prompt: "Explore the regression",
                          receiverThreadIds: ["child"],
                          agentsStates: { child: { status: "pendingInit", message: null } },
                        },
                      ]
                    : [{ type: "agentMessage", id: "message", text: "Complete child answer" }],
              },
            ],
          },
        };
      },
    });
    const session = new CodexAppServerAgentSession(
      { provider: "codex", cwd: tmpdir() },
      { sessionId: "root" },
      pino({ level: "silent" }),
      async () => app.child,
    );
    try {
      await session.connect();
      const history: AgentStreamEvent[] = [];
      for await (const event of session.streamHistory()) {
        history.push(event);
      }
      const childEvents = history.flatMap((event) =>
        event.type === "provider_subagent" ? [event.event] : [],
      );
      expect(childEvents.findLast((event) => event.type === "upsert")).toMatchObject({
        id: "child",
        status,
      });
      const childItems = [
        ...childEvents.flatMap((event) => (event.type === "timeline" ? [event.item] : [])),
        ...((await session.getProviderSubagentHistory("child")) ?? []).map((entry) => entry.item),
      ];
      expect(childItems).toContainEqual(
        expect.objectContaining({
          type: "assistant_message",
          text: "Complete child answer",
        }),
      );
      expect(
        history.find(
          (event) =>
            event.type === "timeline" &&
            event.item.type === "tool_call" &&
            event.item.callId === "spawn",
        ),
      ).toMatchObject({ item: { status } });
      app.assertNoErrors();
    } finally {
      await session.close();
    }
  },
);

test("opening a saved child through the daemon loads its history once", async () => {
  let childReads = 0;
  const app = createFakeCodexAppServer({
    "thread/turns/list": () => ({ data: [{ id: "saved", status: "completed", items: [] }] }),
    "thread/read": (params) => {
      const root = (params as { threadId: string }).threadId === "root";
      if (!root) childReads++;
      return {
        thread: {
          turns: [
            {
              id: "saved",
              status: "completed",
              items: root
                ? [
                    {
                      type: "subAgentActivity",
                      id: "spawn",
                      kind: "started",
                      agentThreadId: "child",
                      agentPath: "/root/child",
                    },
                  ]
                : [{ type: "agentMessage", id: "old", text: "Saved answer" }],
            },
          ],
        },
      };
    },
  });
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: process.cwd() },
    { sessionId: "root" },
    pino({ level: "silent" }),
    async () => app.child,
  );
  await session.connect();
  const provider: AgentClient = {
    provider: "codex",
    capabilities: session.capabilities,
    isAvailable: async () => true,
    createSession: async () => session,
    resumeSession: async () => session,
    fetchCatalog: async () => ({ models: [], modes: [] }),
  };
  const ctx = await createDaemonTestContext({
    pluginsEnabled: false,
    relayEnabled: false,
    agentClients: { codex: provider },
  });
  try {
    const manager = ctx.daemon.daemon.agentManager;
    const agent = await manager.resumeAgentFromPersistence(
      { provider: "codex", sessionId: "root" },
      { cwd: process.cwd() },
    );
    await manager.hydrateTimelineFromProvider(agent.id);
    expect((await ctx.client.listProviderSubagents(agent.id)).subagents).toHaveLength(1);
    expect(childReads).toBe(0);
    const [first, second] = await Promise.all([
      ctx.client.fetchProviderSubagentTimeline(agent.id, "child"),
      ctx.client.fetchProviderSubagentTimeline(agent.id, "child"),
    ]);
    expect(first.error).toBeNull();
    expect(first.rows).toMatchObject([{ item: { text: "Saved answer" } }]);
    expect(second.rows).toEqual(first.rows);
    expect(childReads).toBe(1);
    app.assertNoErrors();
  } finally {
    await ctx.cleanup();
  }
}, 30_000);

test("older Codex pages restore newly discovered child branches without rereading known siblings", async () => {
  const childReads: string[] = [];
  let older = false;
  const app = createFakeCodexAppServer({
    "thread/read": () => ({ thread: { historyMode: "paginated" } }),
    "thread/list": (params) => ({
      data: (params as { archived?: boolean }).archived
        ? []
        : [
            { id: "known", parentThreadId: "root" },
            { id: "nested", parentThreadId: "older" },
            ...(older
              ? [
                  { id: "new-sibling", parentThreadId: "root" },
                  { id: "late-nested", parentThreadId: "known" },
                ]
              : []),
          ],
      nextCursor: null,
    }),
    "thread/turns/list": (params) => {
      const { threadId } = params as { threadId: string };
      if (threadId !== "root") childReads.push(threadId);
      return { data: [{ id: `${threadId}-turn`, status: "completed" }], nextCursor: null };
    },
    "thread/items/list": (params) => {
      const { cursor, limit } = params as { cursor?: string; limit: number };
      const offset = Number(cursor ?? 0);
      const count = Math.min(limit, 201 - offset);
      const next = offset + count;
      return {
        data: Array.from({ length: count }, (_, i) => {
          const index = offset + i;
          return {
            turnId: "root-turn",
            item:
              index === 200
                ? {
                    type: "subAgentActivity",
                    id: "older-spawn",
                    kind: "started",
                    agentThreadId: "older",
                    agentPath: "/root/older",
                  }
                : { type: "agentMessage", id: `message-${index}`, text: `Message ${index}` },
          };
        }),
        nextCursor: next < 201 ? String(next) : null,
      };
    },
  });
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: process.cwd() },
    { sessionId: "root" },
    pino({ level: "silent" }),
    async () => app.child,
  );
  await session.connect();
  const ctx = await createDaemonTestContext({
    pluginsEnabled: false,
    relayEnabled: false,
    agentClients: {
      codex: {
        provider: "codex",
        capabilities: session.capabilities,
        isAvailable: async () => true,
        createSession: async () => session,
        resumeSession: async () => session,
        fetchCatalog: async () => ({ models: [], modes: [] }),
      },
    },
  });
  try {
    const manager = ctx.daemon.daemon.agentManager;
    const agent = await manager.resumeAgentFromPersistence(
      { provider: "codex", sessionId: "root" },
      { cwd: process.cwd() },
    );
    await manager.hydrateTimelineFromProvider(agent.id);
    expect(childReads.splice(0)).toEqual(["known"]);
    const tail = await ctx.client.fetchAgentTimeline(agent.id, { limit: 200 });
    older = true;
    const page = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "before",
      cursor: { epoch: tail.epoch, seq: tail.window.minSeq },
      limit: 40,
      projection: "projected",
      wholeTurns: true,
    });
    expect(page.entries[0]).toMatchObject({
      item: { type: "tool_call", callId: "codex-subagent:older", status: "completed" },
    });
    expect(page.hasOlder).toBe(false);
    expect(childReads.sort()).toEqual(["late-nested", "nested", "new-sibling", "older"]);
    expect(manager.listProviderSubagents(agent.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "known", status: "completed" }),
        expect.objectContaining({
          id: "nested",
          parentSubagentId: "older",
        }),
        expect.objectContaining({
          id: "late-nested",
          parentSubagentId: "known",
        }),
        expect.objectContaining({ id: "new-sibling", status: "completed" }),
      ]),
    );
    const { subAgentCallsByCallId } = asInternals<{
      subAgentCallsByCallId: Map<string, { parentCallId: string | null }>;
    }>(session);
    expect(subAgentCallsByCallId.get("codex-subagent:nested")?.parentCallId).toBe(
      "codex-subagent:older",
    );
    expect(subAgentCallsByCallId.get("codex-subagent:late-nested")?.parentCallId).toBe(
      "codex-subagent:known",
    );
    app.assertNoErrors();
  } finally {
    await ctx.cleanup();
  }
}, 30_000);

test("retains only the latest cumulative Pi tool progress payload", async () => {
  const { parseToolArgs, parseToolResult, mapToolDetail } =
    await import("./providers/pi/tool-call-mapper.js");
  const { InMemoryAgentTimelineStore } = await import("./agent-timeline-store.js");
  const store = new InMemoryAgentTimelineStore();
  store.initialize("agent");
  const tool = parseToolArgs("custom_progress", {});
  const messages: string[] = [];
  for (let index = 0; index < 20; index++) {
    messages.push(`Update ${index}: ${"x".repeat(2048)}`);
    const result = parseToolResult({
      content: [{ type: "text", text: "running" }],
      details: { results: [{ messages: [...messages] }] },
    });
    store.append("agent", {
      type: "tool_call",
      callId: "same-call",
      name: "custom_progress",
      status: "running",
      error: null,
      detail: mapToolDetail(tool, result),
    });
  }
  const history = store.fetch("agent", { limit: 0 });
  expect(history.rows).toHaveLength(1);
  expect(history.rows[0]).toMatchObject({
    seqStart: 1,
    seqEnd: 20,
    item: { detail: { output: { details: { results: [{ messages }] } } } },
  });
  expect(JSON.stringify(history.rows).length).toBeLessThan(50_000);
});
