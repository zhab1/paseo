import { expect, vi } from "vitest";
import { FileBackedWorkspaceRegistry } from "../workspace-registry.js";
import { WorkspaceArchiveOperations } from "../workspace-archive-operations.js";
import { deferred } from "../test-fixtures/reconciliation-registries.js";

// Hold the response after the real archive record is durable, so a second
// request can reach the same lane before the first request completes.
export function pauseWorkspaceArchive() {
  const started = deferred();
  const gate = deferred();
  const undo = vi.spyOn(WorkspaceArchiveOperations.prototype, "undo");
  const registry = FileBackedWorkspaceRegistry.prototype;
  const archive = registry.archive;
  const spy = vi.spyOn(registry, "archive").mockImplementationOnce(async function (
    this: FileBackedWorkspaceRegistry,
    ...args
  ) {
    const result = await archive.apply(this, args);
    started.resolve();
    await gate.promise;
    return result;
  });
  return {
    started: started.promise,
    waitForUndo: () => vi.waitFor(() => expect(undo).toHaveBeenCalled()),
    release() {
      gate.resolve();
      spy.mockRestore();
      undo.mockRestore();
    },
  };
}
