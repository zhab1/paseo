import assert from "node:assert/strict";
import * as buffer from "node:buffer";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readPrompts } from "./client/scan.ts";

// Node's direct TypeScript runner needs file extensions. The plugin compiler
// and the repository examples typecheck use bundler resolution.
const directoryUrl = new URL("./client/directory.ts", import.meta.url).href;
const historyUrl = new URL("./client/history.ts", import.meta.url).href;
const resolution = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./scan" && [directoryUrl, historyUrl].includes(context.parentURL))
      return nextResolve("./scan.ts", context);
    return nextResolve(specifier, context);
  },
});
const [{ observeAgents }, { History }] = await Promise.all([
  import(directoryUrl),
  import(historyUrl),
]);
resolution.deregister();

const packages =
  process.env.PASEO_TEST_PACKAGES ?? fileURLToPath(new URL("../../packages/", import.meta.url));
const compiler = pathToFileURL(
  join(packages, "server/dist/server/server/plugins/compiler-build.js"),
);
const { compileDirectoryPlugin } = await import(compiler.href);
const limiter = pathToFileURL(
  join(packages, "server/dist/server/server/agent/agent-timeline-content.js"),
);
const { limitAgentTimelineItemContent } = await import(limiter.href);
const root = fileURLToPath(new URL("./", import.meta.url));
const { clientBundle, serverBundle } = await compileDirectoryPlugin(root, "0.18.1");
assert.ok(typeof clientBundle === "string" && clientBundle.length > 0, "client bundle missing");
assert.equal(serverBundle, null);

function promptReader(timelines) {
  return ({ agentId, ...position }) => {
    const refetch = timelines.get(agentId);
    assert.ok(refetch, "unexpected chat");
    return readPrompts(agentId, { refetch }, position);
  };
}

function row(seq, text, type = "user_message") {
  return { seqEnd: seq, item: { type, text }, timestamp: "2001-02-03T04:05:06Z" };
}

function page(agentId, entries, cursors = {}) {
  return {
    agentId,
    entries,
    epoch: "epoch-1",
    error: null,
    window: { maxSeq: 90 },
    startCursor: null,
    endCursor: null,
    hasOlder: false,
    hasNewer: false,
    ...cursors,
  };
}

test("the built example returns exact sent text for the requested chat and crosses tool-only pages", async () => {
  const cursor = { epoch: "epoch-1", seq: 42 };
  const calls = [];
  const prompt = "  Send exactly this.\n\n";
  const read = promptReader(
    new Map([
      [
        "separate-chat",
        async ({ direction }) => {
          calls.push(["separate-chat", direction]);
          return page("separate-chat", [row(3, "Only in the other chat")]);
        },
      ],
      [
        "requested-chat",
        async (input) => {
          calls.push(["requested-chat", input.direction]);
          if (input.direction === "tail")
            return page("requested-chat", [row(75, "Tool result", "tool_call")], {
              startCursor: cursor,
              endCursor: { epoch: "epoch-1", seq: 90 },
              hasOlder: true,
            });
          assert.deepEqual(input.cursor, cursor);
          return page("requested-chat", [
            row(1, "Assistant response", "assistant_message"),
            row(2, "   "),
            row(3, prompt),
          ]);
        },
      ],
    ]),
  );
  const selected = await read({ agentId: "requested-chat", direction: "tail" });
  assert.deepEqual(selected.rows, [
    { seq: 3, text: prompt, timestamp: "2001-02-03T04:05:06Z", complete: true },
  ]);
  assert.deepEqual(selected.endCursor, { epoch: "epoch-1", seq: 90 });
  assert.equal(selected.hasOlder, false);
  const separate = await read({ agentId: "separate-chat", direction: "tail" });
  assert.deepEqual(
    separate.rows.map(({ text }) => text),
    ["Only in the other chat"],
  );
  assert.deepEqual(calls, [
    ["requested-chat", "tail"],
    ["requested-chat", "before"],
    ["separate-chat", "tail"],
  ]);
});

test("the client scan rejects wrong-chat payloads and distinguishes stale epochs and same-epoch resets", async () => {
  const cursor = { epoch: "epoch-1", seq: 42 };
  const read = promptReader(
    new Map([
      ["wrong", async () => page("unrelated-chat", [row(7, "Foreign")])],
      ["stale", async () => page("stale", [row(7, "Discard")], { epoch: "epoch-2" })],
      ["rewound", async () => page("rewound", [row(7, "Discard")], { reset: true })],
      ["non-moving", async () => page("non-moving", [], { startCursor: cursor, hasOlder: true })],
    ]),
  );
  await assert.rejects(read({ agentId: "wrong", direction: "tail" }));
  await assert.rejects(read({ agentId: "non-moving", direction: "before", cursor }));
  for (const [agentId, epoch] of [
    ["stale", "epoch-2"],
    ["rewound", "epoch-1"],
  ]) {
    const result = await read({ agentId, direction: "after", cursor });
    assert.deepEqual(result, {
      epoch,
      reset: true,
      rows: [],
      startCursor: null,
      endCursor: null,
      hasOlder: false,
      hasNewer: false,
    });
  }
});

test("the active directory reconciles an uncapped snapshot and releases placements on denial", async () => {
  let listener,
    releaseCount = 0;
  const live = new Map();
  const stop = observeAgents(
    {
      agents: {
        async list(options) {
          assert.deepEqual(options, {
            scope: "active",
            sync: {},
            subscribe: {},
            includeBackground: true,
          });
          return {
            subscription: {
              subscribe(callback) {
                listener = callback;
                return () => {};
              },
              async release() {
                releaseCount++;
              },
            },
          };
        },
      },
    },
    (agentId, workspaceId) => {
      if (workspaceId === null) live.delete(agentId);
      else live.set(agentId, workspaceId);
    },
  );
  await new Promise((resolve) => setImmediate(resolve));
  const entries = Array.from({ length: 600 }, (_, index) => ({
    agent: { id: "agent-" + index, workspaceId: "workspace-" + index },
  }));
  entries.push({
    agent: { id: "background-chat", workspaceId: "background-workspace", background: true },
  });
  listener.snapshot({ entries });
  assert.equal(live.size, 601);
  assert.equal(live.get("background-chat"), "background-workspace");
  const agent = { id: "agent-599", workspaceId: "moved-workspace" };
  listener.snapshot({ entries: [{ agent }] });
  assert.deepEqual([...live], [["agent-599", "moved-workspace"]]);
  listener.update({ type: "agent_update", payload: { kind: "remove", agentId: "agent-599" } });
  assert.deepEqual([...live], []);
  listener.update({ type: "agent_update", payload: { kind: "upsert", agent } });
  assert.deepEqual([...live], [["agent-599", "moved-workspace"]]);
  listener.error(Object.assign(new Error("Synthetic directory denial"), { code: "access_denied" }));
  assert.equal(live.size, 0);
  stop();
  assert.equal(releaseCount, 1);
  assert.equal(live.size, 0);
});

test("the directory still registers foreground agents on a host without background support", async () => {
  const requests = [];
  const placements = [];
  const stop = observeAgents(
    {
      agents: {
        async list(options) {
          requests.push(options);
          if (options.includeBackground)
            throw new Error("Update the host to use background workspaces.");
          return {
            subscription: {
              subscribe(listener) {
                listener.snapshot({
                  entries: [{ agent: { id: "foreground", workspaceId: "default" } }],
                });
                return () => {};
              },
              async release() {},
            },
          };
        },
      },
    },
    (agentId, workspaceId) => placements.push([agentId, workspaceId]),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, [
    { scope: "active", subscribe: {}, sync: {}, includeBackground: true },
    { scope: "active", subscribe: {}, sync: {} },
  ]);
  assert.deepEqual(placements, [["foreground", "default"]]);
  stop();
});

const echoClientId = "synthetic-provider-client-1";

test("the client scan keeps the host's shortened text and data URLs incomplete", async () => {
  const large = "paste ".repeat(70_000);
  const dataUrl = "data:application/octet-stream;base64," + "A".repeat(420_000);
  const nearBudgetDataUrl = dataUrl.slice(0, 256 * 1024 - 43);
  // The long data URL in the ID also consumes the original budget, even
  // though the projected ID is only a marker. The text loses just 40 units.
  const sharedBudgetText = "x".repeat(122_857);
  const texts = [large, dataUrl, nearBudgetDataUrl, sharedBudgetText, sharedBudgetText];
  const entries = texts.map((text, index) => {
    const entry = row(index + 1, text);
    if (text === sharedBudgetText) entry.item.messageId = dataUrl;
    if (index === 4) entry.item.clientMessageId = echoClientId;
    entry.item = limitAgentTimelineItemContent(entry.item);
    assert.notEqual(entry.item.text, text);
    // Orphan provider echoes adopt the client ID after the first limiter pass.
    if (index === 4) entry.item.messageId = entry.item.clientMessageId;
    return entry;
  });
  assert.equal(entries[2].item.text, "…[truncated 256.0 KB]");
  assert.ok(entries[3].item.text.endsWith("…[truncated 40 B]"));
  const read = promptReader(new Map([["limited", async () => page("limited", entries)]]));
  const response = await read({ agentId: "limited", direction: "tail" });
  assert.deepEqual(
    response.rows.map(({ complete }) => complete),
    [false, false, false, false, false],
  );
  assert.deepEqual(
    response.rows.map(({ text }) => text),
    entries.map(({ item }) => item.text),
  );
});

test("the client scan keeps a complete screenshot prompt copyable and marks real truncation", async () => {
  const images = [
    {
      id: "img",
      fileName: "screen.png",
      mimeType: "image/png",
      size: 1024,
      path: "uploads/screen.png",
    },
  ];
  const literal = "x".repeat(245_680) + "…[truncated 40 B]";
  const oversized = "x".repeat(300_000);
  const entries = [literal, oversized].map((text, index) => {
    const entry = row(index + 1, text);
    entry.item = limitAgentTimelineItemContent({ ...entry.item, images });
    return entry;
  });
  assert.equal(entries[0].item.text, literal);
  assert.notEqual(entries[1].item.text, oversized);
  const read = promptReader(new Map([["screenshots", async () => page("screenshots", entries)]]));
  const { rows } = await read({ agentId: "screenshots", direction: "tail" });
  assert.equal(rows[0].text, literal);
  assert.deepEqual(
    rows.map(({ complete }) => complete),
    [true, false],
  );
});

test("the client scan preserves literal markers the host could not generate for an ordinary prompt", async () => {
  const prefix = "x".repeat(1024);
  const nearSharedCap = "x".repeat(122_780);
  const largePrefix = "x".repeat(200_000);
  const nearCap = "x".repeat(245_684);
  const beyondCap = "x".repeat(250_000);
  const maxMb = Number((buffer.constants.MAX_STRING_LENGTH / (1024 * 1024)).toFixed(1));
  const cases = [
    ["terminal: ", "40 B", true],
    ["", "40 B", true],
    [prefix, "40 B", true],
    [prefix, "195.0 KB", true],
    [prefix, "100.0 MB", true],
    [nearSharedCap, "40 B", true],
    [largePrefix, "512.0 MB", true],
    [
      largePrefix,
      ((buffer.constants.MAX_STRING_LENGTH - largePrefix.length) / (1024 * 1024)).toFixed(1) +
        " MB",
      false,
    ],
    [nearCap, "40 B", true],
    [nearCap, "15.8 KB", true],
    [nearCap, "16.1 KB", false],
    [beyondCap, "40.0 KB", true],
    [prefix, "0 B", true],
    [prefix, "1.0 B", true],
    [prefix, "1024 B", true],
    ["", "01.0 KB", true],
    ["", "1 KB", true],
    ["", "0.9 KB", true],
    ["", "1024.1 KB", true],
    ["", "1.0 KB", true],
    ["", "255.8 KB", true],
    ["", "256.0 KB", false],
    ["", "1024.0 KB", false],
    ["", "0.9 MB", true],
    ["", (maxMb + 0.1).toFixed(1) + " MB", true],
    ["", "1.0 MB", false],
  ];
  const entries = cases.map(([before, size], index) => {
    const entry = row(index + 1, `${before}…[truncated ${size}]`);
    if (before === nearSharedCap || before === largePrefix) {
      entry.item.messageId = echoClientId;
      entry.item.clientMessageId = echoClientId;
    } else if (before === prefix || before === nearCap) {
      entry.item.messageId = before === nearCap ? "client" : "provider";
      entry.item.clientMessageId = "client";
    }
    assert.equal(limitAgentTimelineItemContent(entry.item), entry.item);
    return entry;
  });
  const read = promptReader(new Map([["ranges", async () => page("ranges", entries)]]));
  const response = await read({ agentId: "ranges", direction: "tail" });
  assert.deepEqual(
    response.rows.map(({ complete }) => complete),
    cases.map(([, , complete]) => complete),
  );
  assert.deepEqual(
    response.rows.map(({ text }) => text),
    entries.map(({ item }) => item.text),
  );
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

function historyFixture(initialEntries, afterPage, pageSize = 100) {
  let latest = initialEntries;
  let epoch = "timeline";
  let listen;
  let nextReady;
  let nextReadError;
  let gate;
  const calls = [];
  let subscriptionCount = 0;
  const id = "history";
  async function interceptRead() {
    const pending = gate;
    gate = undefined;
    if (pending) await pending;
    if (nextReadError) {
      const error = nextReadError;
      nextReadError = undefined;
      throw error;
    }
  }
  const timeline = {
    async refetch({ direction, cursor, limit }) {
      calls.push(direction);
      const source = latest;
      const currentEpoch = epoch;
      await interceptRead();
      let candidates = source;
      if (direction === "before") candidates = source.filter((entry) => entry.seqEnd < cursor.seq);
      if (direction === "after") candidates = source.filter((entry) => entry.seqEnd > cursor.seq);
      const count = Math.min(limit, pageSize);
      const entries = direction === "after" ? candidates.slice(0, count) : candidates.slice(-count);
      const maxSeq = source.at(-1)?.seqEnd ?? 0;
      const toCursor = (entry) => (entry ? { epoch: currentEpoch, seq: entry.seqEnd } : null);
      const response = page(id, entries, {
        epoch: currentEpoch,
        window: { maxSeq },
        staleCursor: Boolean(cursor && cursor.epoch !== currentEpoch),
        startCursor: toCursor(entries[0]),
        endCursor: toCursor(direction === "tail" ? source.at(-1) : entries.at(-1)),
        hasOlder: direction !== "after" && candidates.length > entries.length,
        hasNewer: direction === "after" && candidates.length > entries.length,
      });
      afterPage?.(direction);
      return response;
    },
    subscribe(callback) {
      subscriptionCount++;
      listen = callback;
      const ready = nextReady?.() ?? Promise.resolve();
      nextReady = undefined;
      return Object.assign(
        () => {
          if (listen === callback) listen = undefined;
        },
        { ready },
      );
    },
  };
  const history = new History(id, timeline);
  return {
    history,
    calls,
    read: (position) => readPrompts(id, timeline, position),
    setRows(rows, nextEpoch = epoch) {
      latest = rows;
      epoch = nextEpoch;
    },
    emit(event) {
      listen({ agentId: id, event: typeof event === "string" ? { type: event } : event });
    },
    rejectNextReady() {
      nextReady = () => Promise.reject(new Error("Synthetic connection loss"));
    },
    holdNextReady() {
      const { promise, reject } = Promise.withResolvers();
      nextReady = () => promise;
      return reject;
    },
    get subscriptionCount() {
      return subscriptionCount;
    },
    get observing() {
      return listen !== undefined;
    },
    failNextRead(error = new Error("Synthetic history request failure")) {
      nextReadError = error;
    },
    holdNextRead() {
      const { promise, resolve, reject } = Promise.withResolvers();
      gate = promise;
      return { resolve, reject: () => reject(new Error("Stale history request")) };
    },
    dispose() {
      history.dispose();
    },
  };
}

for (const { budget, toolPages, pages, elapsedPerPage } of [
  { budget: "twelve-page", toolPages: 14, pages: 12, elapsedPerPage: 0 },
  { budget: "1,800 ms", toolPages: 4, pages: 2, elapsedPerPage: 900 },
  { budget: "after a page used all but 4 ms", toolPages: 4, pages: 2, elapsedPerPage: 1796 },
]) {
  test(`the client scan stops a tool-only scan at its ${budget} budget and returns a usable cursor`, async (t) => {
    const sent = row(1, "Before the tool output");
    const entries = [
      sent,
      ...Array.from({ length: toolPages * 100 }, (_, index) =>
        row(index + 2, "Tool output", "tool_call"),
      ),
    ];
    let now = 0;
    let advance = elapsedPerPage;
    t.mock.method(performance, "now", () => now);
    const fixture = historyFixture(entries, () => {
      now += advance;
    });
    t.after(fixture.dispose);
    const batch = await fixture.read({ direction: "tail" });
    assert.deepEqual(fixture.calls, ["tail", ...Array(pages - 1).fill("before")]);
    assert.deepEqual(batch.rows, []);
    assert.equal(batch.timedOut, undefined);
    assert.equal(batch.hasOlder, true);
    assert.equal(batch.startCursor.seq, entries.length - pages * 100 + 1);
    assert.equal(batch.endCursor.seq, entries.length);

    advance = 0;
    const continued = await fixture.read({ direction: "before", cursor: batch.startCursor });
    assert.equal(continued.hasOlder, false);
    assert.deepEqual(
      continued.rows.map(({ seq, text }) => [seq, text]),
      [[sent.seqEnd, sent.item.text]],
    );
  });
}

test("the client scan returns promptly on a tail match and caps prompt collection in either direction", async (t) => {
  t.mock.method(performance, "now", () => 0);
  const fixture = historyFixture(
    Array.from({ length: 19 }, (_, index) => row(index + 1, `Sent ${index + 1}`)),
    undefined,
    3,
  );
  t.after(fixture.dispose);
  const tail = await fixture.read({ direction: "tail" });
  assert.deepEqual(fixture.calls, ["tail"]);
  assert.deepEqual(
    tail.rows.map(({ seq }) => seq),
    [17, 18, 19],
  );
  assert.equal(tail.hasOlder, true);

  const before = await fixture.read({ direction: "before", cursor: tail.startCursor });
  assert.equal(before.rows.length, 12);
  assert.equal(before.hasOlder, true);
  assert.equal(before.startCursor.seq, 5);
  const after = await fixture.read({ direction: "after", cursor: { epoch: tail.epoch, seq: 1 } });
  assert.equal(after.rows.length, 12);
  assert.equal(after.hasNewer, true);
  assert.equal(after.endCursor.seq, 13);
  assert.deepEqual(fixture.calls, ["tail", ...Array(4).fill("before"), ...Array(4).fill("after")]);
});

test("a near-budget followup gets a normal SDK timeout and Retry keeps the confirmed cursor", async (t) => {
  const agentId = "timed-chat";
  const cursor = { epoch: "epoch-1", seq: 2 };
  const requests = [];
  const stalled = Promise.withResolvers();
  let now = 0;
  let wallTime = 100_000;
  t.mock.method(Date, "now", () => wallTime);
  t.mock.method(performance, "now", () => now);
  const timeline = {
    subscribe() {
      return Object.assign(() => {}, { ready: Promise.resolve() });
    },
    async refetch(options) {
      requests.push(options);
      if (requests.length === 1) {
        now = 1796;
        wallTime -= 10_000;
        return page(agentId, [row(3, "Tool output", "tool_call")], {
          startCursor: cursor,
          endCursor: { epoch: cursor.epoch, seq: 3 },
          hasOlder: true,
        });
      }
      if (requests.length === 2) return stalled.promise;
      return page(agentId, [row(1, "Use the next cursor")]);
    },
  };
  const history = new History(agentId, timeline);
  t.after(() => history.dispose());
  history.observe(() => {});
  await settle();
  assert.equal(history.snapshot().pending, true);
  assert.equal(requests[0].timeout, 8000);
  assert.equal(requests[1].timeout, 8000);
  stalled.reject(
    Object.assign(new Error("Synthetic daemon deadline"), { code: "DAEMON_REQUEST_TIMEOUT" }),
  );
  await settle();
  assert.equal(requests.length, 2);
  assert.equal(history.snapshot().failed, "tail");
  assert.equal(history.snapshot().hasOlder, true);
  assert.equal(history.snapshot().prompt, undefined);
  history.retry();
  await settle();
  assert.deepEqual(requests[2].cursor, cursor);
  assert.equal(requests[2].direction, "before");
  assert.equal(requests[2].timeout, 8000);
  assert.equal(history.snapshot().prompt.text, "Use the next cursor");
});

test("a client timeline denial reveals no prompt rows and invalidates an earlier cached selection", async (t) => {
  const fixture = historyFixture([row(1, "Previously readable")]);
  t.after(fixture.dispose);
  const { history } = fixture;
  const denied = Object.assign(new Error("Synthetic timeline denial"), { code: "access_denied" });
  fixture.failNextRead(denied);
  history.observe(() => {});
  await settle();
  assert.deepEqual(fixture.calls, ["tail"]);
  assert.equal(history.snapshot().prompt, undefined);
  assert.equal(history.snapshot().failed, "tail");
  history.retry();
  await settle();
  const cached = history.snapshot().prompt;
  assert.equal(history.canAct(cached), true);
  fixture.failNextRead(denied);
  fixture.emit("subscription_restored");
  await settle();
  assert.equal(history.snapshot().prompt, undefined);
  assert.equal(history.snapshot().failed, "validation");
  assert.equal(history.canAct(cached), false);
});

test("a generic observation error hides cached text before a denied readiness rejection", async (t) => {
  const fixture = historyFixture([row(1, "Previously readable")]);
  t.after(fixture.dispose);
  const { history } = fixture;
  const close = history.observe(() => {});
  await settle();
  const cached = history.snapshot().prompt;
  assert.equal(cached.text, "Previously readable");
  close();

  const reject = fixture.holdNextReady();
  const closeAgain = history.observe(() => {});
  assert.equal(history.snapshot().prompt, cached);
  fixture.emit({ type: "error", error: "Synthetic observation failure" });
  assert.equal(history.snapshot().prompt, undefined);
  assert.equal(history.canAct(cached), false);
  reject(Object.assign(new Error("Synthetic observation denial"), { code: "access_denied" }));
  await settle();
  assert.equal(history.snapshot().failed, "observation");
  assert.deepEqual(fixture.calls, ["tail"]);
  closeAgain();
  history.observe(() => {});
  assert.equal(history.snapshot().prompt, undefined);
  await settle();
  assert.equal(history.snapshot().prompt.text, "Previously readable");
  fixture.emit({
    type: "error",
    error: "Synthetic restored observation denial code=permission_denied",
  });
  assert.equal(history.snapshot().prompt, undefined);
  assert.equal(history.snapshot().failed, "observation");
});

for (const direction of ["before", "after"]) {
  test(`one ${direction} load across tool-only pages yields a usable continuation`, async (t) => {
    t.mock.method(performance, "now", () => 0);
    const first = row(1, "First sent prompt");
    const latest = row(146, "Latest sent prompt");
    const rows = [
      first,
      ...Array.from({ length: 144 }, (_, index) => row(index + 2, "Tool activity", "tool_call")),
      latest,
    ];
    const fixture = historyFixture(direction === "before" ? rows : [first], undefined, 1);
    t.after(fixture.dispose);
    const { history } = fixture;
    history.observe(() => {});
    await settle();
    const start = fixture.calls.length;
    if (direction === "before") history.move("before");
    else {
      fixture.setRows(rows);
      fixture.emit({ type: "timeline", item: latest.item });
    }
    await settle();
    assert.deepEqual(fixture.calls.slice(start), Array(8 * 12).fill(direction));
    assert.equal(history.snapshot().pending, false);
    assert.equal(
      direction === "before" ? history.snapshot().hasOlder : history.snapshot().hasNewer,
      true,
    );
    assert.equal(
      history.snapshot().prompt.text,
      (direction === "before" ? latest : first).item.text,
    );

    history.move(direction);
    await settle();
    assert.equal(
      history.snapshot().prompt.text,
      (direction === "before" ? first : latest).item.text,
    );
  });
}

test("the numeric position stays unknown until capped live catch-up reaches the head", async (t) => {
  t.mock.method(performance, "now", () => 0);
  const older = row(1, "Older prompt");
  const selected = row(2, "Selected prompt");
  const first = row(98, "First new prompt");
  const latest = row(99, "Latest prompt");
  const fixture = historyFixture([older, selected], undefined, 1);
  t.after(fixture.dispose);
  const { history } = fixture;
  history.observe(() => {});
  await settle();
  assert.equal(history.snapshot().offset, 0);
  fixture.setRows([
    older,
    selected,
    ...Array.from({ length: 95 }, (_, index) => row(index + 3, "Tool activity", "tool_call")),
    first,
    latest,
  ]);
  fixture.emit({ type: "timeline", item: latest.item });
  await settle();
  assert.equal(history.snapshot().prompt.text, selected.item.text);
  assert.equal(history.snapshot().hasNewer, true);
  assert.equal(history.snapshot().offset, null);
  history.move("after");
  assert.equal(history.snapshot().prompt.text, first.item.text);
  assert.equal(history.snapshot().offset, null);
  history.move("after");
  await settle();
  assert.equal(history.snapshot().prompt.text, latest.item.text);
  assert.equal(history.snapshot().offset, 0);
  history.move("before");
  assert.equal(history.snapshot().offset, 1);
});

for (const event of ["replacement", "subscription_restored"]) {
  test(`an observation ${event} during the last scan leaves Retry available`, async (t) => {
    t.mock.method(performance, "now", () => 0);
    const first = row(1, "Previously selected");
    const latest = row(146, "Prompt replaced during paging");
    let afterReads = 0;
    const fixture = historyFixture(
      [first],
      (direction) => {
        if (direction === "after" && ++afterReads === 8 * 12) {
          fixture.setRows([latest], "new-epoch");
          fixture.emit(event);
        }
      },
      1,
    );
    t.after(fixture.dispose);
    const { history } = fixture;
    history.observe(() => {});
    await settle();
    const stale = history.snapshot().prompt;
    fixture.setRows([
      first,
      ...Array.from({ length: 144 }, (_, index) => row(index + 2, "Tool activity", "tool_call")),
      latest,
    ]);
    fixture.emit({ type: "timeline", item: latest.item });
    await settle();
    assert.equal(afterReads, 8 * 12);
    assert.equal(history.snapshot().pending, false);
    assert.equal(history.snapshot().failed, "validation");
    assert.equal(history.canAct(stale), false);
    history.retry();
    await settle();
    assert.equal(fixture.calls.at(-1), "tail");
    assert.equal(history.snapshot().prompt.text, latest.item.text);
    assert.equal(history.snapshot().failed, null);
  });
}

test("an empty reader can continue a capped forward search even after its next request times out", async (t) => {
  t.mock.method(performance, "now", () => 0);
  const first = row(1, "First tool activity", "tool_call");
  const sent = row(146, "First sent prompt");
  const fixture = historyFixture([first], undefined, 1);
  t.after(fixture.dispose);
  const { history } = fixture;
  history.observe(() => {});
  await settle();
  fixture.setRows([
    first,
    ...Array.from({ length: 144 }, (_, index) => row(index + 2, "Tool activity", "tool_call")),
    sent,
  ]);
  fixture.emit({ type: "timeline", item: sent.item });
  await settle();
  assert.deepEqual(fixture.calls, ["tail", ...Array(8 * 12).fill("after")]);
  assert.equal(history.snapshot().prompt, undefined);
  assert.equal(history.snapshot().hasOlder, false);
  assert.equal(history.snapshot().hasNewer, true);
  assert.equal(history.snapshot().failed, null);
  fixture.failNextRead(
    Object.assign(new Error("Synthetic timeout"), { code: "DAEMON_REQUEST_TIMEOUT" }),
  );
  history.retry();
  await settle();
  assert.equal(fixture.calls.at(-1), "after");
  assert.equal(history.snapshot().failed, "after");
  assert.equal(history.snapshot().hasNewer, true);
  history.retry();
  await settle();
  assert.equal(history.snapshot().prompt.text, sent.item.text);
  assert.equal(history.snapshot().failed, null);
});

test("the reader walks beyond its bounded window in both directions and keeps boundary requests bounded", async (t) => {
  const fixture = historyFixture(
    Array.from({ length: 155 }, (_, i) => row(i + 1, "Prompt " + (i + 1))),
  );
  t.after(fixture.dispose);
  const { history } = fixture;
  history.observe(() => {});
  await settle();
  for (let seq = 155; seq > 1; seq--) {
    assert.equal(history.snapshot().prompt.text, "Prompt " + seq);
    history.move("before");
    await settle();
  }
  assert.equal(history.snapshot().hasOlder, false);
  for (let seq = 1; seq < 155; seq++) {
    assert.equal(history.snapshot().prompt.text, "Prompt " + seq);
    history.move("after");
    await settle();
  }
  assert.equal(history.snapshot().prompt.text, "Prompt 155");
  assert.equal(history.snapshot().hasNewer, false);
  assert.ok(fixture.calls.includes("before"), "an older edge should be read again");
  assert.ok(fixture.calls.includes("after"), "the row limit should evict a newer edge");
  assert.ok(fixture.calls.length < 20);
});

test("the text limit evicts consecutive long prompts before the row limit applies", async (t) => {
  const text = "Long line in a sent prompt\n".repeat(8500);
  const entries = Array.from({ length: 6 }, (_, index) => row(index + 1, index + "\n" + text));
  const fixture = historyFixture(entries);
  t.after(fixture.dispose);
  const { history } = fixture;
  history.observe(() => {});
  await settle();
  for (let index = entries.length - 1; index > 0; index--) {
    assert.equal(history.snapshot().prompt.text, entries[index].item.text);
    history.move("before");
    await settle();
  }
  assert.equal(history.snapshot().prompt.text, entries[0].item.text);
  for (let index = 1; index < entries.length; index++) {
    history.move("after");
    await settle();
    assert.equal(history.snapshot().prompt.text, entries[index].item.text);
  }
  assert.equal(history.snapshot().hasNewer, false);
  assert.deepEqual(fixture.calls, [
    "tail",
    ...Array(entries.length - 1).fill("before"),
    ...Array(entries.length - 1).fill("after"),
  ]);
});

test("reopening keeps a freshly verified older selection when the tail followup times out", async (t) => {
  t.mock.method(performance, "now", () => 0);
  const saved = row(1, "Saved selection");
  const latest = row(2, "More recent prompt");
  let timeOutFollowup = false;
  const fixture = historyFixture(
    [saved, latest],
    (direction) => {
      if (direction === "tail" && timeOutFollowup) {
        timeOutFollowup = false;
        fixture.failNextRead(
          Object.assign(new Error("Synthetic timeout"), { code: "DAEMON_REQUEST_TIMEOUT" }),
        );
      }
    },
    1,
  );
  t.after(fixture.dispose);
  const { history } = fixture;
  const close = history.observe(() => {});
  await settle();
  history.move("before");
  const cached = history.snapshot().prompt;
  assert.equal(cached.text, saved.item.text);
  close();

  fixture.setRows([saved, latest, row(3, "Recent tool activity", "tool_call")]);
  timeOutFollowup = true;
  const start = fixture.calls.length;
  history.observe(() => {});
  assert.equal(history.snapshot().prompt, cached);
  assert.equal(history.canAct(cached), false);
  await settle();
  assert.deepEqual(fixture.calls.slice(start), ["tail", "before", "before"]);
  const verified = history.snapshot().prompt;
  assert.deepEqual(verified, cached);
  assert.notEqual(verified, cached);
  assert.equal(history.canAct(verified), true);
  assert.equal(history.snapshot().failed, null);
  assert.equal(history.snapshot().hasNewer, true);
  history.move("after");
  await settle();
  assert.equal(history.snapshot().prompt.text, latest.item.text);
});

test("restoration keeps a freshly matched older selection and invalidates a missed same-epoch rewind", async (t) => {
  const fixture = historyFixture(
    Array.from({ length: 151 }, (_, i) => row(i + 1, "Prompt " + (i + 1))),
  );
  t.after(fixture.dispose);
  const { history } = fixture;
  history.observe(() => {});
  await settle();
  for (let seq = 151; seq > 48; seq--) {
    history.move("before");
    await settle();
  }
  const selected = history.snapshot().prompt;
  assert.equal(selected.seq, 48);
  const pending = fixture.holdNextRead();
  fixture.emit("subscription_restored");
  assert.equal(history.canAct(selected), false);
  await settle();
  pending.resolve();
  await settle();
  const restored = history.snapshot().prompt;
  assert.deepEqual(restored, selected);
  assert.equal(history.canAct(restored), true);
  fixture.setRows([row(4, "Kept after rewind"), row(151, "New latest after rewind")]);
  fixture.emit("subscription_restored");
  assert.equal(history.canAct(restored), false);
  await settle();
  assert.equal(history.snapshot().prompt.text, "New latest after rewind");
  assert.equal(history.snapshot().hasOlder, true);
  history.move("before");
  await settle();
  assert.equal(history.snapshot().prompt.text, "Kept after rewind");
  assert.equal(history.snapshot().hasOlder, false);
});

test("explicit retry reestablishes both failed observations and rejected initial readiness", async (t) => {
  const fixture = historyFixture([row(1, "First")]);
  t.after(fixture.dispose);
  const { history } = fixture;
  fixture.rejectNextReady();
  history.observe(() => {});
  await settle();
  assert.equal(history.snapshot().failed, "observation");
  assert.deepEqual(fixture.calls, []);
  history.retry();
  await settle();
  const previous = history.snapshot().prompt;
  assert.equal(previous.text, "First");
  fixture.emit("error");
  assert.equal(history.snapshot().failed, "observation");
  assert.equal(history.snapshot().prompt, previous);
  assert.equal(history.canAct(previous), false);
  fixture.setRows([row(1, "First"), row(2, "Second")]);
  history.retry();
  await settle();
  assert.equal(history.snapshot().failed, null);
  assert.equal(history.snapshot().prompt.text, "First");
  history.move("after");
  assert.equal(history.snapshot().prompt.text, "Second");
  assert.equal(fixture.subscriptionCount, 3);
});

test("Retry fetches a first sent prompt after an empty timeline and a failed tail refresh", async (t) => {
  const fixture = historyFixture([]);
  t.after(fixture.dispose);
  const { history } = fixture;
  history.observe(() => {});
  await settle();
  assert.equal(history.snapshot().prompt, undefined);
  fixture.setRows([row(1, "First prompt")]);
  fixture.failNextRead();
  fixture.emit({ type: "timeline", item: row(1, "First prompt").item });
  await settle();
  assert.equal(history.snapshot().failed, "tail");
  history.retry();
  await settle();
  assert.equal(history.snapshot().failed, null);
  assert.equal(history.snapshot().prompt.text, "First prompt");
  assert.deepEqual(fixture.calls, ["tail", "tail", "tail"]);
});

for (const stage of ["first open", "cached reopen", "reopen fallback"]) {
  test(`a reset during the tail scan on ${stage} waits for Retry`, async (t) => {
    const initial = [row(1, "Selected"), row(2, "Latest")];
    const toolOnlyTail = [
      ...initial,
      ...Array.from({ length: 100 }, (_, index) => row(index + 3, "Tool output", "tool_call")),
    ];
    const transitions = [];
    const fixture = historyFixture(initial, (direction) => {
      if (direction === "tail") transitions.shift()?.();
    });
    t.after(fixture.dispose);
    const { history } = fixture;
    let previous;
    if (stage !== "first open") {
      const close = history.observe(() => {});
      await settle();
      history.move("before");
      previous = history.snapshot().prompt;
      assert.equal(previous.text, "Selected");
      close();
    }
    if (stage === "reopen fallback") {
      fixture.setRows([initial[1]]);
      // The nearby read sees a different epoch, then the fallback tail races another reset.
      transitions.push(() => fixture.setRows(toolOnlyTail, "fallback-epoch"));
    } else {
      fixture.setRows(toolOnlyTail);
    }
    transitions.push(() => fixture.setRows([row(3, "Fresh after reset")], "fresh-epoch"));
    const start = fixture.calls.length;
    history.observe(() => {});
    await settle();
    assert.deepEqual(
      fixture.calls.slice(start),
      stage === "reopen fallback" ? ["tail", "before", "tail", "before"] : ["tail", "before"],
    );
    assert.equal(history.snapshot().failed, previous ? "validation" : "tail");
    assert.equal(history.snapshot().prompt, previous);
    if (previous) assert.equal(history.canAct(previous), false);
    history.retry();
    await settle();
    assert.equal(fixture.calls.at(-1), "tail");
    assert.equal(history.snapshot().failed, null);
    const fresh = history.snapshot().prompt;
    assert.equal(fresh.text, "Fresh after reset");
    assert.equal(history.canAct(fresh), true);
  });
}

test("a quick close and reopen releases the old subscription, preserves cached text, and ignores stale failure", async (t) => {
  const fixture = historyFixture([row(1, "Selected"), row(2, "Latest")]);
  t.after(fixture.dispose);
  const { history } = fixture;
  const close = history.observe(() => {});
  await settle();
  history.move("before");
  const previous = history.snapshot().prompt;
  assert.equal(previous.text, "Selected");
  const stale = fixture.holdNextRead();
  fixture.setRows([row(1, "Selected"), row(2, "Latest"), row(3, "Recent")]);
  fixture.emit({ type: "timeline", item: row(3, "Recent").item });
  await settle();
  assert.equal(fixture.calls.at(-1), "after");
  close();
  history.retry();
  assert.equal(fixture.observing, false);
  assert.equal(history.snapshot().prompt, previous);
  const closeAgain = history.observe(() => {});
  assert.equal(history.snapshot().prompt, previous);
  assert.equal(history.canAct(previous), false);
  await settle();
  const validated = history.snapshot().prompt;
  assert.equal(validated.text, "Selected");
  assert.equal(history.canAct(validated), true);
  stale.reject();
  await settle();
  assert.equal(history.snapshot().failed, null);
  assert.equal(history.canAct(validated), true);
  closeAgain();
  assert.equal(fixture.observing, false);
  fixture.setRows([row(1, "New text after rewind")]);
  history.observe(() => {});
  assert.equal(history.snapshot().prompt, validated);
  assert.equal(history.canAct(validated), false);
  await settle();
  assert.equal(history.snapshot().prompt.text, "New text after rewind");
  assert.equal(fixture.subscriptionCount, 3);
});
