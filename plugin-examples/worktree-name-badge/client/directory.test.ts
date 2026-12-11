import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { observeWorktreeNames } from "./directory.ts";

type Snapshot = { entries: { id: string; worktreeSlug?: string; background?: boolean }[] };
type Observer = { snapshot(snapshot: Snapshot): void; update(message: object): void; error(): void };
type WorkspaceApi = Parameters<typeof observeWorktreeNames>[0];

const onlineHost: WorkspaceApi["observeEvents"] = () =>
  ({ ready: Promise.resolve(), async release() {} }) as unknown as ReturnType<
    WorkspaceApi["observeEvents"]
  >;

test("tracks the full managed directory, including background rows and removals", async () => {
  let observer!: Observer;
  let released = 0;
  const first: Snapshot = {
    entries: [
      ...Array.from({ length: 110 }, (_, index) => ({ id: `directory-${index}` })),
      { id: "worktree", worktreeSlug: "blue-otter", background: true },
    ],
  };
  const directory = {
    async list(options: object) {
      assert.deepEqual(options, { subscribe: {}, sync: {}, includeBackground: true });
      return {
        subscription: {
          subscribe(listener: Observer) {
            observer = listener;
            listener.snapshot(first);
            return () => {};
          },
          async release() {
            released++;
          },
        },
      };
    },
  } as unknown as WorkspaceApi["workspaces"];

  const names = observeWorktreeNames({ workspaces: directory, observeEvents: onlineHost });
  let changes = 0;
  names.subscribe(() => { changes++; });
  await setImmediate();
  assert.equal(names.get("worktree"), "blue-otter");
  assert.equal(names.get("directory-0"), undefined);

  const before = changes;
  observer.update({ type: "workspace_update", payload: {
    kind: "upsert",
    workspace: { id: "worktree", worktreeSlug: "blue-otter", gitRuntime: { currentBranch: "fix/new-name" } },
  } });
  assert.equal(changes, before);
  observer.update({ type: "workspace_update", payload: { kind: "remove", id: "worktree" } });
  assert.equal(names.get("worktree"), undefined);
  observer.update({ type: "workspace_update", payload: {
    kind: "upsert", workspace: { id: "new", worktreeSlug: "calm-seal", background: true },
  } });
  assert.equal(names.get("new"), "calm-seal");

  observer.snapshot({ entries: [{ id: "different", worktreeSlug: "bright-eel" }] });
  assert.equal(names.get("different"), "bright-eel");
  assert.equal(names.get("new"), undefined);
  names.close();
  assert.equal(released, 1);
});

test("waits through a slow reconnect and clears a stale badge on subscription failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let observer!: Observer;
  let attempts = 0;
  let releases = 0;
  let connectHost!: () => void;
  let hostWaits = 0;
  const reconnect = new Promise<void>((resolve) => { connectHost = resolve; });
  const directory = {
    async list() {
      attempts++;
      if (attempts === 1) throw new Error("workspace request timed out");
      return {
        subscription: {
          subscribe(listener: Observer) {
            observer = listener;
            listener.snapshot({ entries: [{ id: "worktree", worktreeSlug: "blue-otter" }] });
            return () => {};
          },
          async release() {
            releases++;
          },
        },
      };
    },
  } as unknown as WorkspaceApi["workspaces"];

  const names = observeWorktreeNames({
    workspaces: directory,
    observeEvents(events) {
      assert.deepEqual(events, []);
      hostWaits++;
      if (hostWaits > 1) return onlineHost(events);
      return { ready: reconnect, async release() {} } as unknown as ReturnType<
        WorkspaceApi["observeEvents"]
      >;
    },
  });
  await setImmediate();
  t.mock.timers.tick(60_000);
  await setImmediate();
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(attempts, 1);
  assert.equal(hostWaits, 1);
  connectHost();
  await setImmediate();
  assert.equal(names.get("worktree"), "blue-otter");

  observer.error();
  assert.equal(names.get("worktree"), undefined);
  assert.equal(releases, 1);
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(names.get("worktree"), "blue-otter");

  observer.error();
  names.close();
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(attempts, 3);
  assert.equal(releases, 2);
});

test("stops retrying a persistently failing workspace directory", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warning = t.mock.method(console, "warn", () => {});
  let attempts = 0;
  const directory = {
    async list() {
      attempts++;
      throw new Error("workspace request timed out");
    },
  } as unknown as WorkspaceApi["workspaces"];

  const names = observeWorktreeNames({ workspaces: directory, observeEvents: onlineHost });
  await setImmediate();
  for (let attempt = 0; attempt < 5; attempt++) {
    t.mock.timers.tick(60_000);
    await setImmediate();
  }
  assert.equal(attempts, 4);
  assert.equal(warning.mock.callCount(), 1);
  assert.equal(names.get("worktree"), undefined);
  names.close();
});

test("disable aborts a pending host handshake before it can request workspaces", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  let releases = 0;
  const names = observeWorktreeNames({
    workspaces: {
      async list() {
        attempts++;
        throw new Error("workspace request timed out");
      },
    } as unknown as WorkspaceApi["workspaces"],
    observeEvents(_events, options) {
      assert.ok(options?.signal);
      const { signal } = options;
      const ready = new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("observation released")), { once: true });
      });
      return { ready, async release() { releases++; } } as unknown as ReturnType<
        WorkspaceApi["observeEvents"]
      >;
    },
  });
  await setImmediate();
  t.mock.timers.tick(60_000);
  await setImmediate();
  names.close();
  await setImmediate();
  t.mock.timers.tick(60_000);
  assert.equal(attempts, 1);
  assert.equal(releases, 1);
});
