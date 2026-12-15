import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import pino from "pino";
import { expect, test } from "vitest";

import { AgentStorage, type StoredAgentRecord } from "./agent/agent-storage.js";
import type { AgentClient, AgentSession, AgentStreamEvent } from "./agent/agent-sdk-types.js";
import { CodexAppServerAgentSession } from "./agent/providers/codex-app-server-agent.js";
import { createFakeCodexAppServer } from "./agent/providers/codex/test-utils/fake-app-server.js";
import { wrapSessionProvider } from "./agent/provider-registry.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/paseo-daemon.js";
import {
  getGitCommandMetrics,
  startGitCommandMetrics,
  stopGitCommandMetrics,
} from "../utils/run-git-command.js";

function storedAgentRecord(
  id: string,
  cwd: string,
  provider: string,
  lastStatus: StoredAgentRecord["lastStatus"],
  overrides: Partial<StoredAgentRecord> = {},
): StoredAgentRecord {
  const timestamp = "2026-09-01T00:00:00.000Z";
  return {
    id,
    provider,
    cwd,
    createdAt: timestamp,
    updatedAt: timestamp,
    labels: {},
    lastStatus,
    config: null,
    persistence: { provider, sessionId: id },
    lastError: null,
    archivedAt: null,
    ...overrides,
  };
}

async function closeRecoveryFixture(
  daemon: TestPaseoDaemon,
  paseoHomeRoot: string,
  agentCwd: string,
  afterStop?: () => void,
): Promise<void> {
  let removableCwd = agentCwd;
  const stoppingAt = performance.now();
  try {
    // Test the daemon shutdown itself; the generic test handle suppresses stop errors.
    await daemon.daemon.stop();
    afterStop?.();
    if (process.platform === "win32") {
      const releasedCwd = `${agentCwd}-released`;
      // Renaming establishes that Windows has released the directory before removal retries.
      await rename(agentCwd, releasedCwd);
      removableCwd = releasedCwd;
      console.info(
        "Crash recovery working directory released: %d ms after shutdown began",
        Math.round(performance.now() - stoppingAt),
      );
    }
  } finally {
    await Promise.all([
      removeRecoveryDirectory(removableCwd, "agent working directory"),
      removeRecoveryDirectory(paseoHomeRoot, "daemon home"),
      removeRecoveryDirectory(daemon.workDir, "daemon working directory"),
    ]);
  }
}

async function removeRecoveryDirectory(directory: string, label: string): Promise<void> {
  const startedAt = performance.now();
  let initialRemoval = "available";
  try {
    await rm(directory, { recursive: true, force: true });
  } catch (error) {
    initialRemoval = (error as NodeJS.ErrnoException).code ?? "unknown error";
    if (process.platform !== "win32" || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(initialRemoval))
      throw error;
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } finally {
    if (process.platform === "win32") {
      console.info(
        "Crash recovery teardown %s: %d ms, initial removal %s",
        label,
        Math.round(performance.now() - startedAt),
        initialRemoval,
      );
    }
  }
}

test("recovers only crash-interrupted Codex-backed agents without a client connection", async () => {
  const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-crash-recovery-"));
  const paseoHome = path.join(paseoHomeRoot, ".paseo");
  const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-crash-agent-"));
  await mkdir(paseoHome, { recursive: true });

  const resumableId = "00000000-0000-4000-8000-000000000401";
  const nativeId = "native-codex-thread";
  const failedId = "00000000-0000-4000-8000-000000000402";
  const customId = "00000000-0000-4000-8000-000000000410";
  const customProvider = "custom-codex";
  const customNativeId = "custom-codex-thread";
  const records: StoredAgentRecord[] = [
    storedAgentRecord(resumableId, agentCwd, "codex", "running", {
      persistence: { provider: "codex", sessionId: nativeId },
    }),
    storedAgentRecord(failedId, agentCwd, "codex", "running"),
    storedAgentRecord(customId, agentCwd, customProvider, "running", {
      persistence: { provider: customProvider, sessionId: customNativeId },
    }),
    storedAgentRecord("00000000-0000-4000-8000-000000000411", agentCwd, customProvider, "idle"),
    storedAgentRecord("00000000-0000-4000-8000-000000000412", agentCwd, customProvider, "running", {
      archivedAt: "2026-09-01T00:00:00.000Z",
    }),
    storedAgentRecord("00000000-0000-4000-8000-000000000413", agentCwd, customProvider, "running", {
      persistence: { provider: "codex", sessionId: "mismatched-thread" },
    }),
    storedAgentRecord(
      "00000000-0000-4000-8000-000000000414",
      agentCwd,
      "unregistered-codex",
      "running",
    ),
    storedAgentRecord("00000000-0000-4000-8000-000000000403", agentCwd, "codex", "idle"),
    storedAgentRecord("00000000-0000-4000-8000-000000000407", agentCwd, "codex", "closed"),
    storedAgentRecord("00000000-0000-4000-8000-000000000408", agentCwd, "codex", "error"),
    storedAgentRecord("00000000-0000-4000-8000-000000000404", agentCwd, "codex", "running", {
      archivedAt: "2026-09-01T00:00:00.000Z",
    }),
    storedAgentRecord("00000000-0000-4000-8000-000000000405", agentCwd, "claude", "running"),
    storedAgentRecord("00000000-0000-4000-8000-000000000406", agentCwd, "codex", "running", {
      persistence: null,
    }),
  ];
  const storage = new AgentStorage(path.join(paseoHome, "agents"), pino({ level: "silent" }));
  await Promise.all(records.map((record) => storage.upsert(record)));
  await storage.flush();

  const clients = createTestAgentClients();
  const baseCodex = clients.codex;
  if (!baseCodex) throw new Error("Expected fake Codex client");
  let releaseResume!: () => void;
  let announceResume!: () => void;
  const resumeGate = new Promise<void>((resolve) => {
    releaseResume = resolve;
  });
  const resumeStarted = new Promise<void>((resolve) => {
    announceResume = resolve;
  });
  const attemptedSessions: string[] = [];
  const codexClient: AgentClient = {
    provider: baseCodex.provider,
    capabilities: baseCodex.capabilities,
    createSession: (...args) => baseCodex.createSession(...args),
    resumeSession: async (...args): Promise<AgentSession> => {
      const [handle] = args;
      attemptedSessions.push(handle.sessionId);
      if (handle.sessionId === failedId) throw new Error("expected recovery failure");
      announceResume();
      await resumeGate;
      return baseCodex.resumeSession(...args);
    },
    fetchCatalog: (...args) => baseCodex.fetchCatalog(...args),
    isAvailable: (...args) => baseCodex.isAvailable(...args),
  };

  const daemonHandle = await createTestPaseoDaemon({
    paseoHomeRoot,
    cleanup: false,
    agentClients: {
      ...clients,
      codex: codexClient,
      [customProvider]: {
        ...codexClient,
        provider: customProvider,
        resumeSession: async (...args) =>
          wrapSessionProvider(customProvider, await codexClient.resumeSession(...args)),
      },
    },
    providerOverrides: { [customProvider]: { extends: "codex", label: "Custom Codex" } },
  });
  try {
    await resumeStarted;
    const health = await fetch(`http://127.0.0.1:${daemonHandle.port}/api/health`);
    expect(health.ok).toBe(true);
    expect(daemonHandle.daemon.agentManager.getAgent(resumableId)).toBeNull();

    releaseResume();
    await expect
      .poll(() => daemonHandle.daemon.agentManager.getAgent(resumableId))
      .toMatchObject({
        id: resumableId,
        provider: "codex",
        persistence: { provider: "codex", sessionId: nativeId },
      });
    await expect
      .poll(() => daemonHandle.daemon.agentManager.getAgent(customId))
      .toMatchObject({
        id: customId,
        provider: customProvider,
        persistence: { provider: customProvider, sessionId: customNativeId },
      });
    const stored = await daemonHandle.daemon.agentStorage.get(customId);
    expect(stored).toMatchObject({
      provider: customProvider,
      persistence: { provider: customProvider, sessionId: customNativeId },
    });
  } finally {
    releaseResume();
    await closeRecoveryFixture(daemonHandle, paseoHomeRoot, agentCwd);
  }
  expect(attemptedSessions.toSorted()).toEqual([nativeId, failedId, customNativeId].toSorted());
});

test("delivers the native Codex events buffered before crash recovery registers the session", async () => {
  const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-early-recovery-"));
  const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-early-agent-"));
  const agentId = "00000000-0000-4000-8000-000000000415";
  const threadId = "interrupted-thread";
  const turnId = "interrupted-turn";
  const logger = pino({ level: "silent" });
  const storage = new AgentStorage(path.join(paseoHomeRoot, ".paseo", "agents"), logger);
  await storage.upsert(
    storedAgentRecord(agentId, agentCwd, "codex", "running", {
      persistence: { provider: "codex", sessionId: threadId },
    }),
  );
  await storage.flush();

  const appServer = createFakeCodexAppServer({
    "thread/resume": () => ({
      initialTurnsPage: { data: [{ id: "previous-turn", status: "inProgress" }] },
    }),
  });
  const clients = createTestAgentClients();
  const base = clients.codex!;
  const register = Promise.withResolvers<void>();
  const connected = Promise.withResolvers<CodexAppServerAgentSession>();
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot,
    cleanup: false,
    agentClients: {
      ...clients,
      codex: {
        provider: base.provider,
        capabilities: base.capabilities,
        createSession: (...args) => base.createSession(...args),
        fetchCatalog: (...args) => base.fetchCatalog(...args),
        isAvailable: (...args) => base.isAvailable(...args),
        resumeSession: async (handle, overrides) => {
          const codexHome = path.join(paseoHomeRoot, "codex");
          const session = new CodexAppServerAgentSession(
            { ...overrides, cwd: agentCwd, provider: "codex" },
            handle,
            logger,
            async () => appServer.child,
            { codexHome, environment: { CODEX_HOME: codexHome } },
          );
          try {
            await session.connect();
            connected.resolve(session);
            await register.promise;
            return session;
          } catch (error) {
            connected.reject(error);
            await session.close();
            throw error;
          }
        },
      },
    },
  });
  const manager = daemon.daemon.agentManager;
  const events: AgentStreamEvent[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_stream") events.push(event.event);
    },
    { agentId },
  );
  try {
    const session = await connected.promise;
    await expect(appServer.waitForRequest("thread/resume")).resolves.toMatchObject({ threadId });
    appServer.startsTurn({ threadId, turnId });
    await expect.poll(() => session.getActiveTurnId()).toBe(turnId);
    appServer.says({ threadId, itemId: "early-reply", text: "Recovered reply" });
    appServer.completeTurn({ threadId });
    await expect.poll(() => session.getActiveTurnId()).toBeNull();
    expect(manager.getAgent(agentId)).toBeNull();

    register.resolve();
    await expect.poll(() => events.filter(({ type }) => type === "turn_completed")).toHaveLength(1);
    await manager.flush();
    expect(
      events.filter(
        ({ type }) => type === "turn_started" || type === "timeline" || type === "turn_completed",
      ),
    ).toMatchObject([
      { type: "turn_started", provider: "codex", turnId },
      {
        type: "timeline",
        provider: "codex",
        turnId,
        item: { type: "assistant_message", text: "Recovered reply" },
      },
      { type: "turn_completed", provider: "codex", turnId },
    ]);
    expect(manager.getAgent(agentId)).toMatchObject({
      lifecycle: "idle",
      persistence: { provider: "codex", sessionId: threadId },
    });
    appServer.assertNoErrors();
  } finally {
    register.resolve();
    unsubscribe();
    await closeRecoveryFixture(daemon, paseoHomeRoot, agentCwd);
  }
});

test.each([
  { active: true, attempt: 1 },
  { active: false, attempt: 1 },
  ...(process.platform === "win32" ? [{ active: false, attempt: 2 }] : []),
])(
  "native Codex recovery sends a restart prompt only when inactive (active=$active, attempt=$attempt)",
  async ({ active }) => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-native-recovery-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-native-agent-"));
    const agentId = "00000000-0000-4000-8000-000000000409";
    const storage = new AgentStorage(
      path.join(paseoHomeRoot, ".paseo", "agents"),
      pino({ level: "silent" }),
    );
    await storage.upsert(storedAgentRecord(agentId, agentCwd, "codex", "running"));
    await storage.flush();
    const clients = createTestAgentClients();
    const base = clients.codex!;
    let prompts = 0;
    const codex: AgentClient = {
      provider: base.provider,
      capabilities: base.capabilities,
      createSession: (...args) => base.createSession(...args),
      resumeSession: async (...args) => {
        const session = await base.resumeSession(...args);
        session.getActiveTurnId = () => (active ? "native-turn" : null);
        const startTurn = session.startTurn.bind(session);
        session.startTurn = async (...promptArgs) => {
          prompts++;
          return startTurn(...promptArgs);
        };
        return session;
      },
      fetchCatalog: (...args) => base.fetchCatalog(...args),
      isAvailable: (...args) => base.isAvailable(...args),
    };
    startGitCommandMetrics();
    const daemon = await createTestPaseoDaemon({
      paseoHomeRoot,
      cleanup: false,
      resumeOnStartup: true,
      resumePrompt: "Continue",
      agentClients: { ...clients, codex },
    });
    try {
      await expect.poll(() => daemon.daemon.agentManager.getAgent(agentId)?.id).toBe(agentId);
      await expect
        .poll(async () => (await daemon.daemon.agentStorage.get(agentId))?.resumeOnStartup)
        .toBe(false);
      if (active) {
        expect(daemon.daemon.agentManager.getAgent(agentId)?.lifecycle).toBe("running");
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(prompts).toBe(0);
      } else {
        await expect.poll(() => prompts).toBe(1);
      }
    } finally {
      try {
        await closeRecoveryFixture(daemon, paseoHomeRoot, agentCwd, () => {
          const { submissions, commands, pending, active: activeCommands } = getGitCommandMetrics();
          const usesAgentCwd = ({ cwd }: { cwd: string }) => path.relative(agentCwd, cwd) === "";
          const submitted = submissions.filter(usesAgentCwd).length;
          const exited = commands.filter(usesAgentCwd).length;
          if (process.platform === "win32") {
            console.info(
              "Crash recovery shutdown Git commands in working directory: %d/%d exited; scheduler: %d queued, %d active",
              exited,
              submitted,
              pending,
              activeCommands,
            );
          }
          expect(submitted).toBeGreaterThan(0);
          expect(exited).toBe(submitted);
        });
      } finally {
        stopGitCommandMetrics();
      }
    }
  },
);
