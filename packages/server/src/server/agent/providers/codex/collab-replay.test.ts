import { describe, expect, test, vi } from "vitest";
import { CodexAppServerAgentSession } from "../codex-app-server-agent.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { createFakeCodexAppServer } from "./test-utils/fake-app-server.js";
import { pagedHistoryRequest } from "./test-utils/paged-history.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";

function collab(tool: string, states: Record<string, string>, id = tool) {
  return {
    type: "collabAgentToolCall",
    id,
    tool,
    status: "completed",
    prompt: tool === "spawnAgent" ? "Reply with a short result." : null,
    receiverThreadIds: Object.keys(states),
    agentsStates: Object.fromEntries(
      Object.entries(states).map(([threadId, status]) => [threadId, { status }]),
    ),
  };
}

interface ChildHistory {
  status?: { type: string };
  turns: { status: string; items?: unknown[] }[];
  historyMode?: "paginated";
  turnProbe?: "supported" | "unsupported";
}

function createReplayAppServer(
  items: unknown[],
  children: Record<string, ChildHistory>,
  beforeMetadata?: (threadId: string) => Promise<void>,
) {
  const history = Object.fromEntries(
    Object.entries({
      ...children,
      parent: { turns: [{ status: "completed", items }] },
    }).map(([id, { turns, ...thread }]) => [
      id,
      { ...thread, turns: turns.map((turn, index) => ({ ...turn, id: `turn-${index}` })) },
    ]),
  );
  const pages = pagedHistoryRequest(async (method, params) => {
    if (method !== "thread/read") throw new Error(`Unexpected history request: ${method}`);
    const { threadId } = params as { threadId: string };
    await beforeMetadata?.(threadId);
    return { thread: history[threadId] ?? { turns: [] } };
  });
  return createFakeCodexAppServer({
    "thread/read": (params) => pages("thread/read", params),
    "thread/items/list": (params) => pages("thread/items/list", params),
    "thread/turns/list": (params) => {
      const { threadId, limit, sortDirection, itemsView } = params as {
        threadId: string;
        limit: number;
        sortDirection: string;
        itemsView: string;
      };
      if (limit === 1 && sortDirection === "desc" && itemsView === "notLoaded") {
        if (children[threadId]?.turnProbe === "unsupported")
          throw new Error("method not supported");
        const latest = history[threadId]?.turns.at(-1);
        const data = latest ? [{ id: latest.id, status: latest.status }] : [];
        return { data, nextCursor: null };
      }
      return pages("thread/turns/list", params);
    },
  });
}

async function replay(
  items: unknown[],
  children: Record<string, ChildHistory> = {},
  afterReplay?: (session: CodexAppServerAgentSession) => Promise<void>,
) {
  const servers: ReturnType<typeof createReplayAppServer>[] = [];
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: process.cwd(), modeId: "full-access" },
    { sessionId: "parent" },
    createTestLogger(),
    async () => {
      const server = createReplayAppServer(items, children);
      servers.push(server);
      return server.child;
    },
    {},
    false,
    false,
    false,
    undefined,
    "history",
  );
  try {
    await session.connect();
    const history = await Array.fromAsync(session.streamHistory());
    for (const [threadId, child] of Object.entries(children)) {
      const requests = servers[0]
        .requests()
        .filter(
          ({ params }) => (params as { threadId?: string } | undefined)?.threadId === threadId,
        );
      if (requests.length === 0) continue;
      expect(requests.filter(({ method }) => method === "thread/read")).toMatchObject([
        { params: { threadId, includeTurns: false } },
      ]);
      const probes = requests.filter(
        ({ method, params }) =>
          method === "thread/turns/list" && (params as { limit: number }).limit === 1,
      );
      expect(probes.length).toBeLessThanOrEqual(1);
      if (child.turnProbe) {
        expect(probes).toMatchObject([
          { params: { threadId, limit: 1, itemsView: "notLoaded", sortDirection: "desc" } },
        ]);
      }
      if (
        child.status?.type !== "active" &&
        child.turnProbe !== "unsupported" &&
        child.turns.length > 0
      ) {
        expect(requests.filter(({ method }) => method === "thread/items/list")).toEqual([]);
      }
    }
    await afterReplay?.(session);
    return history;
  } finally {
    await session.close();
    for (const server of servers) server.assertNoErrors();
  }
}

async function expectDeferredNestedStatus(session: CodexAppServerAgentSession) {
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  expect(await session.getProviderSubagentHistory("first")).toMatchObject([
    { item: { callId: "spawn-nested", status: "canceled" } },
  ]);
  expect(events.filter((event) => event.type === "provider_subagent")).toMatchObject([
    {
      event: { type: "upsert", id: "nested", parentSubagentId: "first", status: "canceled" },
    },
  ]);
}

describe("Codex collaboration history", () => {
  test.each([
    { turn: "completed", expected: "completed" },
    { turn: "failed", expected: "failed" },
    { turn: "interrupted", expected: "canceled" },
  ])(
    "recovers a $turn child even when the parent did not wait or close it",
    async ({ turn, expected }) => {
      const history = await replay(
        [collab("spawnAgent", { first: "pendingInit" }, "spawn-first")],
        {
          first: {
            status: { type: "notLoaded" },
            turns: [{ status: "completed" }, { status: turn }],
          },
        },
      );
      expect(
        history.flatMap((event) =>
          event.type === "provider_subagent" && event.event.type === "upsert"
            ? [event.event.status]
            : [],
        ),
      ).toEqual([expected]);
      expect(
        history.flatMap((event) =>
          event.type === "timeline" && event.item.type === "tool_call" ? [event.item.status] : [],
        ),
      ).toEqual([expected]);
    },
  );

  test("keeps a live child running when the rewound parent only has its earlier wait", async () => {
    const history = await replay(
      [
        collab("spawnAgent", { first: "pendingInit" }, "spawn-first"),
        collab("wait", { first: "completed" }),
      ],
      { first: { status: { type: "active" }, turns: [{ status: "completed" }] } },
    );
    expect(
      history.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "upsert"
          ? [event.event.status]
          : [],
      ),
    ).toEqual(["running"]);
    expect(
      history.flatMap((event) =>
        event.type === "timeline" && event.item.type === "tool_call" ? [event.item.status] : [],
      ),
    ).toEqual(["running"]);
  });

  test("keeps a live completion received while the child history is loading", async () => {
    const reading = Promise.withResolvers<void>();
    const childReply = Promise.withResolvers<void>();
    const appServer = createReplayAppServer(
      [collab("spawnAgent", { first: "pendingInit" }, "spawn-first")],
      { first: { status: { type: "active" }, turns: [] } },
      async (threadId) => {
        if (threadId !== "first") return;
        reading.resolve();
        await childReply.promise;
      },
    );
    const session = new CodexAppServerAgentSession(
      { provider: "codex", cwd: process.cwd(), modeId: "full-access" },
      { sessionId: "parent" },
      createTestLogger(),
      async () => appServer.child,
    );
    const completed = Promise.withResolvers<void>();
    session.subscribe((event) => {
      if (
        event.type === "timeline" &&
        event.item.type === "tool_call" &&
        event.item.callId === "spawn-first" &&
        event.item.status === "completed"
      ) {
        completed.resolve();
      }
    });
    const connecting = session.connect();
    try {
      await reading.promise;
      appServer.completeTurn({ threadId: "first" });
      await completed.promise;
      childReply.resolve();
      await connecting;
      const history = await Array.fromAsync(session.streamHistory());
      expect(
        history
          .flatMap((event) =>
            event.type === "provider_subagent" && event.event.type === "upsert"
              ? [event.event.status]
              : [],
          )
          .at(-1),
      ).toBe("completed");
      expect(history.filter((event) => event.type === "timeline")).toMatchObject([
        { item: { callId: "spawn-first", status: "completed" } },
      ]);
    } finally {
      childReply.resolve();
      await session.close();
      await connecting.catch(() => undefined);
      appServer.assertNoErrors();
    }
  });

  test("does not let an older child turn override an explicit close", async () => {
    const history = await replay(
      [
        collab("spawnAgent", { first: "pendingInit" }, "spawn-first"),
        collab("closeAgent", { first: "running" }),
      ],
      { first: { status: { type: "notLoaded" }, turns: [{ status: "completed" }] } },
    );
    expect(
      history.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "upsert"
          ? [event.event.status]
          : [],
      ),
    ).toEqual(["canceled"]);
  });

  test("reads one turn without items for an unresolved paginated child", async () => {
    const history = await replay(
      [
        collab("spawnAgent", { migrated: "pendingInit" }, "spawn-migrated"),
        collab("spawnAgent", { settled: "pendingInit" }, "spawn-settled"),
        collab("wait", { settled: "completed" }),
        collab("spawnAgent", { unsupported: "pendingInit" }, "spawn-unsupported"),
      ],
      {
        migrated: {
          historyMode: "paginated",
          turns: [{ status: "failed" }],
          turnProbe: "supported",
        },
        settled: { historyMode: "paginated", turns: [{ status: "completed" }] },
        unsupported: { historyMode: "paginated", turns: [], turnProbe: "unsupported" },
      },
    );
    expect(
      history.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "upsert"
          ? [[event.event.id, event.event.status]]
          : [],
      ),
    ).toEqual([
      ["migrated", "failed"],
      ["settled", "completed"],
      ["unsupported", "running"],
    ]);
  });

  test("settles a nested child's own card and descriptor when its deferred parent history opens", async () => {
    const history = await replay(
      [collab("spawnAgent", { first: "pendingInit" }, "spawn-first")],
      {
        first: {
          turns: [
            {
              status: "completed",
              items: [collab("spawnAgent", { nested: "pendingInit" }, "spawn-nested")],
            },
          ],
        },
        nested: { turns: [{ status: "interrupted" }] },
      },
      expectDeferredNestedStatus,
    );
    expect(history.filter((event) => event.type === "provider_subagent")).toMatchObject([
      { event: { type: "upsert", id: "first", status: "completed" } },
    ]);
  });

  test("restores completed children from nullable wait and close results", async () => {
    const history = await replay([
      collab("spawnAgent", { first: "pendingInit" }, "spawn-first"),
      collab("spawnAgent", { second: "pendingInit" }, "spawn-second"),
      collab("wait", { first: "completed" }, "wait-first"),
      collab("wait", { second: "completed" }, "wait-second"),
      collab("closeAgent", { first: "completed" }, "close-first"),
      collab("closeAgent", { second: "completed" }, "close-second"),
    ]);
    expect(
      history.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "upsert"
          ? [{ id: event.event.id, status: event.event.status }]
          : [],
      ),
    ).toEqual([
      { id: "first", status: "completed" },
      { id: "second", status: "completed" },
    ]);
  });

  test.each(["completed", "interrupted", "running"])(
    "keeps follow-up instructions in replay without applying the %s submission snapshot",
    async (submissionStatus) => {
      const history = await replay([
        collab("spawnAgent", { first: "pendingInit" }, "spawn-first"),
        collab("wait", { first: "completed" }),
        { ...collab("sendInput", { first: submissionStatus }), prompt: "Now add tests" },
      ]);
      expect(
        history.flatMap((event) =>
          event.type === "timeline" && event.item.type === "tool_call"
            ? [{ id: event.item.callId, status: event.item.status, detail: event.item.detail }]
            : [],
        ),
      ).toEqual([
        { id: "spawn-first", status: "completed", detail: expect.anything() },
        {
          id: "sendInput",
          status: "completed",
          detail: expect.objectContaining({ description: "Now add tests" }),
        },
      ]);
      expect(
        history.flatMap((event) =>
          event.type === "provider_subagent" && event.event.type === "upsert"
            ? [{ id: event.event.id, status: event.event.status }]
            : [],
        ),
      ).toEqual([{ id: "first", status: "completed" }]);
    },
  );

  test.each([
    ["completed", "closeAgent", "errored", "failed"],
    ["errored", "closeAgent", "completed", "completed"],
    ["completed", "wait", "running", "running"],
    ["completed", "closeAgent", "running", "canceled"],
  ])(
    "replaces the earlier %s outcome after a follow-up and %s result %s",
    async (initialStatus, tool, resultStatus, expected) => {
      const history = await replay([
        collab("spawnAgent", { first: "pendingInit" }, "spawn-first"),
        collab("spawnAgent", { second: "pendingInit" }, "spawn-second"),
        {
          ...collab("wait", { first: initialStatus, second: "completed" }),
          status: initialStatus === "errored" ? "failed" : "completed",
        },
        { ...collab("sendInput", { first: "running" }), prompt: "Do more work" },
        {
          ...collab(tool, { first: resultStatus }),
          status: resultStatus === "errored" ? "failed" : "completed",
        },
      ]);
      expect(
        history.flatMap((event) =>
          event.type === "provider_subagent" && event.event.type === "upsert"
            ? [{ id: event.event.id, status: event.event.status }]
            : [],
        ),
      ).toEqual([
        { id: "first", status: expected },
        { id: "second", status: "completed" },
      ]);
      expect(
        history.flatMap((event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.callId === "spawn-first"
            ? [event.item.status]
            : [],
        ),
      ).toEqual([expected]);
    },
  );

  test("keeps the prior outcome when a follow-up submission fails", async () => {
    const history = await replay([
      collab("spawnAgent", { first: "pendingInit" }, "spawn-first"),
      collab("wait", { first: "completed" }),
      { ...collab("sendInput", { first: "running" }), status: "failed", prompt: "Do more work" },
      collab("wait", { first: "running" }, "stale-wait"),
    ]);
    expect(
      history.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "upsert"
          ? [event.event.status]
          : [],
      ),
    ).toEqual(["completed"]);
  });

  test("settles a close card without a registered spawn", async () => {
    const history = await replay([collab("closeAgent", { external: "running" })]);
    expect(
      history.flatMap((event) =>
        event.type === "timeline" && event.item.type === "tool_call"
          ? [{ id: event.item.callId, status: event.item.status }]
          : [],
      ),
    ).toEqual([{ id: "closeAgent", status: "canceled" }]);
  });

  test.each(["notFound", "errored"])(
    "preserves completion and shows a failed resume reporting %s",
    async (status) => {
      const history = await replay([
        collab("spawnAgent", { first: "pendingInit" }, "spawn-first"),
        collab("wait", { first: "completed" }),
        collab("closeAgent", { first: "completed" }),
        { ...collab("resumeAgent", { first: status }), status: "failed" },
      ]);
      expect(
        history.flatMap((event) =>
          event.type === "provider_subagent" && event.event.type === "upsert"
            ? [event.event.status]
            : [],
        ),
      ).toEqual(["completed"]);
      expect(
        history.flatMap((event) =>
          event.type === "timeline" && event.item.type === "tool_call"
            ? [{ id: event.item.callId, status: event.item.status }]
            : [],
        ),
      ).toEqual([
        { id: "spawn-first", status: "completed" },
        { id: "resumeAgent", status: "failed" },
      ]);
    },
  );

  test("stops counting a child closed while running", async () => {
    const history = await replay([
      collab("spawnAgent", { first: "pendingInit" }, "spawn-first"),
      collab("closeAgent", { first: "running" }),
    ]);
    expect(
      history.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "upsert"
          ? [{ id: event.event.id, status: event.event.status }]
          : [],
      ),
    ).toEqual([{ id: "first", status: "canceled" }]);
  });

  test.each(["wait", "closeAgent"])(
    "restores an errored child as failed after %s",
    async (tool) => {
      const history = await replay([
        collab("spawnAgent", { first: "pendingInit" }, "spawn-first"),
        { ...collab(tool, { first: "errored" }), status: "failed" },
      ]);
      expect(
        history.flatMap((event) =>
          event.type === "provider_subagent" && event.event.type === "upsert"
            ? [{ id: event.event.id, status: event.event.status }]
            : [],
        ),
      ).toEqual([{ id: "first", status: "failed" }]);
      expect(
        history.flatMap((event) =>
          event.type === "timeline" && event.item.type === "tool_call"
            ? [{ id: event.item.callId, status: event.item.status, error: event.item.error }]
            : [],
        ),
      ).toEqual([{ id: "spawn-first", status: "failed", error: { message: "Sub-agent failed" } }]);
    },
  );

  test.each(["wait", "closeAgent"])(
    "settles a live errored child as failed after %s",
    async (tool) => {
      const appServer = createFakeCodexAppServer();
      const session = new CodexAppServerAgentSession(
        { provider: "codex", cwd: process.cwd(), modeId: "full-access" },
        null,
        createTestLogger(),
        async () => appServer.child,
      );
      const statuses = new Map<string, string>();
      const cards = new Map<string, { status: string; error: unknown }>();
      session.subscribe((event) => {
        if (event.type === "provider_subagent" && event.event.type === "upsert") {
          statuses.set(event.event.id, event.event.status);
        }
        if (event.type === "timeline" && event.item.type === "tool_call") {
          cards.set(event.item.callId, { status: event.item.status, error: event.item.error });
        }
      });
      function notify(method: string, item: ReturnType<typeof collab>) {
        appServer.child.stdout.write(
          `${JSON.stringify({ method, params: { threadId: "thread-1", item } })}\n`,
        );
      }
      try {
        const result = session.run("Delegate the work.");
        await appServer.waitForTurnStart();
        notify("item/completed", collab("spawnAgent", { first: "pendingInit" }, "spawn-first"));
        notify("item/started", {
          ...collab(tool, { first: "errored" }),
          status: "inProgress",
          agentsStates: {},
        });
        notify("item/completed", { ...collab(tool, { first: "errored" }), status: "failed" });
        appServer.completeTurn();
        await result;
        expect([...statuses]).toEqual([["first", "failed"]]);
        expect([...cards]).toEqual([
          ["spawn-first", { status: "failed", error: { message: "Sub-agent failed" } }],
        ]);
      } finally {
        await session.close();
        appServer.assertNoErrors();
      }
    },
  );

  test("preserves completion when a close carries an older running snapshot", async () => {
    const history = await replay([
      collab("spawnAgent", { first: "pendingInit" }, "spawn-first"),
      collab("wait", { first: "completed" }),
      collab("closeAgent", { first: "running" }),
    ]);
    expect(
      history.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "upsert"
          ? [{ id: event.event.id, status: event.event.status }]
          : [],
      ),
    ).toEqual([{ id: "first", status: "completed" }]);
  });

  test("replays a real child and its result without adding mailbox wait cards", async () => {
    const history = await replay(
      [
        collab("spawnAgent", { first: "pendingInit" }, "spawn-first"),
        collab("wait", {}, "mailbox-wait-1"),
        collab("wait", {}, "mailbox-wait-2"),
        collab("wait", { first: "completed" }, "wait-first"),
      ],
      {
        first: {
          turns: [
            {
              status: "completed",
              items: [{ type: "agentMessage", id: "first-result", text: "Review complete." }],
            },
          ],
        },
      },
      async (session) => {
        expect(await session.getProviderSubagentHistory("first")).toMatchObject([
          { item: { type: "assistant_message", text: "Review complete." } },
        ]);
      },
    );
    expect(
      history.flatMap((event) =>
        event.type === "timeline" && event.item.type === "tool_call"
          ? [{ id: event.item.callId, status: event.item.status }]
          : [],
      ),
    ).toEqual([{ id: "spawn-first", status: "completed" }]);
  });

  test.each([
    ["shutdown", "canceled"],
    ["notFound", "failed"],
  ])("restores a %s child as %s and preserves its running sibling", async (status, expected) => {
    const history = await replay([
      collab("spawnAgent", { first: "pendingInit" }, "spawn-first"),
      collab("spawnAgent", { second: "pendingInit" }, "spawn-second"),
      collab("closeAgent", { first: status }),
    ]);
    expect(
      history.flatMap((event) =>
        event.type === "provider_subagent" && event.event.type === "upsert"
          ? [{ id: event.event.id, status: event.event.status }]
          : [],
      ),
    ).toEqual([
      { id: "first", status: expected },
      { id: "second", status: "running" },
    ]);
  });

  test("settles a rendered live wait when its completion lists only the finished receiver", async () => {
    const appServer = createFakeCodexAppServer();
    const session = new CodexAppServerAgentSession(
      { provider: "codex", cwd: process.cwd(), modeId: "full-access" },
      null,
      createTestLogger(),
      async () => appServer.child,
    );
    const cards = new Map<string, string>();
    const statuses = new Map<string, string>();
    session.subscribe((event) => {
      if (event.type === "timeline" && event.item.type === "tool_call") {
        cards.set(event.item.callId, event.item.status);
      }
      if (event.type === "provider_subagent" && event.event.type === "upsert") {
        statuses.set(event.event.id, event.event.status);
      }
    });
    function notify(method: string, item: ReturnType<typeof collab>) {
      appServer.child.stdout.write(
        `${JSON.stringify({ method, params: { threadId: "thread-1", item } })}\n`,
      );
    }
    try {
      const result = session.run("Wait for the children.");
      await appServer.waitForTurnStart();
      notify("item/completed", collab("spawnAgent", { first: "pendingInit" }, "spawn-first"));
      const mailboxWait = collab("wait", {}, "mailbox-wait");
      notify("item/started", { ...mailboxWait, status: "inProgress" });
      notify("item/completed", mailboxWait);
      notify("item/started", {
        ...collab("wait", { first: "running", second: "running" }, "mixed-wait"),
        status: "inProgress",
        agentsStates: {},
      });
      await vi.waitFor(() => expect(cards.get("mixed-wait")).toBe("running"));
      notify("item/completed", collab("wait", { first: "completed" }, "mixed-wait"));
      notify("item/completed", collab("wait", { second: "completed" }, "wait-second"));
      appServer.completeTurn();
      await result;
      expect([...statuses]).toEqual([["first", "completed"]]);
      expect([...cards]).toEqual([
        ["spawn-first", "completed"],
        ["mixed-wait", "completed"],
        ["wait-second", "completed"],
      ]);
    } finally {
      await session.close();
      appServer.assertNoErrors();
    }
  });

  test.each(["completed", "interrupted", "running"])(
    "keeps a live follow-up running despite a late %s sendInput snapshot",
    async (submissionStatus) => {
      const appServer = createFakeCodexAppServer();
      const session = new CodexAppServerAgentSession(
        { provider: "codex", cwd: process.cwd(), modeId: "full-access" },
        null,
        createTestLogger(),
        async () => appServer.child,
      );
      const statuses = new Map<string, string>();
      const timelineCards = new Map<string, { status: string; detail: unknown }>();
      let parentMessage = "";
      session.subscribe((event) => {
        if (event.type === "provider_subagent" && event.event.type === "upsert") {
          statuses.set(event.event.id, event.event.status);
        }
        if (event.type === "timeline" && event.item.type === "tool_call") {
          timelineCards.set(event.item.callId, {
            status: event.item.status,
            detail: event.item.detail,
          });
        }
        if (event.type === "timeline" && event.item.type === "assistant_message") {
          parentMessage = event.item.text;
        }
      });
      function complete(tool: string, states: Record<string, string>, id = tool) {
        const item = {
          ...collab(tool, states, id),
          ...(tool === "sendInput" ? { prompt: "Now add tests" } : {}),
        };
        if (tool !== "spawnAgent") {
          appServer.child.stdout.write(
            `${JSON.stringify({
              method: "item/started",
              params: {
                threadId: "thread-1",
                item: { ...item, status: "inProgress", agentsStates: {} },
              },
            })}\n`,
          );
        }
        appServer.child.stdout.write(
          `${JSON.stringify({
            method: "item/completed",
            params: { threadId: "thread-1", item },
          })}\n`,
        );
      }
      try {
        const result = session.run("Delegate the work.");
        await appServer.waitForTurnStart();
        complete("spawnAgent", { first: "pendingInit" }, "spawn-first");
        complete("spawnAgent", { second: "pendingInit" }, "spawn-second");
        complete("wait", { first: "completed", second: "running" });
        await vi.waitFor(() => {
          expect(statuses.get("first")).toBe("completed");
          expect(statuses.get("second")).toBe("running");
        });
        complete("closeAgent", { first: "shutdown" });
        complete("wait", { first: "running" }, "stale-wait");
        appServer.says({ threadId: "thread-1", text: "Still waiting." });
        appServer.completeTurn();
        await result;
        expect(statuses.get("first")).toBe("completed");
        appServer.startsTurn({ threadId: "first", turnId: "follow-up" });
        await vi.waitFor(() => expect(statuses.get("first")).toBe("running"));
        complete("sendInput", { first: submissionStatus });
        appServer.says({ threadId: "thread-1", text: "Follow-up submitted." });
        await vi.waitFor(() => expect(parentMessage).toBe("Follow-up submitted."));
        expect(statuses.get("first")).toBe("running");
        expect([...timelineCards.keys()]).toEqual(["spawn-first", "spawn-second", "sendInput"]);
        expect(timelineCards.get("sendInput")).toEqual({
          status: "completed",
          detail: expect.objectContaining({ description: "Now add tests" }),
        });
        // Only the child's completion settles the follow-up.
        appServer.completeTurn({ threadId: "first" });
        await vi.waitFor(() => expect(statuses.get("first")).toBe("completed"));
      } finally {
        await session.close();
        appServer.assertNoErrors();
      }
    },
  );
});
