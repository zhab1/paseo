import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { observeWorktreeNames } from "./directory.ts";

type Snapshot = { entries: { id: string; worktreeSlug?: string; background?: boolean }[] };
type Observer = { snapshot(snapshot: Snapshot): void; update(message: object): void };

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
  } as unknown as Parameters<typeof observeWorktreeNames>[0];

  const names = observeWorktreeNames(directory);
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
