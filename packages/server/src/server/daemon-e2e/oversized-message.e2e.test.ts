import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { WebSocket } from "ws";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";

let ctx: DaemonTestContext;
let cwd: string;

beforeEach(async () => {
  ctx = await createDaemonTestContext();
  cwd = mkdtempSync(path.join(tmpdir(), "daemon-e2e-"));
});

afterEach(async () => {
  await ctx.cleanup();
  rmSync(cwd, { recursive: true, force: true });
}, 60000);

describe("a message larger than the daemon accepts", () => {
  const oversizedImage = { data: "A".repeat(101 * 1024 * 1024), mimeType: "image/png" };

  test("fails the creation and keeps the connection up", async () => {
    const statuses: string[] = [];
    const unsubscribe = ctx.client.subscribeConnectionStatus((state) => {
      statuses.push(state.status);
    });

    await expect(
      ctx.client.createAgent({
        provider: "claude",
        cwd,
        title: "Oversized first message",
        initialPrompt: "Describe these screens.",
        images: [oversizedImage],
      }),
    ).rejects.toThrow(/too large/);
    unsubscribe();

    expect(statuses).toEqual(["connected"]);
    expect((await ctx.client.fetchAgents()).entries).toEqual([]);
  }, 30000);

  test("fails the send and keeps the connection up", async () => {
    const agent = await ctx.client.createAgent({ provider: "claude", cwd, title: "Agent" });
    const statuses: string[] = [];
    const unsubscribe = ctx.client.subscribeConnectionStatus((state) => {
      statuses.push(state.status);
    });

    await expect(
      ctx.client.sendMessage(agent.id, "Describe these screens.", { images: [oversizedImage] }),
    ).rejects.toThrow(/too large/);
    unsubscribe();

    expect(statuses).toEqual(["connected"]);
  }, 30000);
});

test("a direct client receives bounded progress while paging a large timeline", async () => {
  const agent = await ctx.client.createAgent({ provider: "claude", cwd, title: "Large timeline" });
  const text = "Timeline entry ".repeat(8 * 1024);
  for (let row = 0; row < 8; row++) {
    await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
      type: "user_message",
      text,
    });
  }

  const receivedMessageSizes: number[] = [];
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    clientId: "timeline-wire-progress",
    clientType: "browser",
    webSocketFactory: (url) => {
      const ws = new WebSocket(url);
      ws.addEventListener("message", (event) => {
        receivedMessageSizes.push(
          typeof event.data === "string" ? Buffer.byteLength(event.data) : event.data.byteLength,
        );
      });
      return ws;
    },
  });

  try {
    await client.connect();
    receivedMessageSizes.length = 0;
    let page = await client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 40,
      wholeTurns: true,
    });
    const entries = [...page.entries];
    for (let requests = 1; page.hasOlder; requests++) {
      expect(requests).toBeLessThan(8);
      expect(receivedMessageSizes.length).toBeGreaterThan(0);
      const before = page.startCursor!;
      page = await client.fetchAgentTimeline(agent.id, {
        direction: "before",
        cursor: before,
        limit: 40,
        wholeTurns: true,
      });
      expect(page.endCursor?.seq).toBe(before.seq - 1);
      entries.unshift(...page.entries);
    }
    expect(entries.map(({ seqStart }) => seqStart)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const { item } of entries) {
      expect(item.type === "user_message" && item.text === text).toBe(true);
    }
    // The client observes liveness once it receives a complete WebSocket message.
    expect(Math.max(...receivedMessageSizes)).toBeLessThanOrEqual(200 * 1024);
  } finally {
    await client.close();
  }
});
