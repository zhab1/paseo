import { spawn } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import { AgentManager } from "./agent-manager.js";
import { AgentStorage } from "./agent-storage.js";
import { CodexAppServerAgentSession } from "./providers/codex-app-server-agent.js";
import {
  createFakeCodexAppServer,
  type FakeCodexAppServer,
} from "./providers/codex/test-utils/fake-app-server.js";
import { recoverLegacyCodexHandle } from "./recover-legacy-codex.js";

const agentId = "00000000-0000-4000-8000-000000000001";
const threadId = "00000000-0000-4000-8000-000000000002";
const otherId = "00000000-0000-4000-8000-000000000003";
const otherThread = "00000000-0000-4000-8000-000000000004";

let root: string;
let home: string;
let codexHome: string;
let recordFile: string;
let rollout: string;
let original: string;

function agentTurn(agent: string, thread: string, host = hostname()): string {
  return (
    JSON.stringify({
      msg: "Starting Codex app-server turn",
      module: "agent",
      provider: "codex",
      hostname: host,
      agentId: agent,
      threadId: thread,
      cwd: "/same-directory",
    }) + "\n"
  );
}

async function setNativeIndex(indexPath: string, rolloutPath: string, parent?: string) {
  const db = new DatabaseSync(indexPath);
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT, agent_path TEXT, attached_thread_parent_id TEXT)",
    );
    db.prepare("INSERT OR REPLACE INTO threads VALUES (?, ?, NULL, ?)").run(
      threadId,
      rolloutPath,
      parent ?? null,
    );
  } finally {
    db.close();
  }
}

async function repair(overrides: Partial<Parameters<typeof recoverLegacyCodexHandle>[0]> = {}) {
  return recoverLegacyCodexHandle({
    home,
    codexHome,
    agentId,
    threadId,
    apply: true,
    ...overrides,
  });
}

describe.skipIf(process.platform !== "linux")("legacy Codex handle recovery", () => {
  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "recover-legacy-codex-")));
    home = path.join(root, "paseo");
    codexHome = path.join(root, "codex");
    const records = path.join(home, "agents", "original-project");
    await mkdir(home, { mode: 0o700 });
    await mkdir(records, { recursive: true });
    await mkdir(path.join(codexHome, "sessions"), { recursive: true });
    await Promise.all(
      [path.join(home, "agents"), records, codexHome, path.join(codexHome, "sessions")].map(
        (directory) => chmod(directory, 0o775),
      ),
    );
    recordFile = path.join(records, `${agentId}.json`);
    rollout = path.join(codexHome, "sessions", `rollout-${threadId}.jsonl`);
    original = JSON.stringify({
      id: agentId,
      provider: "codex",
      cwd: root,
      workspaceId: "original-workspace",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
      lastUserMessageAt: "2026-01-01T12:00:00.000Z",
      lastStatus: "closed",
      title: "Original title",
      labels: { important: "yes" },
      config: { model: "saved-model", modeId: "full-access", thinkingOptionId: "low" },
      launchEnv: { CODEX_HOME: codexHome },
      runtimeInfo: { provider: "codex", sessionId: null, model: "saved-model" },
      persistence: null,
      unrecognizedStoredField: { important: true },
    });
    await writeFile(recordFile, original, { mode: 0o600 });
    await writeFile(
      path.join(home, "daemon.log"),
      agentTurn(agentId, threadId) + agentTurn(agentId, threadId),
    );
    await writeFile(
      rollout,
      JSON.stringify({ type: "session_meta", payload: { id: threadId, source: "vscode" } }) +
        "\n" +
        JSON.stringify({
          type: "response_item",
          payload: { role: "assistant", content: "Existing history" },
        }) +
        "\n",
    );
    await chmod(rollout, 0o664);
    await setNativeIndex(path.join(codexHome, "state_5.sqlite"), rollout);
  });

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  test("verifies then preserves the original record and opens it through saved-session loading", async () => {
    await expect(repair({ apply: false, threadId: undefined })).resolves.toEqual({
      action: "verified",
      threadId,
    });
    await expect(readFile(recordFile, "utf8")).resolves.toBe(original);
    await expect(repair()).resolves.toEqual({ action: "repaired", threadId });
    const saved = JSON.parse(await readFile(recordFile, "utf8"));
    const unbound = JSON.parse(original);
    expect(saved).toEqual({
      ...unbound,
      persistence: { provider: "codex", sessionId: threadId, nativeHandle: threadId },
      runtimeInfo: { ...unbound.runtimeInfo, sessionId: threadId },
    });
    await expect(repair()).resolves.toEqual({ action: "already-repaired", threadId });

    const logger = createTestLogger();
    const storage = new AgentStorage(path.join(home, "agents"), logger);
    const clients = createTestAgentClients();
    const base = clients.codex!;
    const resumed: string[] = [];
    const nativeServers: FakeCodexAppServer[] = [];
    const turns = [
      {
        id: "original-turn",
        status: "completed",
        items: Array.from({ length: 205 }, (_, index) => ({
          type: "userMessage",
          id: `original-${index}`,
          content: [{ type: "text", text: `Saved message ${index}` }],
        })),
      },
    ];
    clients.codex = {
      provider: base.provider,
      capabilities: base.capabilities,
      fetchCatalog: (options) => base.fetchCatalog(options),
      isAvailable: () => base.isAvailable(),
      createSession: async () => {
        throw new Error("Recovery must not create a replacement");
      },
      resumeSession: async (handle, config, _context, options) => {
        resumed.push(handle.sessionId);
        expect(config).toMatchObject({
          model: "saved-model",
          modeId: "full-access",
          thinkingOptionId: "low",
        });
        const session = new CodexAppServerAgentSession(
          { provider: "codex", cwd: root, ...config },
          handle,
          logger,
          async () => {
            const native = createFakeCodexAppServer({
              "thread/read": (params) => {
                expect(params).toMatchObject({ threadId });
                return { thread: { id: threadId, path: rollout, historyMode: "paginated", turns } };
              },
              "thread/start": () => {
                throw new Error("Replacement thread was started");
              },
              "turn/start": () => {
                throw new Error("A new user turn was submitted");
              },
            });
            nativeServers.push(native);
            return native.child;
          },
          { codexHome, environment: { CODEX_HOME: codexHome } },
          false,
          false,
          false,
          agentId,
          options?.purpose,
          options?.loadHistory,
        );
        await session.connect();
        return session;
      },
    };
    const manager = new AgentManager({ clients, registry: storage, logger });
    try {
      const agent = await ensureAgentLoaded(agentId, {
        agentManager: manager,
        agentStorage: storage,
        logger,
        purpose: "history",
      });
      expect(agent.id).toBe(agentId);
      expect(agent.workspaceId).toBe("original-workspace");
      expect(resumed).toEqual([threadId]);
      const newest = await manager.fetchTimelinePage(agentId, { direction: "tail", limit: 200 });
      expect(newest.rows.at(-1)?.item).toMatchObject({ text: "Saved message 204" });
      expect(newest.hasOlder).toBe(true);
      const older = await manager.fetchTimelinePage(agentId, {
        direction: "before",
        cursor: { epoch: newest.epoch, seq: newest.startSeq! },
        limit: 10,
      });
      expect(older.rows[0]?.item).toMatchObject({ text: "Saved message 0" });
      expect(older.rows.at(-1)?.item).toMatchObject({ text: "Saved message 4" });
      for (const native of nativeServers) native.assertNoErrors();
    } finally {
      await manager.closeAgent(agentId);
      await manager.flush();
    }
  });

  test.each([
    [otherId, threadId],
    [agentId, otherThread],
  ])(
    "rejects conflicting agent/thread logs even when the matching event survives",
    async (agent, thread) => {
      await writeFile(path.join(home, "20260102-1200-01-daemon.log"), agentTurn(agent, thread));
      await expect(repair({ apply: false, threadId: undefined })).rejects.toThrow(
        /conflicting native thread ownership/,
      );
      await expect(readFile(recordFile, "utf8")).resolves.toBe(original);
    },
  );

  test("apply rejects a different unique binding from the one verified in preview", async () => {
    await expect(repair({ apply: false, threadId: undefined })).resolves.toEqual({
      action: "verified",
      threadId,
    });
    await writeFile(path.join(home, "daemon.log"), agentTurn(agentId, otherThread));
    await expect(repair()).rejects.toThrow(/conflicting native thread ownership/);
    await expect(readFile(recordFile, "utf8")).resolves.toBe(original);
  });

  test("rejects a missing binding even with matching working directories and native thread state", async () => {
    await writeFile(path.join(home, "daemon.log"), agentTurn(otherId, otherThread));
    await expect(repair()).rejects.toThrow(/do not prove/);
    await expect(readFile(recordFile, "utf8")).resolves.toBe(original);
  });

  test("refuses recovery after the matching log rotates out and preserves saved records", async () => {
    await rm(path.join(home, "daemon.log"));
    const retainedLog = path.join(home, "20260102-1200-01-daemon.log");
    await writeFile(retainedLog, agentTurn(otherId, otherThread));
    const index = path.join(codexHome, "state_5.sqlite");
    const savedFiles = [recordFile, rollout, index, retainedLog];
    const snapshot = () =>
      Promise.all([
        ...savedFiles.map(async (file) => ({
          bytes: await readFile(file),
          mtime: (await stat(file, { bigint: true })).mtimeNs,
        })),
        ...[home, codexHome, path.dirname(rollout), path.dirname(recordFile)].map(
          async (directory) => (await readdir(directory)).sort(),
        ),
      ]);
    const before = await snapshot();

    for (const apply of [false, true]) {
      await expect(repair({ apply, threadId: apply ? threadId : undefined })).rejects.toThrow();
      expect(await snapshot()).toEqual(before);
    }
  });

  test("rejects a matching event copied from a different provider host", async () => {
    await writeFile(
      path.join(home, "daemon.log"),
      agentTurn(agentId, threadId, "different-provider-host"),
    );
    await expect(repair()).rejects.toThrow(/host identity/);
    await expect(readFile(recordFile, "utf8")).resolves.toBe(original);
  });

  test("rejects a colliding runtime-only ID on another agent", async () => {
    const record = JSON.parse(original);
    record.id = otherId;
    record.runtimeInfo.sessionId = threadId;
    await writeFile(path.join(home, "agents", `${otherId}.json`), JSON.stringify(record));
    await expect(repair()).rejects.toThrow(/already bound/);
    await expect(readFile(recordFile, "utf8")).resolves.toBe(original);
  });

  test("rejects an alternate account even with a copied database and matching thread", async () => {
    const alternate = path.join(root, "alternate-account");
    await mkdir(alternate);
    await setNativeIndex(path.join(alternate, "state_5.sqlite"), rollout);
    await expect(repair({ codexHome: alternate })).rejects.toThrow(/does not match/);
    await expect(readFile(recordFile, "utf8")).resolves.toBe(original);
  });

  test("resolves the original Codex account when the agent used a saved HOME override", async () => {
    const owner = path.join(root, "account-owner");
    const accountHome = path.join(owner, ".codex");
    await mkdir(path.join(accountHome, "sessions"), { recursive: true });
    const accountRollout = path.join(accountHome, "sessions", path.basename(rollout));
    await writeFile(accountRollout, await readFile(rollout));
    await setNativeIndex(path.join(accountHome, "state_5.sqlite"), accountRollout);
    const record = JSON.parse(original);
    record.launchEnv = { HOME: owner };
    await writeFile(recordFile, JSON.stringify(record));
    await expect(
      repair({ apply: false, threadId: undefined, codexHome: accountHome }),
    ).resolves.toEqual({ action: "verified", threadId });
  });

  test("rejects a native index entry that points to a foreign account or a child", async () => {
    const foreign = path.join(root, "foreign-account");
    await mkdir(foreign);
    const foreignRollout = path.join(foreign, path.basename(rollout));
    await writeFile(foreignRollout, await readFile(rollout));
    const index = path.join(codexHome, "state_5.sqlite");
    await setNativeIndex(index, foreignRollout);
    await expect(repair()).rejects.toThrow(/outside the selected/);
    await setNativeIndex(index, rollout, otherThread);
    await expect(repair()).rejects.toThrow(/does not contain the requested root/);
    await expect(readFile(recordFile, "utf8")).resolves.toBe(original);
  });

  test("rejects a transcript aliased to another account", async () => {
    const foreign = path.join(root, "foreign-account");
    await mkdir(foreign);
    const foreignRollout = path.join(foreign, path.basename(rollout));
    await writeFile(foreignRollout, await readFile(rollout));
    await rm(rollout);
    await symlink(foreignRollout, rollout);
    await expect(repair()).rejects.toThrow(/outside the selected/);
    await expect(readFile(recordFile, "utf8")).resolves.toBe(original);
  });

  test("refuses to write while a supervisor owns the daemon lock", async () => {
    const lockOwner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    const { acquirePidLock, releasePidLock } = await import("../pid-lock.js");
    if (!lockOwner.pid) throw new Error("Could not create fixture lock owner");
    const ownerPid = lockOwner.pid;
    try {
      await acquirePidLock(home, null, { ownerPid });
      const pidFile = path.join(home, "paseo.pid");
      const lockBefore = await readFile(pidFile, "utf8");
      const modifiedBefore = (await stat(pidFile)).mtimeMs;
      await expect(repair({ apply: false, threadId: undefined })).resolves.toEqual({
        action: "verified",
        threadId,
      });
      await expect(readFile(pidFile, "utf8")).resolves.toBe(lockBefore);
      expect((await stat(pidFile)).mtimeMs).toBe(modifiedBefore);
      await expect(repair()).rejects.toThrow(/already running/);
      await expect(readFile(recordFile, "utf8")).resolves.toBe(original);
    } finally {
      await releasePidLock(home, { ownerPid });
      await new Promise<void>((resolve) => {
        lockOwner.once("exit", () => resolve());
        lockOwner.kill();
      });
    }
  });
  test("a repair cannot reuse a lock held in the same process", async () => {
    const { acquirePidLock, releasePidLock } = await import("../pid-lock.js");
    await acquirePidLock(home, null);
    try {
      await expect(repair()).rejects.toThrow(/already running/);
      await expect(readFile(recordFile, "utf8")).resolves.toBe(original);
    } finally {
      await releasePidLock(home);
    }
    await expect(repair()).resolves.toEqual({ action: "repaired", threadId });
  });
});
