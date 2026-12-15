import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { getFullAccessConfig } from "./daemon-e2e/agent-configs.js";
import * as github from "../services/github-service.js";
import * as checkout from "../utils/checkout-git.js";
import { createDaemonTestContext } from "./test-utils/index.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function snapshot(cwd: string) {
  function contents(dir: string): unknown[] {
    return readdirSync(dir)
      .sort()
      .map((name) => {
        const file = path.join(dir, name);
        const stat = lstatSync(file);
        return [name, stat.mode, stat.isDirectory() ? contents(file) : readFileSync(file)];
      });
  }
  return {
    files: contents(cwd),
    branch: git(cwd, "rev-parse", "--abbrev-ref", "HEAD"),
    head: git(cwd, "rev-parse", "HEAD"),
    index: git(cwd, "ls-files", "--stage", "-z"),
    status: git(cwd, "status", "--porcelain=v1", "--ignored", "-z"),
  };
}

test.each(["manual", "merged"] as const)(
  "preserves the complete checkout across two reopens (%s)",
  async (kind) => {
    const repo = mkdtempSync(path.join(tmpdir(), "archive-repo-"));
    const forge = github.createGitHubService({
      resolveGhPath: async () => "/test/gh",
      runner: async () => ({ stdout: "", stderr: "" }),
    });
    vi.spyOn(github, "createGitHubService").mockReturnValue(forge);
    const pr = vi.spyOn(checkout, "getPullRequestStatus").mockResolvedValue({
      status: null,
      authState: "authenticated",
      githubFeaturesEnabled: true,
    });
    const ctx = await createDaemonTestContext({ autoArchiveAfterMerge: kind === "merged" });
    try {
      git(repo, "init", "-b", "main");
      for (const name of ["edit", "deleted", "script"])
        writeFileSync(path.join(repo, name), "initial\n");
      writeFileSync(path.join(repo, ".gitignore"), ".analysis\n");
      writeFileSync(
        path.join(repo, "paseo.json"),
        JSON.stringify({ worktree: { teardown: ["rm -f .analysis"] } }),
      );
      git(repo, "add", ".");
      git(
        repo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-m",
        "fixture",
      );
      if (kind === "merged") {
        git(repo, "remote", "add", "origin", "https://github.com/example/project.git");
        git(repo, "config", "protocol.https.allow", "never");
      }
      const result = await ctx.client.createWorkspace({
        source: { kind: "worktree", cwd: repo, worktreeSlug: "topic", baseBranch: "main" },
      });
      if (!result.workspace) throw new Error(result.error ?? "Workspace creation failed");
      const { id, workspaceDirectory: cwd } = result.workspace;
      writeFileSync(path.join(cwd, ".analysis"), "ignored analysis\n");
      let before = snapshot(cwd);
      if (kind === "merged") {
        const branch = git(cwd, "branch", "--show-current");
        git(
          cwd,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--allow-empty",
          "-m",
          "feature",
        );
        git(repo, "update-ref", "refs/remotes/origin/" + branch, branch);
        git(cwd, "branch", "--set-upstream-to=origin/" + branch);
        expect(git(cwd, "status", "--porcelain")).toBe("");
        before = snapshot(cwd);
        const change = {
          url: "https://github.com/example/project/pull/1",
          title: "topic",
          baseRefName: "main",
          headRefName: branch,
          headSha: git(cwd, "rev-parse", "HEAD"),
        };
        for (const state of ["open", "merged"] as const) {
          if (state === "merged") git(repo, "merge", "--ff-only", branch);
          pr.mockResolvedValue({
            status: { ...change, state, isMerged: state === "merged" },
            authState: "authenticated",
            githubFeaturesEnabled: true,
          });
          expect((await ctx.client.checkoutRefresh(cwd)).success).toBe(true);
          if (state === "open")
            expect(await ctx.client.checkoutPrStatus(cwd)).toMatchObject({
              status: { state: "open" },
            });
        }
      } else {
        writeFileSync(path.join(cwd, "edit"), "staged\n");
        git(cwd, "add", "edit");
        writeFileSync(path.join(cwd, "edit"), "unstaged\n");
        rmSync(path.join(cwd, "deleted"));
        chmodSync(path.join(cwd, "script"), 0o755);
        writeFileSync(path.join(cwd, ".handoff"), "untracked handoff\n", { mode: 0o600 });
        before = snapshot(cwd);
      }
      for (let cycle = 0; cycle < 2; cycle++) {
        if (kind === "manual" || cycle > 0)
          expect((await ctx.client.archiveWorkspace(id)).error).toBeNull();
        const active = async () =>
          (await ctx.client.fetchWorkspaces()).entries.find((entry) => entry.id === id);
        await expect.poll(active, { timeout: 10_000 }).toBeUndefined();
        expect(await ctx.client.inspectWorkspaceRecovery(id)).toMatchObject({
          action: "unarchive",
        });
        await ctx.client.restoreWorkspace(id);
        expect((await active())?.workspaceDirectory).toBe(cwd);
        expect(snapshot(cwd)).toEqual(before);
        const read = async (name: string) =>
          Buffer.from((await ctx.client.readFile(cwd, name)).bytes).toString();
        expect(await read(".analysis")).toBe("ignored analysis\n");
        if (kind === "merged" && cycle === 0)
          writeFileSync(path.join(cwd, ".handoff"), "untracked handoff\n");
        expect(await read(".handoff")).toBe("untracked handoff\n");
        before = snapshot(cwd);
      }
      if (kind === "manual") {
        const chat = await ctx.client.createAgent({
          ...getFullAccessConfig("codex"),
          cwd,
          workspaceId: id,
        });
        await ctx.client.archiveAgent(chat.id);
        expect((await ctx.client.fetchWorkspaces()).entries.some((entry) => entry.id === id)).toBe(
          true,
        );
        await ctx.client.deleteAgent(chat.id);
        expect(
          (await ctx.client.fetchAgents({ filter: { includeArchived: true } })).entries.some(
            (entry) => entry.agent.id === chat.id,
          ),
        ).toBe(false);
        expect(snapshot(cwd)).toEqual(before);
        const sibling = await ctx.client.createWorkspace({
          source: { kind: "directory", path: cwd },
        });
        if (!sibling.workspace) throw new Error(sibling.error ?? "Sibling creation failed");
        expect((await ctx.client.archiveWorkspace(id)).error).toBeNull();
        expect(
          (await ctx.client.fetchWorkspaces()).entries.some(
            (entry) => entry.id === sibling.workspace!.id,
          ),
        ).toBe(true);
        expect(snapshot(cwd)).toEqual(before);
        await ctx.client.restoreWorkspace(id);
        // Explicit worktree removal leaves a legacy-style missing checkout.
        const removed = await ctx.client.archivePaseoWorktree({
          worktreePath: cwd,
          scope: "worktree",
          force: true,
        });
        expect(removed).toMatchObject({ success: true, removedDirectory: true });
        expect(await ctx.client.inspectWorkspaceRecovery(id)).toMatchObject({ action: "restore" });
        await ctx.client.restoreWorkspace(id);
        expect(git(cwd, "rev-parse", "HEAD")).toBe(before.head);
      }
    } finally {
      await ctx.cleanup();
      vi.restoreAllMocks();
      rmSync(repo, { recursive: true, force: true });
    }
  },
  60_000,
);
