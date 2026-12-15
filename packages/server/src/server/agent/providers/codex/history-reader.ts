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
const HistoryItemIdSchema = z.object({ id: z.string() });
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

function turnCanBeInFlight(turn: z.infer<typeof TurnSchema>): boolean {
  return (
    turn.completedAt == null &&
    turn.status !== "completed" &&
    turn.status !== "failed" &&
    turn.status !== "interrupted"
  );
}

export const CodexHistoryCursorSchema = z.object({
  nativeCursor: z.string().nullable(),
  turnIndex: z.number().int().nonnegative(),
  nativeMode: z.enum(["legacy", "items"]).optional(),
  legacyItemIndex: z.number().int().nonnegative().optional(),
  legacyBoundary: z
    .object({
      turnId: z.string(),
      itemId: z.string().nullable(),
      withinTurn: z.boolean(),
      turnCursor: z.string().nullable().optional(),
    })
    .optional(),
  legacyThroughTurnId: z.string().optional(),
  // Failed-turn errors already emitted on newer pages, including interleaved items.
  errorTurnIds: z.array(z.string()).optional(),
});
export type CodexHistoryCursor = z.infer<typeof CodexHistoryCursorSchema>;

export type CodexHistoryMetadata = z.infer<typeof MetadataSchema>["thread"];

function migrationBoundary(thread: CodexHistoryMetadata, position: CodexHistoryCursor | undefined) {
  if (!position) return undefined;
  const legacy = thread.historyMode === "legacy";
  if (legacy && position.nativeMode === "items") {
    throw new Error(
      "Saved Codex history position requires the paginated rollout. Restore it and retry.",
    );
  }
  if (legacy || position.nativeMode === "items") return undefined;
  const boundary = position.legacyBoundary;
  if (!boundary || (boundary.withinTurn && !boundary.itemId)) {
    throw new Error(
      "Saved Codex history has no verified migration boundary. Restore the original rollout and retry before migrating.",
    );
  }
  return boundary;
}

function legacyContinuation(
  turnId: string,
  item: unknown,
  index: number,
  cursor: string | null,
  nextTurn: string | null,
): CodexHistoryCursor | null {
  const withinTurn = index > 0;
  if (!withinTurn && !nextTurn) return null;
  const id = HistoryItemIdSchema.safeParse(item);
  return {
    nativeMode: "legacy",
    nativeCursor: withinTurn ? cursor : nextTurn,
    turnIndex: 0,
    ...(withinTurn ? { legacyItemIndex: index - 1 } : {}),
    legacyBoundary: {
      turnId,
      itemId: id.success ? id.data.id : null,
      withinTurn,
      turnCursor: cursor,
    },
  };
}

function legacyStartIndex(
  turnId: string,
  items: readonly unknown[],
  boundary: CodexHistoryCursor["legacyBoundary"],
): number {
  if (!boundary) return items.length - 1;
  if (turnId !== boundary.turnId)
    throw new Error("Saved Codex history boundary moved. Retry the history page.");
  if (!boundary.withinTurn) return -1;
  const indexes = items.flatMap((item, index) => {
    const parsed = HistoryItemIdSchema.safeParse(item);
    return parsed.success && parsed.data.id === boundary.itemId ? [index] : [];
  });
  if (indexes.length !== 1) {
    throw new Error(
      "Saved Codex history boundary item is missing or ambiguous. Restore the rollout and retry.",
    );
  }
  return indexes[0] - 1;
}

interface PagedWindow {
  remaining: number;
  boundaryItem: string | null;
  nextItemsCursor: string | null;
}

function itemsAfterBoundary<T extends { item: unknown }>(items: T[], window: PagedWindow): T[] {
  const { boundaryItem } = window;
  if (!boundaryItem) return items;
  const index = items.findIndex(({ item }) => {
    const id = HistoryItemIdSchema.safeParse(item);
    return id.success && id.data.id === boundaryItem;
  });
  if (index < 0) return [];
  window.boundaryItem = null;
  return items.slice(index + 1);
}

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
  inventory?: Map<string, z.infer<typeof TurnSchema>>,
) {
  const thread = metadata ?? (await readCodexHistoryMetadata(client, threadId));
  const migrated = migrationBoundary(thread, resume);
  const legacyThroughTurnId = migrated?.turnId ?? resume?.legacyThroughTurnId;
  const lastTurnId = legacyThroughTurnId ?? throughTurnId;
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
  const turns = inventory ?? new Map<string, z.infer<typeof TurnSchema>>();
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
        if (turn.id === lastTurnId) break;
      }
      if (lastTurnId && turns.has(lastTurnId)) break;
      if (page.nextCursor && page.nextCursor === cursor)
        throw new Error("Codex turn cursor did not advance");
      cursor = page.nextCursor;
    } while (cursor);
  }
  if (!inventory) await readTurns();
  if (lastTurnId && !turns.has(lastTurnId)) {
    throw new Error(
      legacyThroughTurnId
        ? "Saved Codex history boundary turn is unavailable. Restore the rollout and retry."
        : "Saved Codex child turn is no longer available",
    );
  }

  async function findLegacyTurnCursor(turnId: string, start: string | null) {
    let cursor = start;
    const seen = new Set<string>();
    do {
      const page = TurnsPageSchema.parse(
        await requestPage("thread/turns/list", {
          threadId,
          limit: 1,
          sortDirection: "desc",
          itemsView: "notLoaded",
          ...(cursor ? { cursor } : {}),
        }),
      );
      if (page.data.some((turn) => turn.id === turnId))
        return { cursor, nextCursor: page.nextCursor };
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error("Codex turn cursor did not advance");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return null;
  }

  async function locateLegacyBoundary(boundary: NonNullable<CodexHistoryCursor["legacyBoundary"]>) {
    const start =
      boundary.turnCursor ?? (boundary.withinTurn ? (resume?.nativeCursor ?? null) : null);
    const found =
      (await findLegacyTurnCursor(boundary.turnId, start)) ??
      (start ? await findLegacyTurnCursor(boundary.turnId, null) : null);
    if (!found)
      throw new Error(
        "Saved Codex history boundary turn is unavailable. Restore the rollout and retry.",
      );
    return found;
  }

  async function readFullLegacyTurn(cursor: string | null) {
    try {
      return TurnsPageSchema.parse(
        await requestPage("thread/turns/list", {
          threadId,
          limit: 1,
          sortDirection: "desc",
          itemsView: "full",
          ...(cursor ? { cursor } : {}),
        }),
      );
    } catch (error) {
      if (!(error instanceof CodexAppServerResponseTooLargeError)) throw error;
      throw new CodexThreadHistoryTooLargeError(
        `This Codex thread's history is too large to load in one read. To move it to paginated history, archive this agent, run \`codex migrate-rollouts --apply --thread ${threadId}\` (Codex 0.148 or newer), then unarchive the agent.`,
      );
    }
  }

  let nextCursor: CodexHistoryCursor | null = null;
  async function legacyPageStart() {
    const boundary = resume?.legacyBoundary;
    if (!boundary) {
      if (resume) {
        throw new Error(
          "Saved Codex history has no verified legacy boundary. Restore the rollout and retry.",
        );
      }
      return { cursor: null, boundary: undefined, exhausted: false };
    }
    const found = await locateLegacyBoundary(boundary);
    if (boundary.withinTurn) return { cursor: found.cursor, boundary, exhausted: false };
    return { cursor: found.nextCursor, boundary: undefined, exhausted: found.nextCursor === null };
  }

  // Newest first so reopening does not read every page of a saved conversation.
  // The caller projects/caps each item before reversing this bounded window.
  async function* legacyItems() {
    let remaining = AGENT_TIMELINE_ITEM_LIMIT;
    const start = await legacyPageStart();
    if (start.exhausted) return;
    let { cursor, boundary } = start;
    let reachedBoundary = !throughTurnId || resume !== undefined;
    do {
      const page = await readFullLegacyTurn(cursor);
      for (const rawTurn of page.data) {
        const { items: turnItems, ...turn } = TurnSchema.extend({
          items: z.array(z.unknown()),
        }).parse(rawTurn);
        if (turn.id === throughTurnId) reachedBoundary = true;
        if (!reachedBoundary) continue;
        turns.set(turn.id, turn);
        const itemIndex = legacyStartIndex(turn.id, turnItems, boundary);
        boundary = undefined;
        for (let index = itemIndex; index >= 0; index--) {
          yield {
            turnId: turn.id,
            item: turnItems[index],
            turn,
            inFlight: turnCanBeInFlight(turn) && index === turnItems.length - 1,
          };
          if (--remaining === 0) {
            nextCursor = legacyContinuation(
              turn.id,
              turnItems[index],
              index,
              cursor,
              page.nextCursor,
            );
            return;
          }
        }
      }
      if (page.nextCursor && page.nextCursor === cursor)
        throw new Error("Codex turn cursor did not advance");
      cursor = page.nextCursor;
    } while (cursor);
    if (boundary)
      throw new Error(
        "Saved Codex history boundary turn is unavailable. Restore the rollout and retry.",
      );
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

  async function* pagedTurnItems(
    turnId: string | undefined,
    cursor: string | null,
    window: PagedWindow,
  ) {
    let pageSize = PAGE_SIZE;
    do {
      const result = await readItemsPage(turnId, cursor, pageSize, window.remaining);
      const { page } = result;
      pageSize = result.pageSize;
      window.nextItemsCursor = page.nextCursor;
      for (const entry of itemsAfterBoundary(page.data, window)) {
        const turn = await resolveTurn(entry.turnId);
        yield {
          ...entry,
          turn,
          inFlight: entry.completedAtMs == null && turnCanBeInFlight(turn),
        };
        if (--window.remaining === 0) return;
      }
      if (page.nextCursor && page.nextCursor === cursor)
        throw new Error("Codex item cursor did not advance");
      cursor = page.nextCursor;
    } while (cursor);
    if (window.boundaryItem)
      throw new Error(
        "Saved Codex history boundary item is unavailable. Restore the rollout and retry.",
      );
  }

  async function* pagedItems() {
    // Both a deferred child and a migrated legacy boundary have a fixed last included turn.
    // Per-turn reads cannot repeat newer turns already stored by the legacy reader.
    const turnIds = lastTurnId ? [...turns.keys()].toReversed() : [undefined];
    const firstTurn = migrated ? Number(!migrated.withinTurn) : (resume?.turnIndex ?? 0);
    const window: PagedWindow = {
      remaining: AGENT_TIMELINE_ITEM_LIMIT,
      boundaryItem: migrated?.withinTurn ? migrated.itemId : null,
      nextItemsCursor: null,
    };
    let cursor = migrated ? null : (resume?.nativeCursor ?? null);
    for (let turnIndex = firstTurn; turnIndex < turnIds.length; turnIndex++) {
      yield* pagedTurnItems(turnIds[turnIndex], cursor, window);
      if (window.remaining === 0) {
        const nativeCursor = window.nextItemsCursor;
        if (nativeCursor || turnIndex + 1 < turnIds.length)
          nextCursor = {
            nativeMode: "items",
            nativeCursor,
            turnIndex: nativeCursor ? turnIndex : turnIndex + 1,
            ...(legacyThroughTurnId ? { legacyThroughTurnId } : {}),
          };
        return;
      }
      cursor = null;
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
    turnInventory: turns,
    items: thread.historyMode === "legacy" ? legacyItems() : pagedItems(),
  };
}
