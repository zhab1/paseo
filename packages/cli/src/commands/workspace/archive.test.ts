import { Command } from "commander";
import { expect, test, vi } from "vitest";

import { connectToDaemon } from "../../utils/client.js";
import { runArchiveCommand } from "./archive.js";

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(),
  getDaemonHost: () => "official.example:12345",
}));

test("workspace archive never forwards compatibility force to an older daemon", async () => {
  const close = vi.fn(async () => {});
  const archiveWorkspace = vi.fn(
    async (_id: string, _requestId?: string, options?: { force?: boolean }) => ({
      archivedAt: "2026-12-15T00:00:00.000Z",
      removedDirectory: Boolean(options?.force),
    }),
  );
  vi.mocked(connectToDaemon).mockResolvedValue({ archiveWorkspace, close } as unknown as Awaited<
    ReturnType<typeof connectToDaemon>
  >);
  const target = { kind: "endpoint" as const, host: "official.example:12345" };
  const options = { daemonTarget: target, force: true };

  await expect(runArchiveCommand("workspace-1", options, new Command())).resolves.toMatchObject({
    data: { workspaceId: "workspace-1", status: "archived", removedDirectory: false },
  });

  expect(connectToDaemon).toHaveBeenCalledWith({ target });
  expect(archiveWorkspace.mock.calls).toEqual([["workspace-1"]]);
  expect(close).toHaveBeenCalledOnce();
});
