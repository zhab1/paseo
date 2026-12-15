import { z } from "zod";
import type {
  CodexThreadForkParams,
  CodexThreadForkResponse,
  CodexThreadRollbackParams,
  CodexThreadRollbackResponse,
} from "./app-server-transport.js";
import {
  parseCodexThreadForkResponse,
  parseCodexThreadRollbackResponse,
} from "./app-server-transport.js";
import { readCodexThreadHistoryMode } from "./thread-history.js";
import { openCodexHistory } from "./history-reader.js";
import type { ConversationRewindCut } from "../../agent-sdk-types.js";

export interface CodexRewindClient {
  forkThread?(params: CodexThreadForkParams): Promise<CodexThreadForkResponse>;
  rollbackThread?(params: CodexThreadRollbackParams): Promise<CodexThreadRollbackResponse>;
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
}

export interface CodexUserMessageTurn {
  messageId: string;
  /** The native turn the message started or joined; null when Codex did not say. */
  turnId: string | null;
}

export interface CodexUserMessageTurnIndex {
  resolve(messageId: string): { index: number; turnId: string | null } | null;
  count(): number;
  /** The thread's user messages, in order. A steered message shares its native turn's id. */
  list(): readonly CodexUserMessageTurn[];
}

/**
 * What the provider kept, given the first user message the rewind removed. Codex removes whole
 * native turns, so a steered target takes the earlier messages of its turn with it.
 */
function rewindCut(
  messages: readonly CodexUserMessageTurn[],
  targetIndex: number,
  firstRemoved: number,
): ConversationRewindCut {
  if (firstRemoved === targetIndex) return { kind: "at_target" };
  return { kind: "after", retainedMessageId: messages[firstRemoved - 1]?.messageId ?? null };
}

/** The index of the first message in the native turn of `messages[index]`. */
export function codexTurnStart(messages: readonly CodexUserMessageTurn[], index: number): number {
  const turnId = messages[index]?.turnId ?? null;
  if (turnId === null) return index;
  let start = index;
  while (start > 0 && messages[start - 1]!.turnId === turnId) start -= 1;
  return start;
}

async function forkCodexThread(
  client: CodexRewindClient,
  params: CodexThreadForkParams,
): Promise<CodexThreadForkResponse> {
  if (client.forkThread) {
    return client.forkThread(params);
  }
  return parseCodexThreadForkResponse(await client.request("thread/fork", params));
}

async function rollbackCodexThread(
  client: CodexRewindClient,
  params: CodexThreadRollbackParams,
): Promise<CodexThreadRollbackResponse> {
  if (client.rollbackThread) {
    return client.rollbackThread(params);
  }
  return parseCodexThreadRollbackResponse(await client.request("thread/rollback", params));
}

const NativeUserMessage = z.object({
  type: z.enum(["userMessage", "user_message"]),
  id: z.string().min(1),
});
const RollbackTurns = z.array(z.object({ items: z.array(z.unknown()) }));

async function verifyLegacyRollbackBoundary(
  client: CodexRewindClient,
  thread: CodexThreadRollbackResponse["thread"],
  retainedId: string | null,
): Promise<void> {
  const turns = RollbackTurns.safeParse(thread.turns);
  if (turns.success) {
    const retained = turns.data
      .flatMap(({ items }) => items)
      .map((item) => NativeUserMessage.safeParse(item))
      .findLast((item) => item.success);
    if ((retained?.data.id ?? null) === retainedId) return;
  }
  const history = await openCodexHistory(client, thread.id);
  for await (const { item } of history.items) {
    const prompt = NativeUserMessage.safeParse(item);
    if (!prompt.success) continue;
    if (prompt.data.id === retainedId) return;
    throw new Error("Codex legacy rollback retained a different prompt");
  }
  if (retainedId !== null || history.nextCursor)
    throw new Error("Codex legacy rollback did not verify the retained prompt");
}

export async function revertCodexConversation(input: {
  client: CodexRewindClient;
  threadId: string | null;
  messageId: string;
  cwd?: string | null;
  model?: string | null;
  serviceTier?: string | null;
  config?: Record<string, unknown> | null;
  developerInstructions?: string;
  userMessageTurns: CodexUserMessageTurnIndex;
  threadRollbackAvailable: boolean;
  setThreadId: (threadId: string) => void | Promise<void>;
}): Promise<ConversationRewindCut> {
  if (!input.threadId) {
    throw new Error("Codex thread is not ready for rewind");
  }

  const targetTurn = input.userMessageTurns.resolve(input.messageId);
  if (targetTurn === null) {
    throw new Error(`Codex could not find user message ${input.messageId} in the current thread`);
  }

  const messages = input.userMessageTurns.list();
  const currentUserTurnCount = input.userMessageTurns.count();
  if (targetTurn.index >= currentUserTurnCount) {
    throw new Error(`Codex user message ${input.messageId} is outside the current thread`);
  }
  const firstRemoved = codexTurnStart(messages, targetTurn.index);

  // Codex does not carry the parent thread's config into a fork; without it the
  // forked thread falls back to the default model provider.
  const forkParams: CodexThreadForkParams = {
    threadId: input.threadId,
    cwd: input.cwd ?? null,
    model: input.model ?? null,
    serviceTier: input.serviceTier ?? null,
    ...(input.config ? { config: input.config } : {}),
    ...(input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
    // Paseo re-reads the rewound thread through paged history, not the fork reply.
    excludeTurns: true,
    persistExtendedHistory: true,
  };

  if (
    !input.threadRollbackAvailable ||
    (await readCodexThreadHistoryMode(input.client, input.threadId)) === "paginated"
  ) {
    if (!targetTurn.turnId) {
      throw new Error(`Codex could not find the turn containing user message ${input.messageId}`);
    }
    const forked = await forkCodexThread(input.client, {
      ...forkParams,
      beforeTurnId: targetTurn.turnId,
    });
    await input.setThreadId(forked.thread.id);
    return rewindCut(messages, targetTurn.index, firstRemoved);
  }

  // Legacy threads on Codex before 0.156 fork and then roll back. Fork is
  // non-destructive: the old thread file stays on disk and remains
  // recoverable with `codex resume <old-uuid>` if the rewind target was wrong.
  const forked = await forkCodexThread(input.client, forkParams);
  const forkedThreadId = forked.thread.id;

  // Codex rollback is chat-only by design. File edits from rewound turns stay
  // on disk; a future file primitive would be a separate capability.
  const rolledBack = await rollbackCodexThread(input.client, {
    threadId: forkedThreadId,
    numTurns: messages.length - firstRemoved,
  });
  if (rolledBack.thread.id !== forkedThreadId)
    throw new Error("Codex legacy rollback returned a different thread");
  await verifyLegacyRollbackBoundary(
    input.client,
    rolledBack.thread,
    messages[firstRemoved - 1]?.messageId ?? null,
  );
  await input.setThreadId(rolledBack.thread.id);
  return rewindCut(messages, targetTurn.index, firstRemoved);
}
