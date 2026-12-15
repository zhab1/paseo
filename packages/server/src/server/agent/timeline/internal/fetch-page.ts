import { materializeTimelinePage } from "../../agent-timeline-content.js";
import {
  DEFAULT_TIMELINE_FETCH_LIMIT,
  type AgentTimelineFetchOptions,
  type AgentTimelineFetchResult,
  type AgentTimelinePageBudget,
} from "../../agent-timeline-store-types.js";
import type {
  ProjectedTimelinePageOptions,
  ProjectedTimelinePageSelection,
} from "../../timeline-projection.js";

export interface TimelinePageHistory {
  epoch: string;
  /** 0 before any commit. */
  minSeq: number;
  nextSeq: number;
  retirementCount: number;
  activeSegmentStartSeq: number;
  olderHistoryCursor: string | null;
}

/**
 * The fetch contract every backend shares: cursor validation, gap and stale-cursor resets, and the
 * served item budget. `selectPage` is the backend's projected page selection.
 */
export function fetchTimelinePage(input: {
  history: TimelinePageHistory;
  options: AgentTimelineFetchOptions;
  selectPage: (options: ProjectedTimelinePageOptions) => ProjectedTimelinePageSelection;
}): AgentTimelineFetchResult {
  const { history, options } = input;
  const direction = options.direction ?? "tail";
  const cursor = options.cursor;
  const hasRows = history.minSeq !== 0;
  const window = {
    minSeq: history.minSeq,
    maxSeq: history.nextSeq - 1,
    nextSeq: history.nextSeq,
  };
  const staleCursor =
    cursor !== undefined &&
    (cursor.epoch !== history.epoch ||
      (cursor.retirementCount !== undefined && cursor.retirementCount !== history.retirementCount));
  // An after cursor is a gap when history it needs was dropped, or when it is ahead of the
  // history (lost commits, a restored database): left alone, the client would drop new rows.
  const gap =
    !staleCursor &&
    direction === "after" &&
    cursor !== undefined &&
    ((hasRows && cursor.seq < history.minSeq - 1) || cursor.seq > window.maxSeq);
  const reset = staleCursor || gap;
  const page = input.selectPage({
    bounds: window,
    direction: reset ? "tail" : direction,
    cursorSeq: cursor?.seq,
    limit: options.limit ?? DEFAULT_TIMELINE_FETCH_LIMIT,
    wholeTurns: options.wholeTurns,
    pageBudget: options.pageBudget,
  });
  return {
    epoch: history.epoch,
    direction,
    reset: reset || page.reset === true,
    staleCursor,
    gap,
    window,
    hasOlder: page.hasOlder || history.olderHistoryCursor !== null,
    hasNewer: page.hasNewer,
    startSeq: page.startSeq,
    endSeq: page.endSeq,
    ...materializePageRows(page, options.pageBudget),
    retirements: page.retirements,
    retirementCount: history.retirementCount,
    activeSegmentStartSeq: history.activeSegmentStartSeq,
  };
}

function materializePageRows(
  page: ProjectedTimelinePageSelection,
  budget?: AgentTimelinePageBudget,
): Pick<AgentTimelineFetchResult, "rows" | "oversizedCandidateCount" | "priorAssistantMessageIds"> {
  const rows = materializeTimelinePage(page.entries, page.entries.length, budget);
  const oversizedCandidateCount =
    page.oversizedCandidateCount ?? (rows === null ? page.entries.length : undefined);
  return {
    rows: rows ?? [],
    ...(oversizedCandidateCount === undefined ? {} : { oversizedCandidateCount }),
    ...(page.priorAssistantMessageIds?.length
      ? { priorAssistantMessageIds: page.priorAssistantMessageIds }
      : {}),
  };
}
