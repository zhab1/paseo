import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { selectReferenceProjectedTimelinePage } from "./test-utils/timeline-page-reference.js";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { PerformanceObserver, type PerformanceEntry } from "node:perf_hooks";
import path from "node:path";
import { TimelineCache } from "./timeline-cache.js";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryAgentTimelineStore, PAGED_HISTORY_ORIGIN } from "./agent-timeline-store.js";

describe.each(["memory", "disk"])("timeline store (%s)", (backend) => {
  let cache: TimelineCache | undefined;
  let directory: string | undefined;
  beforeEach(async () => {
    if (backend === "disk") {
      directory = path.join(process.cwd(), ".dev", "timeline-cache-tests", randomUUID());
      cache = await TimelineCache.create(path.join(directory, "timeline.sqlite"));
    }
  });
  afterEach(() => {
    cache?.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
    cache = undefined;
  });
  const createStore = () => new InMemoryAgentTimelineStore(cache);

  it("stops materializing a whole-turn candidate once its item bytes exceed the budget", () => {
    const store = createStore();
    store.initialize("agent-1");
    const marker = "large-body-";
    for (let index = 0; index < 320; index++) {
      store.append(
        "agent-1",
        {
          type: "assistant_message",
          messageId: `entry-${index}`,
          text: marker + "x".repeat(9_000),
        },
        { turnId: "long-turn" },
      );
    }
    const itemBytes = vi.fn((item: AgentTimelineItem) => Buffer.byteLength(JSON.stringify(item)));
    let decoded = 0;
    const parse = JSON.parse;
    const parseSpy = vi.spyOn(JSON, "parse").mockImplementation((value: string) => {
      if (value.includes(marker)) decoded++;
      return parse(value);
    });
    try {
      const request = { limit: 40, wholeTurns: true, pageBudget: { bytes: 200 * 1024, itemBytes } };
      const candidate = store.fetch("agent-1", request);
      expect(candidate.oversizedCandidateCount).toBe(320);
      expect(candidate.rows).toHaveLength(0);
      expect(itemBytes.mock.calls.length).toBeLessThanOrEqual(23);
      if (backend === "disk") expect(decoded).toBe(itemBytes.mock.calls.length);
      const single = store.fetch("agent-1", {
        limit: 1,
        pageBudget: { bytes: 5 * 1024, itemBytes },
      });
      expect(single.rows.map((row) => row.seqStart)).toEqual([320]);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("identifies assistant messages continued from an older page", () => {
    const store = createStore();
    store.initialize("agent-1", { epoch: "epoch-1" });
    store.append("agent-1", { type: "assistant_message", messageId: "message-a", text: "The" });
    store.append("agent-1", { type: "reasoning", text: "interleaved" });
    store.append("agent-1", { type: "assistant_message", messageId: "message-a", text: " brief" });
    store.append("agent-1", { type: "assistant_message", messageId: "message-b", text: "Done" });

    const tail = store.fetch("agent-1", { limit: 2 });
    expect(tail.priorAssistantMessageIds).toEqual(["message-a"]);
    expect(tail.rows.map((row) => row.item)).toEqual([
      { type: "assistant_message", messageId: "message-a", text: " brief" },
      { type: "assistant_message", messageId: "message-b", text: "Done" },
    ]);

    expect(
      store.fetch("agent-1", {
        direction: "before",
        cursor: { epoch: "epoch-1", seq: tail.startSeq ?? 0 },
        limit: 2,
      }).priorAssistantMessageIds,
    ).toEqual([]);
  });

  it("keeps a streaming assistant message whole when a steering prompt is recorded mid-stream", () => {
    const store = createStore();
    store.initialize("agent-1");
    store.append("agent-1", {
      type: "assistant_message",
      text: "with the uncommit",
      messageId: "msg-1",
    });
    store.append("agent-1", { type: "user_message", text: "keep going" });
    store.append("agent-1", {
      type: "assistant_message",
      text: "ted changes.",
      messageId: "msg-1",
    });

    expect(store.getItems("agent-1")).toEqual([
      { type: "assistant_message", text: "with the uncommitted changes.", messageId: "msg-1" },
      { type: "user_message", text: "keep going" },
    ]);
  });

  it("keeps text written after a tool call below it when both share a message id", () => {
    const store = createStore();
    store.initialize("agent-1");
    store.append("agent-1", { type: "assistant_message", text: "Let me check.", messageId: "m1" });
    store.append("agent-1", {
      type: "tool_call",
      callId: "c1",
      name: "shell",
      status: "completed",
      detail: { type: "unknown", input: null, output: null },
      error: null,
    });
    store.append("agent-1", { type: "assistant_message", text: "Found it.", messageId: "m1" });

    expect(store.getItems("agent-1").map((item) => item.type)).toEqual([
      "assistant_message",
      "tool_call",
      "assistant_message",
    ]);
  });

  it("keeps chunks without a message id apart when a user message is recorded between them", () => {
    const store = createStore();
    store.initialize("agent-1");
    store.append("agent-1", { type: "assistant_message", text: "First." });
    store.append("agent-1", { type: "user_message", text: "keep going" });
    store.append("agent-1", { type: "assistant_message", text: "Second." });

    expect(store.getItems("agent-1")).toEqual([
      { type: "assistant_message", text: "First." },
      { type: "user_message", text: "keep going" },
      { type: "assistant_message", text: "Second." },
    ]);
  });

  it("resets stale forward cursors to complete available turns", () => {
    const store = createStore();
    store.initialize("agent", { epoch: "current" });
    for (let index = 0; index < 60; index++)
      store.append(
        "agent",
        {
          type: "tool_call",
          callId: `call-${index}`,
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
        { turnId: "run" },
      );
    const page = store.fetch("agent", {
      direction: "after",
      cursor: { epoch: "old", seq: 10 },
      limit: 40,
      wholeTurns: true,
    });
    expect(page.rows).toHaveLength(60);
    expect(page).toMatchObject({
      reset: true,
      staleCursor: true,
      startSeq: 1,
      endSeq: 60,
      hasOlder: false,
      hasNewer: false,
    });
  });

  it("extends tail and older pages to complete turns without losing cursor progress", () => {
    const store = createStore();
    store.initialize("turns", { epoch: "epoch" });
    for (const turnId of ["first", "second", "third"]) {
      store.append("turns", { type: "user_message", text: turnId }, { turnId });
      for (let i = 0; i < 3; i++) {
        store.append("turns", { type: "reasoning", text: `${turnId}-${i}` }, { turnId });
        store.append(
          "turns",
          { type: "assistant_message", messageId: `${turnId}-${i}`, text: "answer" },
          { turnId },
        );
      }
    }
    const tail = store.fetch("turns", { direction: "tail", limit: 2, wholeTurns: true });
    expect(tail.rows).toHaveLength(7);
    expect(tail.rows.map((row) => row.turnId)).toEqual(Array(7).fill("third"));
    const older = store.fetch("turns", {
      direction: "before",
      cursor: { epoch: tail.epoch, seq: tail.startSeq! },
      limit: 2,
      wholeTurns: true,
    });
    expect(older.rows).toHaveLength(7);
    expect(older.rows.map((row) => row.turnId)).toEqual(Array(7).fill("second"));
    expect(older.endSeq).toBeLessThan(tail.startSeq!);
    expect(older.hasOlder).toBe(true);
  });

  it("expands a middle cursor to the same complete turns on either backend", () => {
    const store = createStore();
    store.initialize("long-turns", { epoch: "epoch" });
    for (let i = 0; i < 125; i++) {
      let turnId = i < 3 ? "short" : "long";
      if (i >= 123) turnId = "latest";
      store.append(
        "long-turns",
        {
          type: "tool_call",
          callId: `tool-${i}`,
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
        { turnId },
      );
    }
    const jump = store.fetch("long-turns", {
      direction: "before",
      cursor: { epoch: "epoch", seq: 70 },
      limit: 40,
      wholeTurns: true,
    });
    expect(jump.rows).toHaveLength(120);
    expect(jump).toMatchObject({ startSeq: 4, endSeq: 123, hasOlder: true, hasNewer: true });
    const nearStart = store.fetch("long-turns", {
      direction: "before",
      cursor: { epoch: "epoch", seq: 10 },
      limit: 40,
      wholeTurns: true,
    });
    expect(nearStart.rows).toHaveLength(123);
    expect(nearStart).toMatchObject({ startSeq: 1, endSeq: 123 });
  });

  it("clamps an overshooting before cursor into the bounded tail window", () => {
    const store = createStore();
    store.initialize("agent-1", {
      epoch: "epoch-1",
      nextSeq: 8,
      rows: [
        {
          seq: 5,
          timestamp: "2026-01-01T00:00:00.000Z",
          item: { type: "assistant_message", text: "five", messageId: "five" },
        },
        {
          seq: 6,
          timestamp: "2026-01-01T00:00:01.000Z",
          item: { type: "assistant_message", text: "six", messageId: "six" },
        },
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });

    const result = store.fetch("agent-1", {
      direction: "before",
      cursor: { epoch: "epoch-1", seq: 100 },
      limit: 2,
    });

    expect(result).toMatchObject({
      epoch: "epoch-1",
      direction: "before",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 5, maxSeq: 7, nextSeq: 8 },
      hasOlder: true,
      hasNewer: false,
      rows: [
        {
          seq: 6,
          timestamp: "2026-01-01T00:00:01.000Z",
          item: { type: "assistant_message", text: "six", messageId: "six" },
        },
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });
  });

  it("returns a bounded reset window when an after cursor is behind retained history", () => {
    const store = createStore();
    store.initialize("agent-1", {
      epoch: "epoch-1",
      nextSeq: 8,
      rows: [
        {
          seq: 5,
          timestamp: "2026-01-01T00:00:00.000Z",
          item: { type: "assistant_message", text: "five", messageId: "five" },
        },
        {
          seq: 6,
          timestamp: "2026-01-01T00:00:01.000Z",
          item: { type: "assistant_message", text: "six", messageId: "six" },
        },
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });

    const result = store.fetch("agent-1", {
      direction: "after",
      cursor: { epoch: "epoch-1", seq: 1 },
      limit: 1,
    });

    expect(result).toMatchObject({
      epoch: "epoch-1",
      direction: "after",
      reset: true,
      staleCursor: false,
      gap: true,
      window: { minSeq: 5, maxSeq: 7, nextSeq: 8 },
      hasOlder: true,
      hasNewer: false,
      rows: [
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });
  });

  describe("projected timeline retention", () => {
    it("retains one full tool state while streaming every source update", () => {
      const store = createStore();
      store.initialize("agent");
      for (let seq = 1; seq <= 2000; seq++) {
        const item = {
          type: "tool_call" as const,
          callId: "child",
          name: "task",
          status: "running" as const,
          error: null,
          detail: { type: "plain_text" as const, label: "Child", text: "x".repeat(seq * 128) },
        };
        expect(store.append("agent", item)).toMatchObject({ seq, item });
      }
      const result = store.fetch("agent", { limit: 0 });
      expect(result.rows).toHaveLength(1);
      expect(JSON.stringify(result.rows).length).toBeLessThan(260_000);
      expect(result.window.maxSeq).toBe(2000);
    });

    it("catches up a mid-message cursor with the complete projected message", () => {
      const store = createStore();
      store.initialize("agent", { epoch: "e" });
      store.append("agent", { type: "assistant_message", messageId: "m", text: "A" });
      store.append("agent", { type: "assistant_message", messageId: "m", text: "B" });
      // Reconnect sends the complete projected message, including the original prefix.
      // Its own anchor preceding the cursor is not an earlier, separate message.
      expect(
        store.fetch("agent", { direction: "after", cursor: { epoch: "e", seq: 1 } })
          .priorAssistantMessageIds,
      ).toEqual([]);
      expect(
        store.fetch("agent", { direction: "after", cursor: { epoch: "e", seq: 1 } }).rows,
      ).toMatchObject([
        {
          item: { text: "AB" },
          seqStart: 1,
          seqEnd: 2,
          sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
        },
      ]);
    });
  });

  describe("projected sequence ownership", () => {
    it("preserves fetched coverage when another source chunk arrives", () => {
      const store = createStore();
      store.initialize("a");
      store.append("a", { type: "assistant_message", text: "A" });
      const before = store.fetch("a");
      store.append("a", { type: "assistant_message", text: "B" });
      expect(before.rows[0]).toMatchObject({
        item: { text: "A" },
        seqEnd: 1,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
      });
      expect(store.fetch("a").rows[0]).toMatchObject({
        item: { text: "AB" },
        seqEnd: 2,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
      });
    });
    it("preserves source positions when seeding a projected history whose last update is an earlier tool", () => {
      const store = createStore();
      store.initialize("a");
      const tool = {
        type: "tool_call" as const,
        callId: "t",
        name: "shell",
        error: null,
        detail: { type: "plain_text" as const, label: "work" },
      };
      store.append("a", { ...tool, status: "running" });
      store.append("a", { type: "assistant_message", text: "Answer" });
      store.append("a", { ...tool, status: "completed" });
      store.initialize("b", { rows: store.getRows("a") });
      expect(store.append("b", { type: "user_message", text: "next" }).seq).toBe(4);
      expect(store.fetch("b").rows).toMatchObject([
        { seqStart: 1 },
        { seqStart: 2 },
        { seqStart: 4 },
      ]);
    });
    it("returns the last projected assistant message without joining different messages", () => {
      const store = createStore();
      store.initialize("a");
      store.append("a", { type: "assistant_message", messageId: "first", text: "First" });
      store.append("a", { type: "assistant_message", messageId: "second", text: "Sec" });
      store.append("a", { type: "assistant_message", messageId: "second", text: "ond" });
      expect(store.getLastAssistantMessage("a")).toBe("Second");
    });
  });

  it("serves a merged assistant message within the item budget", () => {
    const store = createStore();
    store.initialize("agent", { epoch: "e" });
    const chunk = "a".repeat(200 * 1024);
    for (let index = 0; index < 10; index++) {
      store.append("agent", { type: "assistant_message", messageId: "m", text: chunk });
    }
    const [row] = store.fetch("agent", { limit: 1 }).rows;
    expect(row).toMatchObject({ seqStart: 1, seqEnd: 10 });
    expect(row.item).toMatchObject({ type: "assistant_message", messageId: "m" });
    expect(Buffer.byteLength(JSON.stringify(row.item))).toBeLessThanOrEqual(256 * 1024);
    expect(store.getLastAssistantMessage("agent")).toHaveLength(10 * chunk.length);
  });

  it("keeps a tail bounded when older tools complete across the selected window", () => {
    const store = createStore();
    store.initialize("a");
    const tool = (callId: string, status: "running" | "completed") => ({
      type: "tool_call" as const,
      callId,
      name: "shell",
      status,
      error: null,
      detail: { type: "plain_text" as const, label: "work" },
    });
    store.append("a", tool("first", "running"));
    store.append("a", tool("second", "running"));
    store.append("a", { type: "user_message", text: "Continue" });
    store.append("a", tool("first", "completed"));
    store.append("a", { type: "assistant_message", text: "Answer" });
    store.append("a", tool("second", "completed"));
    const tail = store.fetch("a", { limit: 1 });
    expect(tail.rows.map((row) => row.seqStart)).toEqual([5]);
    expect(tail).toMatchObject({ startSeq: 5, endSeq: 6, hasOlder: true, reset: true });
    const older = store.fetch("a", {
      direction: "before",
      cursor: { epoch: tail.epoch, seq: 5 },
      limit: 3,
    });
    expect(older.rows.map((row) => row.seqStart)).toEqual([1, 2, 3]);
    expect(older.rows.slice(0, 2).map((row) => row.item)).toEqual([
      tool("first", "completed"),
      tool("second", "completed"),
    ]);
    expect(older).toMatchObject({ hasOlder: false, reset: false });
  });

  it("preserves source positions when seeding a projected history whose last update is an earlier tool", () => {
    const store = createStore();
    store.initialize("a");
    const tool = {
      type: "tool_call" as const,
      callId: "t",
      name: "shell",
      error: null,
      detail: { type: "plain_text" as const, label: "work" },
    };
    store.append("a", { ...tool, status: "running" });
    store.append("a", { type: "assistant_message", text: "Answer" });
    store.append("a", { ...tool, status: "completed" });
    store.initialize("b", { rows: store.getRows("a") });
    expect(store.getLastItem("b")).toMatchObject({ type: "tool_call", status: "completed" });
    expect(store.getLastAssistantMessage("b")).toBe("Answer");
    expect(store.append("b", { type: "user_message", text: "next" }).seq).toBe(4);
    expect(store.getLastItem("b")).toEqual({ type: "user_message", text: "next" });
    expect(store.fetch("b").rows.map((row) => row.seqStart)).toEqual([1, 2, 4]);
  });

  it("does not download intervening history for one old tool update", () => {
    const store = createStore();
    store.initialize("a");
    const tool = {
      type: "tool_call" as const,
      callId: "old-child",
      name: "task",
      error: null,
      detail: { type: "plain_text" as const, label: "Child" },
    };
    store.append("a", { ...tool, status: "running" });
    for (let i = 0; i < 1000; i++) {
      store.append("a", { type: "assistant_message", messageId: String(i), text: String(i) });
    }
    store.append("a", { ...tool, status: "completed" });
    const tail = store.fetch("a", { limit: 40 });
    expect(tail.rows).toHaveLength(40);
    expect(tail.rows[0].item).toEqual({
      type: "assistant_message",
      messageId: "960",
      text: "960",
    });
    expect(tail).toMatchObject({ startSeq: 962, endSeq: 1002, hasOlder: true, reset: true });
    const catchUp = store.fetch("a", {
      direction: "after",
      cursor: { epoch: tail.epoch, seq: 1001 },
      limit: 40,
    });
    expect(catchUp.rows).toHaveLength(1);
    expect(catchUp.rows[0].item).toEqual({ ...tool, status: "completed" });
    expect(catchUp).toMatchObject({ reset: false, hasNewer: false, endSeq: 1002 });
  });

  it("reconciles older tool activity with a later card beyond the page boundary", () => {
    const store = createStore();
    const tool = {
      type: "tool_call" as const,
      callId: "child",
      name: "Sub-agent",
      status: "completed" as const,
      error: null,
      detail: {
        type: "sub_agent" as const,
        subAgentType: "Child",
        description: "Task",
        log: "",
        actions: [],
      },
    };
    store.initialize("a", { nextSeq: PAGED_HISTORY_ORIGIN });
    store.append("a", { type: "assistant_message", messageId: "middle", text: "middle" });
    const latest = store.append("a", { ...tool, status: "canceled" });
    store.prepend("a", [{ item: tool }]);
    const cards = store
      .fetch("a", { limit: 0 })
      .rows.filter((row) => row.item.type === "tool_call");
    expect(cards).toHaveLength(1);
    expect(cards[0].item).toMatchObject({ callId: "child", status: "canceled" });
    expect(cards[0].seqEnd).toBe(latest.seq);
    expect(cards[0].seqStart).toBeLessThan(PAGED_HISTORY_ORIGIN);
  });

  it("opens the latest page, reads older pages on demand, and keeps live cursors stable", async () => {
    const store = createStore();
    const item = (n: number) => ({
      type: "assistant_message" as const,
      messageId: `m${n}`,
      text: `message ${n}`,
    });
    store.initialize("a", { nextSeq: PAGED_HISTORY_ORIGIN, items: [item(5), item(6)] });
    const older = [
      [item(3), item(4)],
      [item(1), item(2)],
    ];
    let calls = 0;
    const history = {
      hasOlder: () => older.length > 0,
      loadOlder: async () => {
        calls++;
        return older.shift()!.map((entry) => ({ item: entry }));
      },
    };
    const tail = await store.fetchPage("a", { limit: 2 }, history);
    expect(calls).toBe(0);
    expect(tail.hasOlder).toBe(true);
    const live = store.append("a", item(7));
    const middle = await store.fetchPage(
      "a",
      { direction: "before", limit: 2, cursor: { epoch: tail.epoch, seq: tail.startSeq! } },
      history,
    );
    expect(middle.rows.map((r) => r.item)).toEqual([item(3), item(4)]);
    expect(calls).toBe(1);
    const first = await store.fetchPage(
      "a",
      { direction: "before", limit: 2, cursor: { epoch: tail.epoch, seq: middle.startSeq! } },
      history,
    );
    expect(first.rows.map((r) => r.item)).toEqual([item(1), item(2)]);
    expect(first.hasOlder).toBe(false);
    expect(first.startSeq).toBeGreaterThan(0);
    const after = store.fetch("a", {
      direction: "after",
      cursor: { epoch: tail.epoch, seq: tail.endSeq! },
    });
    expect(after.rows.map((r) => r.item)).toEqual([item(7)]);
    expect(after.endSeq).toBe(live.seq);
    expect(store.getItemCount("a")).toBe(7);
  });

  it("does not fill a short projected page by downloading the remaining native history", async () => {
    const store = createStore();
    const item = (text: string) => ({ type: "user_message" as const, text });
    store.initialize("a", { nextSeq: PAGED_HISTORY_ORIGIN, items: [item("latest")] });
    const older = [[item("middle")], [item("oldest")]];
    let calls = 0;
    const history = {
      hasOlder: () => older.length > 0,
      loadOlder: async () => {
        calls++;
        return older.shift()!.map((entry) => ({ item: entry }));
      },
    };
    const tail = await store.fetchPage("a", undefined, history);
    expect(calls).toBe(0);
    expect(tail.rows.map((row) => row.item)).toEqual([item("latest")]);
    expect(tail.hasOlder).toBe(true);
    const middle = await store.fetchPage(
      "a",
      {
        direction: "before",
        cursor: { epoch: tail.epoch, seq: tail.startSeq! },
      },
      history,
    );
    expect(calls).toBe(1);
    expect(middle.rows.map((row) => row.item)).toEqual([item("middle")]);
    expect(middle.hasOlder).toBe(true);
    const all = await store.fetchPage("a", { limit: 0 }, history);
    expect(all.rows.map((row) => row.item)).toEqual([
      item("oldest"),
      item("middle"),
      item("latest"),
    ]);
    expect(all.hasOlder).toBe(false);
  });

  it("merges a message split at the fetched page boundary", () => {
    const store = createStore();
    store.initialize("a", {
      nextSeq: PAGED_HISTORY_ORIGIN,
      items: [{ type: "assistant_message", messageId: "m", text: "newer" }],
    });
    const tail = store.fetch("a");
    store.prepend("a", [{ item: { type: "assistant_message", messageId: "m", text: "older " } }]);
    const merged = store.fetch("a");
    expect(merged.rows).toHaveLength(1);
    expect(merged.rows[0].item).toMatchObject({ text: "older newer" });
    expect(merged.endSeq).toBe(tail.endSeq);
  });

  it("shares an older-page read across concurrent clients without duplicate rows", async () => {
    const store = createStore();
    store.initialize("a", {
      nextSeq: PAGED_HISTORY_ORIGIN,
      items: [{ type: "user_message", text: "latest" }],
    });
    const tail = store.fetch("a");
    let calls = 0;
    let more = true;
    const history = {
      hasOlder: () => more,
      loadOlder: async () => {
        calls++;
        await Promise.resolve();
        more = false;
        return [{ item: { type: "user_message" as const, text: "old" } }];
      },
    };
    const options = {
      direction: "before" as const,
      limit: 1,
      cursor: { epoch: tail.epoch, seq: tail.startSeq! },
    };
    const [a, b] = await Promise.all([
      store.fetchPage("a", options, history),
      store.fetchPage("a", options, history),
    ]);
    expect(a.rows).toEqual(b.rows);
    expect(calls).toBe(1);
    expect(store.getItemCount("a")).toBe(2);
  });

  const metrics = [
    { label: "Model", value: "gpt-5.5" },
    { label: "Cache", value: "82%", tone: "ok" as const },
  ];
  const tool = {
    type: "tool_call" as const,
    callId: "t",
    name: "shell",
    error: null,
    detail: { type: "plain_text" as const, label: "work" },
  };
  function turnMetricsByRow(store: InMemoryAgentTimelineStore, agentId: string) {
    return store.fetch(agentId).rows.map((row) => row.turnMetrics ?? null);
  }

  it("puts a turn's metrics on its last assistant message, where its footer shows", () => {
    const store = createStore();
    store.initialize("a");
    store.append("a", { type: "user_message", text: "go" }, { turnId: "turn-1" });
    store.append("a", { type: "assistant_message", text: "First" }, { turnId: "turn-1" });
    store.append("a", { ...tool, status: "completed" }, { turnId: "turn-1" });
    store.append("a", { type: "assistant_message", text: "Done" }, { turnId: "turn-1" });
    store.append("a", { type: "reasoning", text: "wrap up" }, { turnId: "turn-1" });

    const stamped = store.stampTurnMetrics("a", metrics, { turnId: "turn-1" });

    expect(stamped).toMatchObject({ seq: 4, item: { text: "Done" }, turnMetrics: metrics });
    expect(turnMetricsByRow(store, "a")).toEqual([null, null, null, metrics, null]);
  });

  it("falls back to the turn's last row when it is a tool call and no message was written", () => {
    const store = createStore();
    store.initialize("a");
    store.append("a", { type: "user_message", text: "go" });
    store.append("a", { type: "reasoning", text: "thinking" });
    store.append("a", { ...tool, status: "completed" });

    store.stampTurnMetrics("a", metrics);

    expect(turnMetricsByRow(store, "a")).toEqual([null, null, metrics]);
  });

  it("leaves the previous turn alone when the completed turn has no footer row", () => {
    const store = createStore();
    store.initialize("a");
    store.append("a", { type: "user_message", text: "one" });
    store.append("a", { type: "assistant_message", text: "Answer one" });
    store.append("a", { type: "user_message", text: "two" });
    store.append("a", { type: "reasoning", text: "thinking" });

    expect(store.stampTurnMetrics("a", metrics)).toBeNull();
    expect(turnMetricsByRow(store, "a")).toEqual([null, null, null, null]);
  });

  it("finds the completed turn by id when a newer turn already has rows", () => {
    const store = createStore();
    store.initialize("a");
    store.append("a", { type: "user_message", text: "one" }, { turnId: "turn-1" });
    store.append("a", { type: "assistant_message", text: "Answer one" }, { turnId: "turn-1" });
    store.append("a", { type: "user_message", text: "two" }, { turnId: "turn-2" });
    store.append("a", { type: "assistant_message", text: "Answer two" }, { turnId: "turn-2" });

    store.stampTurnMetrics("a", metrics, { turnId: "turn-1" });

    expect(turnMetricsByRow(store, "a")).toEqual([null, metrics, null, null]);
  });

  it("stamps nothing for a turn that wrote no rows instead of the turn before it", () => {
    const store = createStore();
    store.initialize("a");
    store.append("a", { type: "user_message", text: "one" }, { turnId: "turn-1" });
    store.append("a", { type: "assistant_message", text: "Answer one" }, { turnId: "turn-1" });

    expect(store.stampTurnMetrics("a", metrics, { turnId: "turn-2" })).toBeNull();
    expect(turnMetricsByRow(store, "a")).toEqual([null, null]);
  });

  it("keeps the metrics when a late update lands on the stamped row", () => {
    const store = createStore();
    store.initialize("a");
    store.append("a", { type: "user_message", text: "go" }, { turnId: "turn-1" });
    store.append("a", { ...tool, status: "running" }, { turnId: "turn-1" });
    store.stampTurnMetrics("a", metrics, { turnId: "turn-1" });

    store.append("a", { ...tool, status: "completed" }, { turnId: "turn-1" });

    expect(store.fetch("a").rows[1]).toMatchObject({
      item: { status: "completed" },
      turnMetrics: metrics,
    });
  });

  it("keeps the stats on a message whose chunks the projection merges", () => {
    const store = createStore();
    const at = "2026-11-22T00:00:00.000Z";
    store.initialize("a", {
      rows: [
        { seq: 1, timestamp: at, item: { type: "user_message", text: "go" } },
        { seq: 2, timestamp: at, item: { type: "assistant_message", text: "Do" } },
        {
          seq: 3,
          timestamp: at,
          item: { type: "assistant_message", text: "ne" },
          turnMetrics: metrics,
        },
      ],
    });

    const rows = store.fetch("a").rows;

    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ item: { text: "Done" }, turnMetrics: metrics });
  });

  it("keeps the stats on a steered message whose chunks carry a message id", () => {
    const store = createStore();
    const at = "2026-11-22T00:00:00.000Z";
    store.initialize("a", {
      rows: [
        { seq: 1, timestamp: at, item: { type: "user_message", text: "go" } },
        {
          seq: 2,
          timestamp: at,
          item: { type: "assistant_message", text: "Do", messageId: "m1" },
        },
        {
          seq: 3,
          timestamp: at,
          item: { type: "assistant_message", text: "n", messageId: "m1" },
        },
        { seq: 4, timestamp: at, item: { type: "user_message", text: "keep going" } },
        {
          seq: 5,
          timestamp: at,
          item: { type: "assistant_message", text: "e", messageId: "m1" },
          turnMetrics: metrics,
        },
      ],
    });

    const rows = store.fetch("a").rows;

    expect(rows.map((row) => row.item)).toEqual([
      { type: "user_message", text: "go" },
      { type: "assistant_message", text: "Done", messageId: "m1" },
      { type: "user_message", text: "keep going" },
    ]);
    expect(rows[1]).toMatchObject({ turnMetrics: metrics });
  });

  it("keeps the stats on a tool card whose updates the projection merges", () => {
    const store = createStore();
    const at = "2026-11-22T00:00:00.000Z";
    store.initialize("a", {
      rows: [
        { seq: 1, timestamp: at, item: { type: "user_message", text: "go" } },
        { seq: 2, timestamp: at, item: { ...tool, status: "running" } },
        { seq: 3, timestamp: at, item: { ...tool, status: "completed" }, turnMetrics: metrics },
      ],
    });

    const rows = store.fetch("a").rows;

    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ item: { status: "completed" }, turnMetrics: metrics });
  });

  it("restores stamped rows when a timeline is seeded from stored rows", () => {
    const store = createStore();
    store.initialize("live");
    store.append("live", { type: "user_message", text: "go" });
    store.append("live", { type: "assistant_message", text: "Done" });
    store.stampTurnMetrics("live", metrics);

    store.initialize("projected", { rows: store.getRows("live") });
    store.initialize("canonical", {
      rows: [
        {
          seq: 1,
          timestamp: "2026-11-22T00:00:00.000Z",
          item: { type: "user_message", text: "go" },
        },
        {
          seq: 2,
          timestamp: "2026-11-22T00:00:01.000Z",
          item: { type: "assistant_message", text: "Done" },
          turnMetrics: metrics,
        },
      ],
    });

    expect(turnMetricsByRow(store, "projected")).toEqual([null, metrics]);
    expect(turnMetricsByRow(store, "canonical")).toEqual([null, metrics]);
  });
});

it("recreates an interrupted disposable cache before restoring provider history", async () => {
  const directory = path.join(process.cwd(), ".dev", "timeline-cache-tests", randomUUID());
  const file = path.join(directory, "timeline.sqlite");
  let cache: TimelineCache | undefined;
  try {
    cache = await TimelineCache.create(file);
    const savedHistory = path.join(directory, "native-history.jsonl");
    writeFileSync(savedHistory, "saved provider history");
    const old = new InMemoryAgentTimelineStore(cache);
    old.initialize("a", { items: [{ type: "user_message", text: "previous worker" }] });
    cache.close();
    cache = undefined;
    writeFileSync(file, "interrupted cache write");
    cache = await TimelineCache.create(file);
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
    }
    expect(readFileSync(savedHistory, "utf8")).toBe("saved provider history");
    const restored = new InMemoryAgentTimelineStore(cache);
    restored.initialize("a", { items: [{ type: "user_message", text: "native history" }] });
    expect(restored.fetch("a").rows.map((row) => row.item)).toEqual([
      { type: "user_message", text: "native history" },
    ]);
  } finally {
    cache?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("removes the disposable file when SQLite cannot initialize the cache", async () => {
  const directory = path.join(process.cwd(), ".dev", "timeline-cache-tests", randomUUID());
  const file = path.join(directory, "timeline.sqlite");
  const error = new Error("Could not write the cache schema");
  const execute = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementationOnce(() => {
    throw error;
  });
  try {
    await expect(TimelineCache.create(file)).rejects.toBe(error);
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    execute.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("reads only the candidate window when paging a long cached timeline", async () => {
  const directory = path.join(process.cwd(), ".dev", "timeline-cache-tests", randomUUID());
  const cache = await TimelineCache.create(path.join(directory, "timeline.sqlite"));
  try {
    const store = new InMemoryAgentTimelineStore(cache);
    store.initialize("a", { epoch: "epoch" });
    for (let i = 0; i < 500; i++) store.append("a", { type: "user_message", text: String(i) });
    const prepare = cache.db.prepare.bind(cache.db);
    let largestRead = 0;
    vi.spyOn(cache.db, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      const all = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...args) => {
        const rows = all(...args);
        largestRead = Math.max(largestRead, rows.length);
        return rows;
      });
      return statement;
    });
    for (const direction of ["tail", "before", "after"] as const) {
      const page = store.fetch("a", { direction, limit: 20, cursor: { epoch: "epoch", seq: 480 } });
      expect(page.rows).toHaveLength(20);
    }
    expect(largestRead).toBeLessThanOrEqual(21);
  } finally {
    cache.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  ["tool", 96],
  ["assistant", 96],
  ["child", 96],
  // The manager imports add a large fixed baseline; the retained-history bound is unchanged.
  ["manager", 128],
] as const)(
  "serves all 125 MiB of cached %s history in pages with a %i MiB heap",
  (kind, heapMiB) => {
    const fixture = fileURLToPath(
      new URL("./test-utils/timeline-cache-memory-repro.ts", import.meta.url),
    );
    const result = JSON.parse(
      execFileSync(
        process.execPath,
        [`--max-old-space-size=${heapMiB}`, "--expose-gc", "--import", "tsx", fixture, kind],
        { encoding: "utf8" },
      ),
    );
    const expected = { tool: 2000, assistant: 4000, child: 2001, manager: 2000 }[kind]!;
    expect(result.rows).toBe(expected);
    expect(result.unique).toBe(expected);
    expect(result.retained).toBeLessThan(16 * 1024 * 1024);
  },
  30_000,
);

it.each(["user_message", "assistant_message"] as const)(
  "serves tail 200 from 100,000 retained %s rows without stalling the loop",
  async (type) => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("large");
    for (let index = 0; index < 100_000; index++) {
      store.append(
        "large",
        type === "user_message"
          ? { type, text: String(index) }
          : { type, text: String(index), messageId: String(index % 1000) },
      );
    }
    // Generation and its GC are outside the measured request window.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const gcEntries: PerformanceEntry[] = [];
    const observer = new PerformanceObserver((list) => gcEntries.push(...list.getEntries()));
    observer.observe({ entryTypes: ["gc"] });
    const threadCpuUsage: (previous?: NodeJS.CpuUsage) => NodeJS.CpuUsage = Reflect.get(
      process,
      "threadCpuUsage",
    );
    const switchesBefore = process.resourceUsage().involuntaryContextSwitches;
    const cpuBefore = threadCpuUsage();
    const started = performance.now();
    const probe = new Promise<number>((resolve) =>
      setImmediate(() => resolve(performance.now() - started)),
    );
    let page = store.fetch("large", { limit: 200 });
    for (let repeat = 1; repeat < 8; repeat++) page = store.fetch("large", { limit: 200 });
    const duration = performance.now() - started;
    const cpu = threadCpuUsage(cpuBefore);
    const involuntarySwitches = process.resourceUsage().involuntaryContextSwitches - switchesBefore;
    const loopGap = await probe;
    await new Promise<void>((resolve) => setImmediate(resolve));
    gcEntries.push(...observer.takeRecords());
    observer.disconnect();
    console.info({
      duration,
      loopGap,
      threadCpuMs: (cpu.user + cpu.system) / 1000,
      involuntarySwitches,
      gcMs: gcEntries
        .filter((entry) => entry.startTime >= started && entry.startTime < started + loopGap)
        .reduce((sum, entry) => sum + entry.duration, 0),
    });
    expect(page.rows).toHaveLength(200);
    expect(page.startSeq).toBe(99_801);
    expect(page.endSeq).toBe(100_000);
    // CI runners can pause for scheduling/GC; the local per-request 2 ms gate
    // is measured separately. Eight requests amplify the old full-history work.
    expect(duration).toBeLessThan(50);
    expect(loopGap).toBeLessThan(50);
  },
);

it("includes transitive tool updates in a contiguous projected tail", () => {
  const store = new InMemoryAgentTimelineStore();
  store.initialize("a");
  const tool = (callId: string, status: "running" | "completed") => ({
    type: "tool_call" as const,
    callId,
    name: "shell",
    status,
    error: null,
    detail: { type: "plain_text" as const, label: "work" },
  });
  store.append("a", tool("first", "running"));
  store.append("a", tool("second", "running"));
  store.append("a", { type: "user_message", text: "Continue" });
  store.append("a", tool("first", "completed"));
  store.append("a", { type: "assistant_message", text: "Answer" });
  store.append("a", tool("second", "completed"));
  const tail = store.fetch("a", { limit: 1, wholeTurns: true });
  expect(tail.rows.map((row) => row.seqStart)).toEqual([1, 2, 3, 5]);
  expect(tail).toMatchObject({ startSeq: 1, endSeq: 6, hasOlder: false });
});

async function measureTimelineTail(wholeTurns: boolean) {
  const fixture = fileURLToPath(
    new URL("./test-utils/timeline-responsiveness.ts", import.meta.url),
  );
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ["--expose-gc", "--import", "tsx", fixture, String(wholeTurns)],
    { timeout: 15_000 },
  );
  process.stderr.write(stderr);
  return JSON.parse(stdout) as {
    result: ReturnType<InMemoryAgentTimelineStore["fetch"]>;
    blockingMs: number;
  };
}

it("excludes unrelated test-runner CPU from the timeline fetch budget", async () => {
  let unrelatedWork: ReturnType<typeof setImmediate>;
  const burnCpu = () => {
    const threadCpuUsage: (previous?: NodeJS.CpuUsage) => NodeJS.CpuUsage = Reflect.get(
      process,
      "threadCpuUsage",
    );
    const start = threadCpuUsage();
    let elapsed: NodeJS.CpuUsage;
    do {
      elapsed = threadCpuUsage(start);
    } while (elapsed.user + elapsed.system < 80_000);
    unrelatedWork = setImmediate(burnCpu);
  };
  unrelatedWork = setImmediate(burnCpu);
  try {
    const { result: tail, blockingMs } = await measureTimelineTail(false);
    expect(tail.rows).toHaveLength(200);
    expect(tail.startSeq).toBe(99_801);
    expect(tail.endSeq).toBe(100_000);
    expect(blockingMs).toBeLessThan(50);
  } finally {
    clearImmediate(unrelatedWork);
  }
});

it.each([false, true])(
  "serves tail 200 from 100,000 retained rows without stalling the loop (wholeTurns=%s)",
  async (wholeTurns) => {
    const { result: tail, blockingMs } = await measureTimelineTail(wholeTurns);
    expect(tail.rows).toHaveLength(200);
    expect(tail.startSeq).toBe(99_801);
    expect(tail.endSeq).toBe(100_000);
    expect(blockingMs).toBeLessThan(50);
  },
);

it("matches the previous reprojecting selector on seeded randomized timelines", () => {
  let seed = 0x76aabbcc;
  const random = (bound: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 0x1_0000_0000) * bound);
  };
  for (let scenario = 0; scenario < 100; scenario++) {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("a", { epoch: "e" });
    for (let seq = 1; seq <= 100; seq++) {
      const identity = String(random(8));
      const text = String(seq);
      const items: AgentTimelineItem[] = [
        { type: "user_message", text },
        { type: "assistant_message", text },
        { type: "assistant_message", text, messageId: identity },
        { type: "reasoning", text },
        {
          type: "tool_call",
          callId: identity,
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "plain_text", label: text },
        },
        {
          type: "plugin",
          id: identity,
          pluginId: "test",
          kind: "state",
          version: 1,
          data: { text },
        },
      ];
      store.append("a", items[random(items.length)], { turnId: String(random(3)) });
    }
    // Include rehydration of already-projected rows, with non-monotonic seqEnd.
    store.initialize("b", { rows: store.getRows("a"), epoch: "e" });
    for (const agentId of ["a", "b"]) {
      assertSelectionMatchesReference(store, agentId);
      store.append(agentId, { type: "assistant_message", text: "later" });
      assertSelectionMatchesReference(store, agentId);
    }
  }
});

function assertSelectionMatchesReference(store: InMemoryAgentTimelineStore, agentId: string): void {
  for (const direction of ["tail", "before", "after"] as const) {
    for (const limit of [0, 1, 7, 200]) {
      for (const cursorSeq of [0, 1, 25, 50, 99, 100, 150]) {
        const actual = store.fetch(agentId, {
          direction,
          limit,
          cursor: { epoch: "e", seq: cursorSeq },
        });
        const expected = selectReferenceProjectedTimelinePage({
          rows: store.getRows(agentId),
          bounds: actual.window,
          direction,
          limit,
          cursorSeq,
        });
        expect({
          ...expected,
          reset: expected.reset ?? false,
          entries: undefined,
          rows: expected.entries.map((entry) => Object.assign({ seq: entry.seqEnd }, entry)),
        }).toEqual({
          entries: undefined,
          rows: actual.rows,
          reset: actual.reset,
          startSeq: actual.startSeq,
          endSeq: actual.endSeq,
          hasOlder: actual.hasOlder,
          hasNewer: actual.hasNewer,
        });
      }
    }
  }
}

it("continues a scroll across appends and lifecycle collapse without losing source coverage", () => {
  const store = new InMemoryAgentTimelineStore();
  store.initialize("a", { epoch: "e" });
  const tool: AgentTimelineItem = {
    type: "tool_call",
    callId: "t",
    name: "shell",
    status: "running",
    error: null,
    detail: { type: "plain_text", label: "work" },
  };
  store.append("a", tool);
  for (let seq = 2; seq <= 5; seq++) store.append("a", { type: "user_message", text: String(seq) });
  const first = store.fetch("a", { direction: "after", cursor: { epoch: "e", seq: 0 }, limit: 2 });
  expect(first.endSeq).toBe(2);
  store.append("a", { ...tool, status: "completed" });
  store.append("a", { type: "assistant_message", text: "Done" });
  expect(first.rows[0].item).toMatchObject({ status: "running" });
  const second = store.fetch("a", {
    direction: "after",
    cursor: { epoch: "e", seq: first.endSeq! },
    limit: 2,
  });
  expect(second.rows.map((row) => row.seqStart)).toEqual([3, 4]);
  expect(second.endSeq).toBe(4);
  const third = store.fetch("a", {
    direction: "after",
    cursor: { epoch: "e", seq: second.endSeq! },
    limit: 2,
  });
  expect(third.rows.map((row) => row.seqStart)).toEqual([1, 5]);
  expect(third.rows[0].item).toMatchObject({ status: "completed" });
  expect(third.endSeq).toBe(6);
  const last = store.fetch("a", {
    direction: "after",
    cursor: { epoch: "e", seq: third.endSeq! },
    limit: 2,
  });
  expect(last.rows.map((row) => row.item)).toEqual([{ type: "assistant_message", text: "Done" }]);
  expect(last.endSeq).toBe(7);
  expect(last.hasNewer).toBe(false);
});
