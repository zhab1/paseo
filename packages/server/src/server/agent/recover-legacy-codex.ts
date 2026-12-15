import { constants } from "node:fs";
import { lstat, open, opendir, realpath, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { hostname, userInfo, type UserInfo } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { resolveConfigFromPersisted } from "../config.js";
import { readPersistedConfig } from "../persisted-config.js";
import { acquirePidLock, releasePidLock } from "../pid-lock.js";
import { writeFileAtomic } from "../atomic-file.js";
import { parseStoredAgentRecord, type StoredAgentRecord } from "./agent-storage.js";
import { createProviderEnv, type ProviderRuntimeSettings } from "./provider-launch-config.js";

const Guid = z.guid();
const MAX_LOG_BYTES = 128 * 1024 * 1024;
const MAX_AGENT_BYTES = 64 * 1024 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_ENTRIES = 20_000;

type LocalAccount = Pick<UserInfo<string>, "uid" | "gid" | "homedir">;

interface RepairInput {
  home: string;
  codexHome: string;
  agentId: string;
  threadId?: string;
  apply: boolean;
}

interface Binding {
  agentId: string;
  threadId: string;
}

export interface LegacyCodexRecoveryResult {
  action: "verified" | "repaired" | "already-repaired";
  threadId: string;
}

type Evidence = Map<string, string>;

async function fingerprint(file: string): Promise<string> {
  try {
    const info = await lstat(file, { bigint: true });
    return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

async function observeEvidence(evidence: Evidence, file: string): Promise<void> {
  const current = await fingerprint(file);
  const previous = evidence.get(file);
  if (previous !== undefined && previous !== current) {
    throw new Error("Recovery evidence changed while verifying it. Retry the preview.");
  }
  evidence.set(file, current);
}

async function checkEvidence(evidence: Evidence): Promise<void> {
  for (const [file, before] of evidence) {
    if ((await fingerprint(file)) !== before) {
      throw new Error("Recovery evidence changed while verifying it. Retry the preview.");
    }
  }
}

interface RepairRecord {
  file: string;
  mode: number;
  raw: Record<string, unknown>;
  record: StoredAgentRecord;
}

function parseEvidenceJson(text: string, evidence: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ${evidence}`);
  }
}

function ownsNativeId(record: StoredAgentRecord, threadId: string): boolean {
  return [
    record.persistence?.sessionId,
    record.persistence?.nativeHandle,
    record.runtimeInfo?.sessionId,
  ].some((id) => typeof id === "string" && id.toLowerCase() === threadId);
}

async function checkOwnedDirectory(directory: string, account: LocalAccount): Promise<void> {
  const info = await stat(directory);
  if (
    !info.isDirectory() ||
    info.uid !== account.uid ||
    info.mode & 0o002 ||
    (info.mode & 0o020 && info.gid !== account.gid) ||
    (await realpath(directory)) !== directory
  ) {
    throw new Error("Recovery requires an owned, non-symlinked local directory");
  }
}

async function openOwnedFile(
  file: string,
  account: LocalAccount,
  privateHome = false,
): Promise<{ handle: FileHandle; size: number; mode: number }> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.uid !== account.uid ||
      info.nlink !== 1 ||
      (!privateHome && (info.mode & 0o002 || (info.mode & 0o020 && info.gid !== account.gid)))
    ) {
      throw new Error("Recovery evidence is not an owned local file");
    }
    return { handle, size: info.size, mode: info.mode & 0o777 };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function findRepairRecord(
  directory: string,
  input: Binding,
  account: LocalAccount,
  evidence: Evidence,
): Promise<RepairRecord> {
  let budget = MAX_AGENT_BYTES;
  let entries = MAX_ENTRIES;
  let target: RepairRecord | undefined;

  async function scan(dir: string, nested: boolean): Promise<void> {
    await observeEvidence(evidence, dir);
    await checkOwnedDirectory(dir, account);
    for await (const entry of await opendir(dir)) {
      if (--entries < 0) throw new Error("Agent records exceed the recovery scan limit");
      const file = path.join(dir, entry.name);
      if (!nested && entry.isDirectory()) {
        await scan(file, true);
        continue;
      }
      if (!entry.name.endsWith(".json")) continue;
      const { handle, size, mode } = await openOwnedFile(file, account, true);
      try {
        budget -= size;
        if (size > MAX_JSON_BYTES || budget < 0) {
          throw new Error("Agent records exceed the recovery scan limit");
        }
        const contents = Buffer.alloc(size);
        if ((await handle.read(contents, 0, size, 0)).bytesRead !== size) {
          throw new Error("Agent record changed during recovery");
        }
        const raw = parseEvidenceJson(contents.toString("utf8"), "stored agent record");
        const record = parseStoredAgentRecord(raw);
        if (record.id.toLowerCase() === input.agentId) {
          if (target || record.id !== input.agentId || entry.name !== `${record.id}.json`) {
            throw new Error("Ambiguous Paseo agent record");
          }
          await observeEvidence(evidence, file);
          target = { file, mode, raw: raw as Record<string, unknown>, record };
        } else if (ownsNativeId(record, input.threadId)) {
          throw new Error("Native thread is already bound to another Paseo agent");
        }
      } finally {
        await handle.close();
      }
    }
  }

  await scan(directory, false);
  if (!target) throw new Error("Paseo agent not found");
  return target;
}

function readTurnBinding(line: string): Record<string, unknown> | null {
  if (!line.includes("Starting Codex app-server turn")) return null;
  const event = parseEvidenceJson(line, "daemon log") as Record<string, unknown> | null;
  return event?.module === "agent" &&
    event.provider === "codex" &&
    event.msg === "Starting Codex app-server turn"
    ? event
    : null;
}

async function scanDaemonLog(
  handle: FileHandle,
  size: number,
  visit: (event: Record<string, unknown>) => void,
): Promise<void> {
  const stream = handle.createReadStream({ end: size - 1, autoClose: false, encoding: "utf8" });
  let remainder = "";
  for await (const chunk of stream) {
    const lines = (remainder + chunk).split("\n");
    remainder = lines.pop() ?? "";
    if (remainder.length > MAX_JSON_BYTES) throw new Error("Daemon log entry is too large");
    for (const line of lines) {
      const event = readTurnBinding(line);
      if (event) visit(event);
    }
  }
  if (remainder) throw new Error("Daemon log ended with an incomplete entry. Retry the preview.");
}

async function scanDaemonLogs(
  logPath: string,
  account: LocalAccount,
  evidence: Evidence,
  visit: (event: Record<string, unknown>) => void,
): Promise<void> {
  const directory = path.dirname(logPath);
  const filename = path.basename(logPath);
  await observeEvidence(evidence, directory);
  await checkOwnedDirectory(directory, account);
  let budget = MAX_LOG_BYTES;
  let entries = MAX_ENTRIES;
  for await (const entry of await opendir(directory)) {
    if (--entries < 0) throw new Error("Daemon logs exceed the recovery scan limit");
    // rotating-file-stream's default name is YYYYMMDD-HHMM-NN-<filename>.
    if (
      entry.name !== filename &&
      !(/^\d{8}-\d{4}-\d{2,}-/.test(entry.name) && entry.name.endsWith(`-${filename}`))
    ) {
      continue;
    }

    const file = path.join(directory, entry.name);
    await observeEvidence(evidence, file);
    const { handle, size } = await openOwnedFile(file, account, true);
    try {
      budget -= size;
      if (budget < 0) throw new Error("Daemon logs exceed the recovery scan limit");
      if (size) await scanDaemonLog(handle, size, visit);
    } finally {
      await handle.close();
    }
  }
}

async function resolveDaemonBinding(
  logPath: string,
  input: RepairInput,
  account: LocalAccount,
  evidence: Evidence,
): Promise<Binding> {
  let threadId = input.threadId;
  let matched = false;
  const currentHost = hostname();

  const check = (event: Record<string, unknown>) => {
    if (event.agentId !== input.agentId) {
      if (threadId && event.threadId === threadId) {
        throw new Error("Daemon logs contain conflicting native thread ownership");
      }
      return;
    }
    if (event.hostname !== currentHost) {
      throw new Error("Daemon log event does not match this host identity");
    }
    if (!isExactGuid(event.threadId) || (threadId && event.threadId !== threadId)) {
      throw new Error("Daemon logs contain conflicting native thread ownership");
    }
    threadId = event.threadId;
    matched = true;
  };

  await scanDaemonLogs(logPath, account, evidence, check);
  if (!threadId || !matched) {
    throw new Error(
      "The retained daemon logs do not prove which Codex thread belongs to this Paseo chat. " +
        "Look for an original or rotated daemon log from the original Linux host with a turn record that names both the Paseo agent ID and Codex thread UUID. " +
        "The Codex directory alone is insufficient to identify the chat. Keep the existing daemon logs, saved Paseo chat, and native Codex files intact, even if the matching log is unavailable.",
    );
  }
  // With an inferred ID, earlier entries must also be checked for another owner.
  if (!input.threadId) await scanDaemonLogs(logPath, account, evidence, check);
  return { agentId: input.agentId, threadId };
}

async function checkNativeThread(
  home: string,
  threadId: string,
  account: LocalAccount,
): Promise<void> {
  const databasePath = path.join(home, "state_5.sqlite");
  const { handle: index } = await openOwnedFile(databasePath, account);
  await index.close();
  const db = new DatabaseSync(databasePath, { readOnly: true });
  let row: Record<string, unknown> | undefined;
  try {
    row = db
      .prepare(
        "SELECT rollout_path, agent_path, attached_thread_parent_id FROM threads WHERE id = ?",
      )
      .get(threadId);
  } finally {
    db.close();
  }
  if (typeof row?.rollout_path !== "string" || row.agent_path || row.attached_thread_parent_id) {
    throw new Error("Native account index does not contain the requested root thread");
  }

  await checkNativeRollout(row.rollout_path, home, threadId, account);
}

async function checkNativeRollout(
  rollout: string,
  home: string,
  threadId: string,
  account: LocalAccount,
): Promise<void> {
  const relative = path.relative(home, rollout);
  if (
    !path.isAbsolute(rollout) ||
    !/^(?:sessions|archived_sessions)[/]/.test(relative) ||
    !relative.endsWith(`-${threadId}.jsonl`) ||
    (await realpath(rollout)) !== rollout
  ) {
    throw new Error("Native transcript is outside the selected Codex account");
  }
  for (
    let directory = path.dirname(rollout);
    directory !== home;
    directory = path.dirname(directory)
  ) {
    await checkOwnedDirectory(directory, account);
  }
  const { handle, size } = await openOwnedFile(rollout, account);
  try {
    const prefix = Buffer.alloc(Math.min(MAX_JSON_BYTES, size));
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
    const end = prefix.subarray(0, bytesRead).indexOf(10);
    if (end < 0 || size <= end + 1) throw new Error("Native transcript has no saved history");
    const meta = parseEvidenceJson(
      prefix.subarray(0, end).toString("utf8"),
      "native transcript metadata",
    ) as { type?: unknown; payload?: { id?: unknown; source?: unknown } } | null;
    const source = meta?.payload?.source;
    if (
      meta?.type !== "session_meta" ||
      meta.payload?.id !== threadId ||
      !source ||
      (typeof source === "object" && Object.hasOwn(source, "subagent"))
    ) {
      throw new Error("Native transcript metadata does not match the requested root thread");
    }
  } finally {
    await handle.close();
  }
}

function checkTargetRecord(record: StoredAgentRecord, threadId: string): boolean {
  const runtime = record.runtimeInfo;
  const existing = record.persistence;
  const alreadyRepaired =
    existing?.provider === "codex" &&
    existing.sessionId === threadId &&
    existing.nativeHandle === threadId &&
    runtime?.sessionId === threadId;
  if (
    record.provider !== "codex" ||
    runtime?.provider !== "codex" ||
    (!alreadyRepaired && (existing || runtime.sessionId !== null))
  ) {
    throw new Error("Agent does not have a legacy missing Codex handle");
  }
  return alreadyRepaired;
}

function checkCodexAccount(
  record: StoredAgentRecord,
  settings: ProviderRuntimeSettings | undefined,
  codexHome: string,
  account: LocalAccount,
): void {
  const originalHome =
    record.launchEnv?.CODEX_HOME ?? path.join(record.launchEnv?.HOME ?? account.homedir, ".codex");
  const environment = createProviderEnv({
    runtimeSettings: settings,
    overlays: [record.launchEnv],
  });
  const effectiveHome =
    environment.CODEX_HOME ?? path.join(environment.HOME ?? account.homedir, ".codex");
  if (
    settings?.command ||
    ![originalHome, effectiveHome].every(
      (candidate) => path.isAbsolute(candidate) && path.resolve(candidate) === codexHome,
    ) ||
    environment.CODEX_SQLITE_HOME
  ) {
    throw new Error("Selected Codex account does not match the saved agent's launch configuration");
  }
}

function isExactGuid(value: unknown): value is string {
  return (
    typeof value === "string" && value === value.toLowerCase() && Guid.safeParse(value).success
  );
}

async function inspectRecovery(
  input: RepairInput,
  home: string,
  codexHome: string,
  account: LocalAccount,
): Promise<LegacyCodexRecoveryResult> {
  const evidence: Evidence = new Map();
  await observeEvidence(evidence, path.join(home, "config.json"));
  const config = resolveConfigFromPersisted(home, readPersistedConfig(home));
  const logPath = path.resolve(home, config.log?.file?.path ?? "daemon.log");
  if (!logPath.startsWith(`${home}${path.sep}`)) {
    throw new Error("Recovery requires log evidence inside the private daemon home");
  }

  const binding = await resolveDaemonBinding(logPath, input, account, evidence);
  const { threadId } = binding;
  const { record, raw, file, mode } = await findRepairRecord(
    config.agentStoragePath,
    binding,
    account,
    evidence,
  );
  const alreadyRepaired = checkTargetRecord(record, threadId);
  checkCodexAccount(record, config.agentProviderSettings?.codex, codexHome, account);
  await checkNativeThread(codexHome, threadId, account);
  await checkEvidence(evidence);

  if (alreadyRepaired) return { action: "already-repaired", threadId };
  if (!input.apply) return { action: "verified", threadId };

  await writeFileAtomic(
    file,
    JSON.stringify(
      {
        ...raw,
        persistence: { provider: "codex", sessionId: threadId, nativeHandle: threadId },
        runtimeInfo: { ...(raw.runtimeInfo as object), sessionId: threadId },
      },
      null,
      2,
    ),
    undefined,
    mode,
  );
  return { action: "repaired", threadId };
}

/** Preview is read-only. Apply takes the daemon lock so a snapshot cannot race the repair. */
export async function recoverLegacyCodexHandle(
  input: RepairInput,
): Promise<LegacyCodexRecoveryResult> {
  if (process.platform !== "linux") {
    throw new Error("Legacy Codex recovery requires a Linux daemon home");
  }
  if (
    !isExactGuid(input.agentId) ||
    (input.threadId !== undefined && !isExactGuid(input.threadId))
  ) {
    throw new Error("Recovery requires exact lowercase Paseo agent and Codex thread UUIDs");
  }
  if (input.apply && !input.threadId) {
    throw new Error("Use --thread-id with the verified native thread UUID when applying a repair");
  }
  if (!path.isAbsolute(input.codexHome)) {
    throw new Error("Use the absolute original Codex account home");
  }
  const account = userInfo();
  const home = await realpath(input.home);
  const codexHome = path.resolve(input.codexHome);
  await checkOwnedDirectory(home, account);
  if ((await stat(home)).mode & 0o077) {
    throw new Error("Recovery requires a private Paseo daemon home");
  }
  await checkOwnedDirectory(codexHome, account);

  if (!input.apply) return inspectRecovery(input, home, codexHome, account);
  await acquirePidLock(home, null, { exclusive: true });
  try {
    return await inspectRecovery(input, home, codexHome, account);
  } finally {
    await releasePidLock(home);
  }
}
