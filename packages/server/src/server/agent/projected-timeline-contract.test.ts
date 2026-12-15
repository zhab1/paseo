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
import {
  CodexAppServerAgentClient,
  CodexAppServerAgentSession,
} from "./providers/codex-app-server-agent.js";
import {
  createFakeCodexAppServer,
  createFakeCodexAppServerProcess,
  fakeCodexThreadHistory,
} from "./providers/codex/test-utils/fake-app-server.js";
import type { AgentClient, AgentStreamEvent } from "./agent-sdk-types.js";
import type { AgentTimeline } from "./timeline/index.js";
import type { ProviderSubagentStore } from "./provider-subagents/store.js";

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
      .poll(
        async () => (await ctx.daemon.daemon.agentManager.listProviderSubagents(agent.id)).length,
      )
      .toBe(1);
    await expect
      .poll(
        async () =>
          (
            await ctx.daemon.daemon.agentManager.fetchProviderSubagentTimeline(
              agent.id,
              "child-thread",
            )
          ).window.maxSeq,
      )
      .toBe(3);
    const child = await ctx.client.fetchProviderSubagentTimeline(agent.id, "child-thread", {
      limit: 1,
    });
    expect(child.projection).toBe("projected");
    expect(child.rows).toMatchObject([{ seqStart: 1, seqEnd: 3, item: { text: "ABC" } }]);
    const catchUp = await ctx.client.fetchProviderSubagentTimeline(agent.id, "child-thread", {
      direction: "after",
      cursor: { epoch: child.epoch, seq: 1 },
    });
    expect(catchUp.rows).toMatchObject([{ item: { text: "ABC" } }]);
    const oldChild = await legacy.fetchProviderSubagentTimeline(agent.id, "child-thread");
    expect(oldChild.rows).toMatchObject([{ seq: 3, item: { text: "ABC" } }]);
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

test.each(["attached", "closed"] as const)(
  "older Codex pages restore newly discovered child branches without rereading known siblings when the parent is %s",
  async (parentState) => {
    const childReads: string[] = [];
    let older = false;
    const handlers: Parameters<typeof createFakeCodexAppServer>[0] = {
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
                    { id: "retired", parentThreadId: "root" },
                    { id: "retired-nested", parentThreadId: "retired" },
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
        const { threadId, cursor, limit } = params as {
          threadId: string;
          cursor?: string;
          limit: number;
        };
        if (threadId !== "root") {
          return {
            data: [
              {
                turnId: `${threadId}-turn`,
                item: {
                  type: "agentMessage",
                  id: `${threadId}-answer`,
                  text: "Saved child answer",
                },
              },
            ],
            nextCursor: null,
          };
        }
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
    };
    const apps: ReturnType<typeof createFakeCodexAppServer>[] = [];
    const adapter = new CodexAppServerAgentClient(pino({ level: "silent" }), undefined, {
      appServerProcess: createFakeCodexAppServerProcess(() => {
        const app = createFakeCodexAppServer(handlers);
        apps.push(app);
        return app.child;
      }),
    });
    const ctx = await createDaemonTestContext({
      pluginsEnabled: false,
      relayEnabled: false,
      agentClients: {
        codex: {
          provider: "codex",
          capabilities: adapter.capabilities,
          isAvailable: async () => true,
          createSession: (...args) => adapter.createSession(...args),
          resumeSession: (...args) => adapter.resumeSession(...args),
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
      expect(childReads.splice(0)).toEqual(["known"]);
      const { timeline } = asInternals<{ timeline: AgentTimeline }>(manager);
      const scope = { agentId: agent.id };
      await timeline.recordChild({ ...scope, subagentId: "retired" }, () => ({
        id: "retired",
        parentAgentId: agent.id,
        parentSubagentId: null,
        provider: "codex",
        title: null,
        description: null,
        status: "completed",
        createdAt: "2026-07-12T10:00:00Z",
        updatedAt: "2026-07-12T10:00:00Z",
        toolCallId: "codex-subagent:retired",
        cwd: null,
        subtitle: null,
      }));
      await timeline.ingest(scope, {
        provider: "codex",
        turnId: "retired-turn",
        item: { type: "user_message", messageId: "retired-prompt", text: "Run the retired child" },
      });
      await timeline.ingest(scope, {
        provider: "codex",
        turnId: "retired-turn",
        item: {
          type: "tool_call",
          name: "Sub-agent",
          callId: "codex-subagent:retired",
          metadata: { codexChildSpawn: true },
          detail: {
            type: "sub_agent",
            subAgentType: "worker",
            description: "",
            log: "",
            actions: [],
          },
          status: "completed",
          error: null,
        },
      });
      const rewind = await timeline.beginRewind(scope, "retired-prompt");
      await timeline.recordRewindCut(scope, rewind.id, { kind: "at_target" });
      await expect(timeline.completeRewind(scope, rewind.id)).resolves.toMatchObject({
        retiredChildIds: ["retired"],
      });
      const tail = await ctx.client.fetchAgentTimeline(agent.id, { limit: 200 });
      if (parentState === "closed") await manager.closeAgent(agent.id);
      older = true;
      const request = {
        direction: "before",
        cursor: { epoch: tail.epoch, seq: tail.window.minSeq },
        limit: 40,
        projection: "projected",
        wholeTurns: true,
      } as const;
      const page = await ctx.client.fetchAgentTimeline(agent.id, request);
      expect(page.entries[0]).toMatchObject({
        item: { type: "tool_call", callId: "codex-subagent:older", status: "completed" },
      });
      expect(page.hasOlder).toBe(false);
      expect(childReads.sort()).toEqual(["late-nested", "nested", "new-sibling", "older"]);
      expect(await manager.listProviderSubagents(agent.id)).toEqual(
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
      const retry = await ctx.client.fetchAgentTimeline(agent.id, request);
      expect(retry.entries[0]).toEqual(page.entries[0]);
      expect(retry.startCursor).toEqual(page.startCursor);
      expect(retry.entries.length).toBeLessThan(page.entries.length);
      expect(childReads.sort()).toEqual(["late-nested", "nested", "new-sibling", "older"]);
      if (parentState === "attached") {
        const { subAgentCallsByCallId } = asInternals<{
          subAgentCallsByCallId: Map<string, { parentCallId: string | null }>;
        }>(agent.session);
        expect(subAgentCallsByCallId.get("codex-subagent:nested")?.parentCallId).toBe(
          "codex-subagent:older",
        );
        expect(subAgentCallsByCallId.get("codex-subagent:late-nested")?.parentCallId).toBe(
          "codex-subagent:known",
        );
      } else {
        const child = await ctx.client.fetchProviderSubagentTimeline(agent.id, "older");
        expect(child.error).toBeNull();
        expect(child.rows).toMatchObject([{ item: { text: "Saved child answer" } }]);
        expect(manager.getAgent(agent.id)).toBeNull();
      }
      for (const app of apps) app.assertNoErrors();
    } finally {
      await ctx.cleanup();
    }
  },
  30_000,
);

test("an older legacy spawn binds live child cards and retires both children on rewind", async () => {
  const childThreads = Object.fromEntries(
    ["first", "second", "nested", "retained"].map((id) => [
      id,
      {
        historyMode: "paginated" as const,
        turns: [
          {
            id: `${id}-turn`,
            status: "completed",
            items: [{ type: "agentMessage", id: `${id}-answer`, text: `Answer from ${id}` }],
          },
        ],
      },
    ]),
  );
  const handlers = fakeCodexThreadHistory({
    ...childThreads,
    root: {
      historyMode: "paginated",
      turns: [
        {
          id: "kept-turn",
          items: [
            {
              type: "userMessage",
              id: "keep",
              content: [{ type: "text", text: "Keep earlier context" }],
            },
          ],
        },
        {
          id: "spawn-turn",
          items: [
            {
              type: "userMessage",
              id: "spawn-prompt",
              content: [{ type: "text", text: "Spawn the children" }],
            },
            {
              type: "collabAgentToolCall",
              id: "native-legacy-spawn",
              status: "completed",
              tool: "spawnAgent",
              receiverThreadIds: ["first", "second"],
            },
          ],
        },
        {
          id: "recent-turn",
          items: Array.from({ length: 200 }, (_, index) => ({
            type: "agentMessage",
            id: `recent-${index}`,
            text: `Recent ${index}`,
          })),
        },
      ],
    },
  });
  const apps: ReturnType<typeof createFakeCodexAppServer>[] = [];
  const adapter = new CodexAppServerAgentClient(pino({ level: "silent" }), undefined, {
    appServerProcess: createFakeCodexAppServerProcess(() => {
      const app = createFakeCodexAppServer({
        ...handlers,
        "thread/list": (params) => ({
          data: (params as { archived?: boolean }).archived
            ? []
            : [
                { id: "first", parentThreadId: "root" },
                { id: "second", parentThreadId: "root" },
                { id: "nested", parentThreadId: "first" },
                { id: "retained", parentThreadId: "root" },
              ],
          nextCursor: null,
        }),
      });
      apps.push(app);
      return app.child;
    }),
  });
  const ctx = await createDaemonTestContext({
    pluginsEnabled: false,
    relayEnabled: false,
    agentClients: {
      codex: {
        provider: "codex",
        capabilities: adapter.capabilities,
        isAvailable: async () => true,
        resumeSession: (...args) => adapter.resumeSession(...args),
        createSession: (...args) => adapter.createSession(...args),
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
    const first = await manager.fetchProviderSubagentTimeline(agent.id, "first");
    expect(first.rows).toMatchObject([{ item: { text: "Answer from first" } }]);
    expect(await manager.listProviderSubagents(agent.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "first", toolCallId: "codex-subagent:first" }),
        expect.objectContaining({ id: "second", toolCallId: "codex-subagent:second" }),
      ]),
    );
    const { timeline, providerSubagents } = asInternals<{
      timeline: AgentTimeline;
      providerSubagents: ProviderSubagentStore;
    }>(manager);
    const scope = { agentId: agent.id };
    const childCards = async () =>
      (await timeline.readRows(scope)).filter(
        ({ item }) => item.type === "tool_call" && item.detail.type === "sub_agent",
      );
    apps[0].says({ threadId: "first", itemId: "first-live", text: "Before paging first" });
    apps[0].says({ threadId: "second", itemId: "second-live", text: "Before paging second" });
    await expect
      .poll(childCards)
      .toMatchObject([
        { item: { callId: "codex-subagent:first" } },
        { item: { callId: "codex-subagent:second" } },
      ]);
    const formerCards = await childCards();
    const formerAnchors = formerCards.map((row) => row.seqStart);
    const tail = await ctx.client.fetchAgentTimeline(agent.id, { limit: 200 });
    const older = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "before",
      cursor: { epoch: tail.epoch, seq: tail.window.minSeq },
      limit: 40,
    });
    expect(older.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          item: expect.objectContaining({
            type: "tool_call",
            callId: "native-legacy-spawn",
            metadata: expect.objectContaining({ codexChildSpawn: true }),
          }),
        }),
      ]),
    );
    await providerSubagents.apply(agent.id, "codex", {
      type: "upsert",
      id: "first",
      toolCallId: "codex-subagent:first",
    });
    expect(await manager.listProviderSubagents(agent.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "first", toolCallId: "native-legacy-spawn" }),
        expect.objectContaining({ id: "second", toolCallId: "native-legacy-spawn" }),
        expect.objectContaining({ id: "nested", parentSubagentId: "first" }),
      ]),
    );
    const pending = formerCards[0].item;
    if (pending.type !== "tool_call") throw new Error("Missing the former Codex child card");
    const delivered: Array<{ seq: number; callId: string }> = [];
    const unsubscribe = manager.subscribe((event) => {
      if (
        event.type === "agent_stream" &&
        event.agentId === agent.id &&
        event.event.type === "timeline" &&
        event.event.item.type === "tool_call" &&
        event.seq !== undefined
      ) {
        delivered.push({ seq: event.seq, callId: event.event.item.callId });
      }
    });
    try {
      const committed = await manager.appendTimelineItem(agent.id, pending);
      expect(delivered).toEqual([{ seq: committed.seq, callId: "native-legacy-spawn" }]);
      const fetched = await manager.getTimelineRows(agent.id);
      expect(fetched.find(({ seq }) => seq === committed.seq)?.item).toMatchObject({
        callId: "native-legacy-spawn",
      });
    } finally {
      unsubscribe();
    }

    apps[0].says({ threadId: "first", itemId: "first-later", text: "After paging first" });
    await expect.poll(childCards).toMatchObject([
      {
        item: {
          callId: "native-legacy-spawn",
          detail: { log: expect.stringContaining("After paging first") },
        },
      },
    ]);
    const [card] = await childCards();
    expect(card.seqStart).toBeLessThan(formerAnchors[0]);
    for (const previous of formerAnchors) {
      expect(
        card.sourceSeqRanges.some(
          ({ startSeq, endSeq }) => startSeq <= previous && previous <= endSeq,
        ),
      ).toBe(true);
    }
    const liveFirst = await manager.fetchProviderSubagentTimeline(agent.id, "first");
    expect(liveFirst.rows.slice(0, first.rows.length)).toEqual(first.rows);
    expect(liveFirst.rows.slice(first.rows.length)).toMatchObject([
      { item: { text: "Before paging first" } },
      { item: { text: "After paging first" } },
    ]);
    const rewind = await timeline.beginRewind(scope, "spawn-prompt");
    await timeline.recordRewindCut(scope, rewind.id, { kind: "at_target" });
    const retirement = await timeline.completeRewind(scope, rewind.id);
    expect([...retirement!.retiredChildIds].sort()).toEqual(["first", "nested", "second"]);
    await expect(
      timeline.ingest(scope, { item: formerCards[0].item, provider: "codex" }),
    ).resolves.toEqual({ kind: "dropped" });
    expect(await manager.listProviderSubagents(agent.id)).toMatchObject([{ id: "retained" }]);
    for (const app of apps) app.assertNoErrors();
  } finally {
    await ctx.cleanup();
  }
}, 30_000);

test("retains only the latest cumulative Pi tool progress payload", async () => {
  const { parseToolArgs, parseToolResult, mapToolDetail } =
    await import("./providers/pi/tool-call-mapper.js");
  const { AgentTimeline } = await import("./timeline/index.js");
  const timeline = new AgentTimeline();
  const scope = { agentId: "agent" };
  await timeline.create(scope);
  const tool = parseToolArgs("custom_progress", {});
  const messages: string[] = [];
  for (let index = 0; index < 20; index++) {
    messages.push(`Update ${index}: ${"x".repeat(2048)}`);
    const result = parseToolResult({
      content: [{ type: "text", text: "running" }],
      details: { results: [{ messages: [...messages] }] },
    });
    await timeline.append(scope, [
      {
        item: {
          type: "tool_call",
          callId: "same-call",
          name: "custom_progress",
          status: "running",
          error: null,
          detail: mapToolDetail(tool, result),
        },
      },
    ]);
  }
  const history = await timeline.fetch(scope, { limit: 0 });
  expect(history.rows).toHaveLength(1);
  expect(history.rows[0]).toMatchObject({
    seqStart: 1,
    seqEnd: 20,
    item: { detail: { output: { details: { results: [{ messages }] } } } },
  });
  expect(JSON.stringify(history.rows).length).toBeLessThan(50_000);
});
