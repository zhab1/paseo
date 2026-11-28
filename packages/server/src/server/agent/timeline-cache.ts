import { mkdir, open, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { timelineItemIdentity } from "@getpaseo/protocol/timeline-identity";
import { continuesTimelineTurn, isTimelineTurnTrigger } from "@getpaseo/protocol/timeline-turn";
import type { AgentMetric } from "./agent-sdk-types.js";
import { materializeTimelinePage } from "./agent-timeline-content.js";
import type { AgentTimelinePageBudget, AgentTimelineRow } from "./agent-timeline-store-types.js";
import {
  TimelineProjection,
  selectProjectedEntriesPage,
  type ProjectedTimelineRow,
  type TimelineSeqRange,
  type TimelineLimitDirection,
  type ProjectedTimelinePageSelection,
} from "./timeline-projection.js";

function continuesCachedTurn(
  previous: Record<string, unknown>,
  current: Record<string, unknown>,
): boolean {
  return continuesTimelineTurn(
    typeof previous.turn_id === "string" ? previous.turn_id : undefined,
    typeof current.turn_id === "string" ? current.turn_id : undefined,
    Number(current.turn_trigger) === 1,
  );
}

/** Disposable projection cache. Native provider histories remain the source of truth. */
export class TimelineCache {
  readonly db: DatabaseSync;

  static async create(path: string): Promise<TimelineCache> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // No cache data survives a worker. Recreate even an interrupted/corrupt file.
    await rm(path, { force: true });
    // Reserve a private file before SQLite opens it, independently of the worker's umask.
    const file = await open(path, "wx", 0o600);
    let db: DatabaseSync | undefined;
    try {
      try {
        await file.chmod(0o600);
      } finally {
        await file.close();
      }
      db = new DatabaseSync(path);
      return new TimelineCache(db);
    } catch (error) {
      try {
        db?.close();
      } finally {
        await rm(path, { force: true });
      }
      throw error;
    }
  }

  private constructor(db: DatabaseSync) {
    this.db = db;
    // A worker owns this cache; epochs and projections are rebuilt after restart.
    this.db.exec(`
      PRAGMA cache_size = -1024;
      PRAGMA journal_mode = MEMORY;
      PRAGMA synchronous = OFF;
      CREATE TABLE timeline_rows (
        timeline TEXT NOT NULL,
        start INTEGER NOT NULL,
        end INTEGER NOT NULL,
        identity TEXT,
        client_message_id TEXT,
        assistant_message_id TEXT,
        item_type TEXT NOT NULL,
        turn_id TEXT,
        turn_trigger INTEGER NOT NULL,
        ranges TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (timeline, start)
      );
      CREATE INDEX timeline_identity ON timeline_rows(timeline, identity, start);
      CREATE INDEX timeline_client_message ON timeline_rows(timeline, client_message_id);
      CREATE INDEX timeline_assistant_message ON timeline_rows(timeline, assistant_message_id, start);
      CREATE INDEX timeline_item_type ON timeline_rows(timeline, item_type, start);
      CREATE INDEX timeline_turn ON timeline_rows(timeline, turn_id, start);
      CREATE INDEX timeline_end ON timeline_rows(timeline, end, start);
    `);
  }

  delete(timeline: string): void {
    this.db.prepare("DELETE FROM timeline_rows WHERE timeline = ?").run(timeline);
  }

  close(): void {
    this.db.close();
  }
}

/** Uses the same projection rules as memory storage, loading only rows an update can merge. */
export class CachedTimelineProjection {
  constructor(
    private readonly cache: TimelineCache,
    private readonly key: string,
  ) {}

  private read(sql: string, ...params: (string | number)[]): ProjectedTimelineRow[] {
    return this.cache.db
      .prepare(sql)
      .all(this.key, ...params)
      .map((row) => JSON.parse(String(row.value)) as ProjectedTimelineRow);
  }

  private *readPageEntries(
    entries: readonly { seqStart: number }[],
  ): Iterable<ProjectedTimelineRow> {
    if (entries.length === 0) return;
    const read = this.cache.db.prepare(
      "SELECT value FROM timeline_rows WHERE timeline = ? AND start = ?",
    );
    for (const { seqStart } of entries) {
      yield JSON.parse(String(read.get(this.key, seqStart)!.value)) as ProjectedTimelineRow;
    }
  }

  private save(row: ProjectedTimelineRow): void {
    const item = row.item;
    this.cache.db
      .prepare(`INSERT OR REPLACE INTO timeline_rows
      (timeline, start, end, identity, client_message_id, assistant_message_id, item_type, turn_id, turn_trigger, ranges, value)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        this.key,
        row.seqStart,
        row.seqEnd,
        timelineItemIdentity(item),
        item.type === "user_message" ? (item.clientMessageId ?? null) : null,
        item.type === "assistant_message" ? (item.messageId ?? null) : null,
        item.type,
        row.turnId ?? null,
        isTimelineTurnTrigger(item) ? 1 : 0,
        JSON.stringify(row.sourceSeqRanges),
        JSON.stringify(row),
      );
  }

  append(row: AgentTimelineRow): void {
    // Only tools/plugin items merge across intervening rows. Assistant fragments
    // with the same messageId can span a long turn and must not all be reloaded.
    const identity =
      row.item.type === "tool_call" || row.item.type === "plugin"
        ? timelineItemIdentity(row.item)
        : null;
    const prior = this.read(
      `SELECT value FROM timeline_rows WHERE timeline = ? AND
        (start = (SELECT max(start) FROM timeline_rows WHERE timeline = ?) OR
         start = (SELECT max(start) FROM timeline_rows WHERE timeline = ? AND identity = ?))
        ORDER BY start`,
      this.key,
      this.key,
      identity ?? "",
    );
    if (
      row.item.type === "assistant_message" &&
      row.item.messageId !== undefined &&
      prior.at(-1)?.item.type === "user_message"
    ) {
      // Only user rows can lie between chunks of one assistant message.
      const [earlier] = this.read(
        `SELECT value FROM timeline_rows WHERE timeline = ? AND assistant_message_id = ?
         AND start = (SELECT max(start) FROM timeline_rows WHERE timeline = ? AND item_type <> 'user_message')`,
        row.item.messageId,
        this.key,
      );
      if (earlier) prior.unshift(earlier);
    }
    const projection = new TimelineProjection();
    for (const previous of prior) projection.append(previous);
    projection.append(row);
    for (const projected of projection.getRows()) this.save(projected);
  }

  prepend(rows: readonly AgentTimelineRow[]): void {
    const identities = [
      ...new Set(
        rows.flatMap(({ item }) => {
          const identity = timelineItemIdentity(item);
          return identity === null ? [] : [identity];
        }),
      ),
    ];
    // An older lifecycle item can match a later card beyond the first row.
    // Read only those identities plus the adjacent text boundary.
    const prior = this.read(
      `SELECT value FROM timeline_rows WHERE timeline = ? AND
        (start = (SELECT min(start) FROM timeline_rows WHERE timeline = ?)
         ${identities.length ? `OR identity IN (${identities.map(() => "?").join(",")})` : ""})
        ORDER BY start`,
      this.key,
      ...identities,
    );
    const projection = new TimelineProjection();
    for (const row of rows) projection.append(row);
    for (const row of prior) {
      projection.append(row);
      this.cache.db
        .prepare("DELETE FROM timeline_rows WHERE timeline = ? AND start = ?")
        .run(this.key, row.seqStart);
    }
    for (const row of projection.getRows()) this.save(row);
  }

  get size(): number {
    return Number(
      this.cache.db
        .prepare("SELECT count(*) AS n FROM timeline_rows WHERE timeline = ?")
        .get(this.key)?.n,
    );
  }

  getRows(): ProjectedTimelineRow[] {
    return this.read("SELECT value FROM timeline_rows WHERE timeline = ? ORDER BY start");
  }

  getLastItem(type?: string): ProjectedTimelineRow | null {
    return (
      (type
        ? this.read(
            "SELECT value FROM timeline_rows WHERE timeline = ? AND item_type = ? ORDER BY start DESC LIMIT 1",
            type,
          )
        : this.read(
            "SELECT value FROM timeline_rows WHERE timeline = ? ORDER BY end DESC LIMIT 1",
          ))[0] ?? null
    );
  }

  getSubmittedUserMessage(clientMessageId: string): ProjectedTimelineRow | null {
    return (
      this.read(
        "SELECT value FROM timeline_rows WHERE timeline = ? AND client_message_id = ? ORDER BY start LIMIT 1",
        clientMessageId,
      )[0] ?? null
    );
  }

  enrichSubmittedUserMessage(
    clientMessageId: string,
    providerMessageId: string,
  ): ProjectedTimelineRow | null {
    const row = this.getSubmittedUserMessage(clientMessageId);
    if (!row) return null;
    const enriched = { ...row, providerMessageId };
    this.save(enriched);
    return enriched;
  }

  stampTurnMetrics(metrics: AgentMetric[], turnId?: string): ProjectedTimelineRow | null {
    const last =
      (turnId === undefined
        ? undefined
        : this.read(
            "SELECT value FROM timeline_rows WHERE timeline = ? AND turn_id = ? ORDER BY start DESC LIMIT 1",
            turnId,
          )[0]) ??
      this.read(
        "SELECT value FROM timeline_rows WHERE timeline = ? ORDER BY start DESC LIMIT 1",
      )[0];
    if (!last || (turnId !== undefined && last.turnId !== undefined && last.turnId !== turnId)) {
      return null;
    }

    let footer: ProjectedTimelineRow | undefined =
      last.item.type === "assistant_message" || last.item.type === "tool_call" ? last : undefined;
    if (last.item.type !== "assistant_message") {
      let nextTurnId = last.turnId;
      let nextIsTrigger = isTimelineTurnTrigger(last.item);
      // Inspect only metadata going back to the start of this projected turn.
      const earlier = this.cache.db.prepare(
        "SELECT start, turn_id, turn_trigger, item_type FROM timeline_rows WHERE timeline = ? AND start < ? ORDER BY start DESC",
      );
      for (const previous of earlier.iterate(this.key, last.seqStart)) {
        const previousTurnId = typeof previous.turn_id === "string" ? previous.turn_id : undefined;
        if (!continuesTimelineTurn(previousTurnId, nextTurnId, nextIsTrigger)) break;
        if (previous.item_type === "assistant_message") {
          footer = this.read(
            "SELECT value FROM timeline_rows WHERE timeline = ? AND start = ?",
            Number(previous.start),
          )[0];
          break;
        }
        nextTurnId = previousTurnId;
        nextIsTrigger = previous.turn_trigger === 1;
      }
    }
    if (!footer) return null;
    const stamped = { ...footer, turnMetrics: metrics };
    this.save(stamped);
    return stamped;
  }

  private selectWholeTurnPage(
    options: { bounds: { minSeq: number; maxSeq: number }; direction: TimelineLimitDirection },
    selected: ProjectedTimelinePageSelection<{
      seqStart: number;
      seqEnd: number;
      sourceSeqRanges: TimelineSeqRange[];
    }>,
    startSeq: number,
  ): ProjectedTimelinePageSelection<{
    seqStart: number;
    seqEnd: number;
    sourceSeqRanges: TimelineSeqRange[];
  }> {
    let start = startSeq;
    const earlier = this.cache.db.prepare(
      "SELECT start, turn_id, turn_trigger FROM timeline_rows WHERE timeline = ? AND start <= ? ORDER BY start DESC",
    );
    const overlap = this.cache.db.prepare(
      "SELECT min(start) AS first FROM timeline_rows WHERE timeline = ? AND start < ? AND end >= ?",
    );
    for (;;) {
      let current: Record<string, unknown> | undefined;
      for (const previous of earlier.iterate(this.key, start)) {
        if (current && !continuesCachedTurn(previous, current)) break;
        current = previous;
        start = Number(previous.start);
      }
      // A lifecycle update anchored before this turn may pull in its own turn.
      // Check after walking the run so we query overlap only once per turn.
      const coveredStart = Number(overlap.get(this.key, start, start)?.first ?? start);
      if (coveredStart === start) break;
      start = coveredStart;
    }
    let last = selected.entries.at(-1)!.seqStart;
    if (options.direction === "before") {
      const later = this.cache.db.prepare(
        "SELECT start, turn_id, turn_trigger FROM timeline_rows WHERE timeline = ? AND start >= ? ORDER BY start",
      );
      let current: Record<string, unknown> | undefined;
      for (const next of later.iterate(this.key, last)) {
        if (current && !continuesCachedTurn(current, next)) break;
        current = next;
        last = Number(next.start);
      }
    }
    const following = this.cache.db
      .prepare(
        "SELECT start FROM timeline_rows WHERE timeline = ? AND start > ? ORDER BY start LIMIT 1",
      )
      .get(this.key, last);
    const endSeq = following ? Number(following.start) - 1 : options.bounds.maxSeq;
    const entries = this.cache.db
      .prepare(
        "SELECT start, end, ranges FROM timeline_rows WHERE timeline = ? AND start >= ? AND start <= ? ORDER BY start",
      )
      .all(this.key, start, last)
      .map((row) => ({
        seqStart: Number(row.start),
        seqEnd: Number(row.end),
        sourceSeqRanges: JSON.parse(String(row.ranges)) as TimelineSeqRange[],
      }));
    return {
      entries,
      startSeq: start,
      endSeq,
      hasOlder: !!this.cache.db
        .prepare("SELECT 1 FROM timeline_rows WHERE timeline = ? AND start < ? LIMIT 1")
        .get(this.key, start),
      hasNewer: endSeq < options.bounds.maxSeq,
    };
  }

  selectPage(options: {
    bounds: { minSeq: number; maxSeq: number };
    direction: TimelineLimitDirection;
    cursorSeq?: number;
    limit: number;
    wholeTurns?: boolean;
    pageBudget?: AgentTimelinePageBudget;
  }): ProjectedTimelinePageSelection<ProjectedTimelineRow> & {
    priorAssistantMessageIds: string[];
    oversizedCandidateCount?: number;
  } {
    const backwards = options.direction !== "after";
    const limit = Math.max(0, Math.floor(options.limit));
    let boundary = options.bounds.maxSeq;
    if (options.direction === "before")
      boundary = Math.min(boundary, (options.cursorSeq ?? boundary + 1) - 1);
    else if (options.direction === "after")
      boundary = options.cursorSeq ?? options.bounds.minSeq - 1;
    // Backward pages need only one extra anchor to establish hasOlder. Forward
    // catch-up must also consider old cards whose later lifecycle updates cross the cursor.
    const metadata = this.cache.db
      .prepare(
        `SELECT start, end, ranges FROM timeline_rows WHERE timeline = ? AND
         ${backwards ? "start <=" : "end >"} ? ORDER BY start ${backwards ? "DESC" : "ASC"}
         ${backwards && limit > 0 ? "LIMIT ?" : ""}`,
      )
      .all(this.key, boundary, ...(backwards && limit > 0 ? [limit + 1] : []))
      .map((row) => ({
        seqStart: Number(row.start),
        seqEnd: Number(row.end),
        sourceSeqRanges: JSON.parse(String(row.ranges)) as TimelineSeqRange[],
      }));
    if (backwards) metadata.reverse();
    let selected = selectProjectedEntriesPage({ ...options, entries: metadata });
    if (options.wholeTurns && backwards && selected.startSeq !== null) {
      selected = this.selectWholeTurnPage(options, selected, selected.startSeq);
    }
    if (!options.wholeTurns && options.direction === "tail" && selected.startSeq !== null) {
      selected.reset = !!this.cache.db
        .prepare(
          "SELECT 1 FROM timeline_rows WHERE timeline = ? AND end >= ? AND start < ? LIMIT 1",
        )
        .get(this.key, selected.startSeq, selected.startSeq);
    }
    const entries = materializeTimelinePage(
      this.readPageEntries(selected.entries),
      selected.entries.length,
      options.pageBudget,
    );
    if (entries === null) {
      return {
        ...selected,
        entries: [],
        priorAssistantMessageIds: [],
        oversizedCandidateCount: selected.entries.length,
      };
    }
    const selectedAnchors = new Set(entries.map((entry) => entry.seqStart));
    const prior = this.cache.db.prepare(
      "SELECT start FROM timeline_rows WHERE timeline = ? AND start < ? AND assistant_message_id = ?",
    );
    const priorAssistantMessageIds = entries.flatMap(({ item }) => {
      if (item.type !== "assistant_message" || !item.messageId || selected.startSeq === null)
        return [];
      return prior
        .all(this.key, selected.startSeq, item.messageId)
        .some((row) => !selectedAnchors.has(Number(row.start)))
        ? [item.messageId]
        : [];
    });
    return { ...selected, entries, priorAssistantMessageIds };
  }
}
