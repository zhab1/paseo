import { ASSISTANT_MESSAGE_BOUNDARY_MARKDOWN } from "../../assistant-message.js";
import type { AgentTimelineRow } from "../../agent-timeline-store-types.js";
import { limitAgentTimelineItemContent } from "../../agent-timeline-content.js";
import {
  TimelineProjection,
  foldEarlierChildReply,
  foldEarlierSubagentCall,
  isStableCodexChildCall,
  type ProjectedTimelineRow,
} from "../../timeline-projection.js";
import type { LegacyChildSpawn, TimelineChild, TimelineEntry, TimelineScope } from "./backend.js";
import { timelineItemIdentity } from "@getpaseo/protocol/timeline-identity";

export function bindLegacyChildSpawn(
  source: TimelineScope,
  child: TimelineChild | null,
  spawn: LegacyChildSpawn,
) {
  const descriptor = child?.descriptor;
  if (
    child?.retired ||
    descriptor?.provider !== spawn.provider ||
    descriptor.parentSubagentId !== (source.subagentId ?? null) ||
    descriptor.toolCallId !== `codex-subagent:${spawn.childId}`
  )
    return null;
  return { ...descriptor, toolCallId: spawn.callId };
}

export function reconcileCompletedNativeReply(
  entry: TimelineEntry,
  readRows: (messageId: string) => readonly ProjectedTimelineRow[],
  isRoot: boolean,
): TimelineEntry | null {
  const { item } = entry;
  if (!entry.completeNativeReply || item.type !== "assistant_message" || !item.messageId) {
    return entry;
  }
  const rows = readRows(item.messageId).filter(
    (row) =>
      row.provider === undefined || entry.provider === undefined || row.provider === entry.provider,
  );
  let prefix = rows
    .map(({ item: saved }) => (saved.type === "assistant_message" ? saved.text : ""))
    .join("");
  if (
    isRoot &&
    !item.text.startsWith(prefix) &&
    prefix.startsWith(ASSISTANT_MESSAGE_BOUNDARY_MARKDOWN)
  ) {
    prefix = prefix.slice(ASSISTANT_MESSAGE_BOUNDARY_MARKDOWN.length);
  }
  if (!item.text.startsWith(prefix) || item.text === prefix) return null;
  const previous = isRoot ? rows.at(-1) : undefined;
  return {
    ...entry,
    ...(previous ? { turnId: previous.turnId } : {}),
    item: limitAgentTimelineItemContent({ ...item, text: item.text.slice(prefix.length) }),
  };
}

/** The source row an entry commits as, at `seq`. */
export function buildSourceRow(
  entry: TimelineEntry,
  seq: number,
  timestamp: string,
): AgentTimelineRow {
  return {
    seq,
    timestamp: entry.timestamp ?? timestamp,
    item: entry.item,
    ...(entry.provider ? { provider: entry.provider } : {}),
    ...(entry.turnId ? { turnId: entry.turnId } : {}),
    ...(entry.providerMessageId ? { providerMessageId: entry.providerMessageId } : {}),
    ...(entry.providerPromptText !== undefined
      ? { providerPromptText: entry.providerPromptText }
      : {}),
    ...(entry.rejected ? { rejected: true } : {}),
    ...(entry.turnMetrics ? { turnMetrics: entry.turnMetrics } : {}),
  };
}

export function projectEarlierHistory(
  entries: readonly TimelineEntry[],
  firstStoredSeq: number,
  findIdentity: (identity: string) => ProjectedTimelineRow | undefined,
  allowSubagentMoves: boolean,
  findChildReplies?: (messageId: string) => readonly ProjectedTimelineRow[],
  legacyChildSpawns: readonly LegacyChildSpawn[] = [],
): {
  firstSeq: number | undefined;
  rows: ProjectedTimelineRow[];
  moves: { previous: ProjectedTimelineRow; row: ProjectedTimelineRow }[];
} {
  const known = new Map<string, { previous: ProjectedTimelineRow; row: ProjectedTimelineRow }>();
  const earlier = entries.filter(({ item }) => {
    const identity = timelineItemIdentity(item);
    if (identity === null) return true;
    const previous = known.get(identity)?.previous ?? findIdentity(identity);
    if (!previous) return true;
    if (
      !allowSubagentMoves ||
      !isStableCodexChildCall(item) ||
      !isStableCodexChildCall(previous.item)
    )
      return false;
    known.set(identity, { previous, row: previous });
    return true;
  });
  const firstSeq = firstStoredSeq - earlier.length;
  if (firstSeq < 1) throw new Error("Timeline has no sequence headroom for older history");
  const timestamp = new Date().toISOString();
  const source = earlier.map((entry, index) => buildSourceRow(entry, firstSeq + index, timestamp));
  const additionalMoves: { previous: ProjectedTimelineRow; row: ProjectedTimelineRow }[] = [];
  const legacyRows = new Map<string, ProjectedTimelineRow[]>();
  for (const spawn of legacyChildSpawns) {
    const previous = findIdentity(`codex-subagent:${spawn.childId}`);
    if (
      !allowSubagentMoves ||
      previous?.provider !== spawn.provider ||
      !isStableCodexChildCall(previous.item)
    )
      continue;
    const rows = legacyRows.get(spawn.callId) ?? [];
    rows.push(previous);
    legacyRows.set(spawn.callId, rows);
  }
  const foldedReplies = new Set<string>();
  const rows = new TimelineProjection(source)
    .getRows()
    .toReversed()
    .filter((row) => {
      if (row.item.type === "assistant_message" && row.item.messageId && findChildReplies) {
        const id = row.item.messageId;
        const replies = foldedReplies.has(id) ? [] : findChildReplies(id);
        if (replies.length > 0) {
          const folded = foldEarlierChildReply(row, replies);
          for (const previous of replies) additionalMoves.push({ previous, row: folded });
          foldedReplies.add(id);
          return false;
        }
      }
      const identity = timelineItemIdentity(row.item);
      const existing = identity === null ? undefined : known.get(identity);
      const aliases = identity === null ? undefined : legacyRows.get(identity);
      if (aliases?.length && isStableCodexChildCall(row.item)) {
        legacyRows.delete(identity!);
        const previousRows = existing ? [...aliases, existing.previous] : aliases;
        const folded = previousRows
          .toSorted((a, b) => a.seqEnd - b.seqEnd)
          .reduce((anchor, previous) => foldEarlierSubagentCall(anchor, previous) ?? anchor, row);
        for (const previous of previousRows) additionalMoves.push({ previous, row: folded });
        return false;
      }
      if (!existing) return true;
      const folded = foldEarlierSubagentCall(row, existing.row);
      if (!folded) return true;
      existing.row = folded;
      return false;
    });
  const moves = [
    ...[...known.values()].filter(({ previous, row }) => previous !== row),
    ...additionalMoves,
  ];
  rows.push(...new Set(moves.map(({ row }) => row)));
  rows.sort((a, b) => a.seqStart - b.seqStart);
  return { firstSeq: source[0]?.seq, rows, moves };
}
