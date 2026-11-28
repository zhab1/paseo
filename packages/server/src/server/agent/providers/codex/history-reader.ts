import { z } from "zod";
import { AGENT_TIMELINE_ITEM_LIMIT } from "../../agent-timeline-content.js";
import { resolveCreateAgentTitles } from "../../create-agent-title.js";
import {
  CodexAppServerRpcError,
  CodexAppServerResponseTooLargeError,
} from "./app-server-transport.js";
import { CodexThreadHistoryTooLargeError } from "./thread-history.js";

interface HistoryClient {
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
}

const TurnSchema = z.object({ id: z.string() }).passthrough();
const TurnsPageSchema = z.object({
  data: z.array(TurnSchema),
  nextCursor: z.string().nullable(),
});
const ItemsPageSchema = z.object({
  data: z.array(
    z.object({
      turnId: z.string(),
      item: z.unknown(),
      startedAtMs: z.number().nullable().optional(),
      completedAtMs: z.number().nullable().optional(),
    }),
  ),
  nextCursor: z.string().nullable(),
});
const MetadataSchema = z.object({
  thread: z.object({
    path: z.string().nullable().optional(),
    historyMode: z.string().optional(),
    name: z.string().nullable().optional(),
    preview: z.string().optional(),
    status: z.unknown().optional(),
  }),
});
const PAGE_SIZE = 40;

export const CodexHistoryCursorSchema = z.object({
  nativeCursor: z.string().nullable(),
  turnIndex: z.number().int().nonnegative(),
  legacyItemIndex: z.number().int().nonnegative().optional(),
  // Failed-turn errors already emitted on newer pages, including interleaved items.
  errorTurnIds: z.array(z.string()).optional(),
});
export type CodexHistoryCursor = z.infer<typeof CodexHistoryCursorSchema>;

export type CodexHistoryMetadata = z.infer<typeof MetadataSchema>["thread"];

export async function readCodexHistoryMetadata(
  client: HistoryClient,
  threadId: string,
): Promise<CodexHistoryMetadata> {
  return MetadataSchema.parse(
    await client.request("thread/read", { threadId, includeTurns: false }),
  ).thread;
}

/** Read native pages without retaining the full, unbounded tool-output response. */
export async function openCodexHistory(
  client: HistoryClient,
  threadId: string,
  throughTurnId?: string,
  resume?: CodexHistoryCursor,
  metadata?: CodexHistoryMetadata,
) {
  const thread = metadata ?? (await readCodexHistoryMetadata(client, threadId));
  async function requestPage(method: string, params: Record<string, unknown>) {
    try {
      return await client.request(method, params);
    } catch (error) {
      if (error instanceof CodexAppServerRpcError && error.code === -32601) {
        throw new Error(
          "History restoration requires Codex CLI 0.153.4 or newer. Update Codex and retry.",
          { cause: error },
        );
      }
      throw error;
    }
  }
  const turns = new Map<string, z.infer<typeof TurnSchema>>();
  async function readTurns() {
    let cursor: string | null = null;
    do {
      const page = TurnsPageSchema.parse(
        await requestPage("thread/turns/list", {
          threadId,
          limit: 100,
          sortDirection: "asc",
          itemsView: "notLoaded",
          ...(cursor ? { cursor } : {}),
        }),
      );
      for (const turn of page.data) {
        turns.set(turn.id, turn);
        if (turn.id === throughTurnId) break;
      }
      if (throughTurnId && turns.has(throughTurnId)) break;
      if (page.nextCursor && page.nextCursor === cursor)
        throw new Error("Codex turn cursor did not advance");
      cursor = page.nextCursor;
    } while (cursor);
  }
  await readTurns();
  if (throughTurnId && !turns.has(throughTurnId)) {
    throw new Error("Saved Codex child turn is no longer available");
  }

  let nextCursor: CodexHistoryCursor | null = null;
  // Newest first so reopening does not read every page of a saved conversation.
  // The caller projects/caps each item before reversing this bounded window.
  async function* legacyItems() {
    let remaining = AGENT_TIMELINE_ITEM_LIMIT;
    let cursor: string | null = resume?.nativeCursor ?? null;
    let reachedBoundary = !throughTurnId || resume !== undefined;
    let itemIndex = resume?.legacyItemIndex;
    do {
      let response: unknown;
      try {
        response = await requestPage("thread/turns/list", {
          threadId,
          limit: 1,
          sortDirection: "desc",
          itemsView: "full",
          ...(cursor ? { cursor } : {}),
        });
      } catch (error) {
        if (!(error instanceof CodexAppServerResponseTooLargeError)) throw error;
        throw new CodexThreadHistoryTooLargeError(
          `This Codex thread's history is too large to load in one read. To move it to paginated history, archive this agent, run \`codex migrate-rollouts --apply --thread ${threadId}\` (Codex 0.148 or newer), then unarchive the agent.`,
        );
      }
      const page = TurnsPageSchema.parse(response);
      for (const rawTurn of page.data) {
        const { items: turnItems, ...turn } = TurnSchema.extend({
          items: z.array(z.unknown()),
        }).parse(rawTurn);
        if (turn.id === throughTurnId) reachedBoundary = true;
        if (!reachedBoundary) continue;
        turns.set(turn.id, turn);
        for (let index = itemIndex ?? turnItems.length - 1; index >= 0; index--) {
          yield { turnId: turn.id, item: turnItems[index], turn };
          if (--remaining === 0) {
            nextCursor = page.nextCursor ? { nativeCursor: page.nextCursor, turnIndex: 0 } : null;
            nextCursor =
              index > 0
                ? { nativeCursor: cursor, turnIndex: 0, legacyItemIndex: index - 1 }
                : nextCursor;
            return;
          }
        }
        itemIndex = undefined;
      }
      if (page.nextCursor && page.nextCursor === cursor)
        throw new Error("Codex turn cursor did not advance");
      cursor = page.nextCursor;
    } while (cursor);
    return;
  }

  async function resolveTurn(turnId: string) {
    if (!turns.has(turnId)) await readTurns();
    const turn = turns.get(turnId);
    if (!turn) throw new Error("Codex history turn is no longer available");
    return turn;
  }

  async function readItemsPage(
    turnId: string | undefined,
    cursor: string | null,
    pageSize: number,
    remaining: number,
  ) {
    for (;;) {
      try {
        const response = await requestPage("thread/items/list", {
          threadId,
          ...(turnId ? { turnId } : {}),
          limit: Math.min(pageSize, remaining),
          sortDirection: "desc",
          ...(cursor ? { cursor } : {}),
        });
        return { page: ItemsPageSchema.parse(response), pageSize };
      } catch (error) {
        if (!(error instanceof CodexAppServerResponseTooLargeError)) throw error;
        const attempted = Math.min(pageSize, remaining);
        if (attempted <= 1)
          throw new CodexThreadHistoryTooLargeError(
            "The rest of this Codex thread's history is too large to load.",
          );
        pageSize = Math.max(1, Math.floor(attempted / 2));
      }
    }
  }

  async function* pagedItems() {
    let remaining = AGENT_TIMELINE_ITEM_LIMIT;
    // A deferred child is frozen at its saved completed turn. Native turn filters
    // avoid paging through any newer turns, which belong to another observation.
    const turnIds = throughTurnId ? [...turns.keys()].toReversed() : [undefined];
    for (let turnIndex = resume?.turnIndex ?? 0; turnIndex < turnIds.length; turnIndex++) {
      const turnId = turnIds[turnIndex];
      let cursor: string | null =
        turnIndex === (resume?.turnIndex ?? 0) ? (resume?.nativeCursor ?? null) : null;
      let pageSize = PAGE_SIZE;
      for (;;) {
        const result = await readItemsPage(turnId, cursor, pageSize, remaining);
        const { page } = result;
        pageSize = result.pageSize;
        for (const entry of page.data) {
          const turn = await resolveTurn(entry.turnId);
          yield { ...entry, turn };
          if (--remaining === 0) {
            nextCursor =
              turnIndex + 1 < turnIds.length
                ? { nativeCursor: null, turnIndex: turnIndex + 1 }
                : null;
            nextCursor = page.nextCursor
              ? { nativeCursor: page.nextCursor, turnIndex }
              : nextCursor;
            return;
          }
        }
        if (page.nextCursor && page.nextCursor === cursor)
          throw new Error("Codex item cursor did not advance");
        cursor = page.nextCursor;
        if (!cursor) break;
      }
    }
  }
  return {
    path: thread.path,
    title:
      resolveCreateAgentTitles({
        configTitle: thread.name,
        initialPrompt: thread.preview,
      }).provisionalTitle ?? undefined,
    get nextCursor() {
      return nextCursor;
    },
    get turns() {
      return [...turns.values()];
    },
    items: thread.historyMode === "legacy" ? legacyItems() : pagedItems(),
  };
}
