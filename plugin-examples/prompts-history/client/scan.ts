import type { PluginClientContext } from "@getpaseo/plugin/client";

export type Timeline = ReturnType<PluginClientContext["paseo"]["agents"]["ref"]>["timeline"];
type TimelinePage = Awaited<ReturnType<Timeline["refetch"]>>;
type UserMessage = Extract<TimelinePage["entries"][number]["item"], { type: "user_message" }>;
export type Cursor = NonNullable<TimelinePage["endCursor"]>;
export interface Prompt {
  seq: number;
  timestamp: string;
  text: string;
  complete: boolean;
}
export type PromptRequest =
  | { direction: "tail" }
  | { direction: "before" | "after"; cursor: Cursor };

export interface PromptPage {
  rows: Prompt[];
  epoch: string;
  startCursor: Cursor | null;
  endCursor: Cursor | null;
  hasOlder: boolean;
  hasNewer: boolean;
  reset: boolean;
  timedOut?: true;
}

const scanBudgetMs = 1800;
const pageTimeoutMs = 8000;

export function accessDenied(error: unknown) {
  // Timeline observation events carry the SDK error message, while readiness
  // and directory errors carry the original error with its structured code.
  if (typeof error === "string")
    return /(?:^| )code=(?:access_denied|permission_denied)$/u.test(error);
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "access_denied" || error.code === "permission_denied")
  );
}

// Paseo's timeline content limiter ends shortened text with this marker, and
// replaces an oversized data URL with the marker alone.
const truncationMarker = /…\[truncated ([1-9]\d*)(\.\d)? (B|KB|MB)\]$/u;
const minimumRetainedPrefix = 1024;
const itemBudget = 256 * 1024;
const textAllowance = (itemBudget * 15) / 16 - 32;
// Even a bare user message spends 44 units on its object, keys and type.
const maximumRetainedPrefix = textAllowance - 44;
// The images key and array cost 14 units. Each uploaded image adds six
// nodes and 26 units of field names before its string contents.
const imageArrayOverhead = 14;
const uploadedImageOverhead = 74;
// Node and key costs for the row and its fields, plus the type string.
const ordinaryMessageOverhead = 98;
// The daemon's 64-bit Node/V8 can hold at most 2^29 - 24 UTF-16 units.
// Use the daemon bound on every client, including mobile runtimes with a lower limit.
const maximumDaemonStringLength = 2 ** 29 - 24;

function maximumPrefix(images: UserMessage["images"]) {
  const imageOverhead = images ? imageArrayOverhead + images.length * uploadedImageOverhead : 0;
  return maximumRetainedPrefix - imageOverhead;
}

function omittedUpperBound(
  whole: string,
  decimal: string | undefined,
  unit: string,
  prefix: number,
) {
  if (unit === "B") return !decimal && Number(whole) < 1024 ? Number(whole) : 0;
  if (!decimal) return 0;
  // The host can round values just below a megabyte up to 1024.0 KB.
  const amount = Number(whole + decimal);
  const scale = unit === "KB" ? 1024 : 1024 * 1024;
  const maximum =
    unit === "KB" ? 1024 : Number(((maximumDaemonStringLength - prefix) / scale).toFixed(1));
  if (amount > maximum) return 0;
  return Math.ceil((amount + 0.05) * scale);
}

function isComplete({ text, messageId = "", clientMessageId = "", images }: UserMessage) {
  const marker = truncationMarker.exec(text);
  if (!marker) return true;
  // The host exposes no truncation flag. Its limiter leaves at least 1024
  // UTF-16 units before a generated marker unless it drops a whole data URL.
  const prefix = marker.index;
  if (prefix > maximumPrefix(images)) return true;
  if (prefix > 0 && (prefix < minimumRetainedPrefix || text.startsWith("data:"))) return true;
  const [, whole, decimal, unit] = marker;
  const omitted = omittedUpperBound(whole, decimal, unit, prefix);
  if (!omitted || (!prefix && omitted <= minimumRetainedPrefix)) return true;

  // Attachments or shortened IDs can have used more of the original budget
  // than the projected row shows. For ordinary rows, only text could be cut.
  const ordinaryIds = [messageId, clientMessageId].every(
    (id) => id.length <= minimumRetainedPrefix && !id.startsWith("…[truncated "),
  );
  if (images !== undefined || !ordinaryIds) return false;
  if (messageId && messageId === clientMessageId) {
    // Echo reconciliation can replace a large provider ID with the client ID
    // after limiting. At most two strings could have shared the text budget.
    const sharedCap = Math.floor(
      (textAllowance - 32 - ordinaryMessageOverhead - clientMessageId.length) / 2,
    );
    if (prefix === 0) return omitted <= sharedCap;
    return (
      prefix < sharedCap || (prefix > textAllowance / 2 && omitted <= itemBudget - textAllowance)
    );
  }
  const overhead = ordinaryMessageOverhead + messageId.length + clientMessageId.length;
  return (
    (prefix > 0 && prefix < textAllowance - overhead) || prefix + omitted + overhead <= itemBudget
  );
}

function needsReset(page: TimelinePage, cursor: Cursor, forward: boolean) {
  return (
    page.epoch !== cursor.epoch ||
    page.staleCursor ||
    page.reset ||
    (forward && page.window.maxSeq < cursor.seq)
  );
}

function advances(seq: number, cursor: Cursor | null, forward: boolean) {
  if (!cursor) return true;
  return forward ? seq > cursor.seq : seq < cursor.seq;
}

function pagingEdge(page: TimelinePage, cursor: Cursor | null, forward: boolean) {
  const more = forward ? page.hasNewer : page.hasOlder;
  const next = forward ? page.endCursor : page.startCursor;
  if (more && (!next || next.epoch !== page.epoch || !advances(next.seq, cursor, forward)))
    throw new Error("Cannot advance through this chat.");
  return { more, next };
}

function sentRows(page: TimelinePage, cursor: Cursor | null, forward: boolean): Prompt[] {
  const prompts: Prompt[] = [];
  for (const { item, seqEnd, timestamp } of page.entries) {
    if (item.type !== "user_message" || !item.text.trim() || !advances(seqEnd, cursor, forward))
      continue;
    prompts.push({
      seq: seqEnd,
      timestamp,
      text: item.text,
      complete: isComplete(item),
    });
  }
  return prompts;
}

function collectPage(
  page: TimelinePage,
  cursor: Cursor | null,
  previous: PromptPage | undefined,
  forward: boolean,
) {
  const { more, next } = pagingEdge(page, cursor, forward);
  const rows = previous?.rows ?? [];
  rows.push(...sentRows(page, cursor, forward));
  const result: PromptPage = {
    rows,
    epoch: page.epoch,
    reset: false,
    startCursor: page.startCursor,
    endCursor: forward ? (page.endCursor ?? cursor) : (previous?.endCursor ?? page.endCursor),
    hasOlder: !forward && more,
    hasNewer: forward && more,
  };
  return { result, more, next };
}

function isRequestTimeout(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "DAEMON_REQUEST_TIMEOUT"
  );
}

// Use the requesting client's timeline handle and keep only sent text from each page.
export async function readPrompts(
  agentId: string,
  timeline: Pick<Timeline, "refetch">,
  request: PromptRequest,
  isCurrent = () => true,
): Promise<PromptPage> {
  const forward = request.direction === "after";
  const direction = forward ? "after" : "before";
  let cursor = request.direction === "tail" ? null : request.cursor;
  const promptTarget = request.direction === "tail" ? 1 : 12;
  const start = performance.now();
  let result: PromptPage | undefined;
  for (let pages = 1; ; pages++) {
    if (!isCurrent()) throw new Error("Prompt history changed.");
    const position: Parameters<Timeline["refetch"]>[0] = cursor
      ? { direction, cursor }
      : { direction: "tail" };
    // The 0.18.1 handle forwards options to the daemon client, which accepts timeout
    // even though the handle's public options type omits it.
    const options = {
      ...position,
      projection: "projected" as const,
      limit: 100,
      timeout: pageTimeoutMs,
    };
    let page: TimelinePage;
    try {
      page = await timeline.refetch(options);
    } catch (error) {
      if (result && isRequestTimeout(error)) return { ...result, timedOut: true };
      throw error;
    }
    if (page.agentId !== agentId || page.error) throw new Error("Cannot read this chat.");
    if (cursor && needsReset(page, cursor, forward)) {
      return {
        epoch: page.epoch,
        reset: true,
        rows: [],
        startCursor: null,
        endCursor: null,
        hasOlder: false,
        hasNewer: false,
      };
    }
    const collected = collectPage(page, cursor, result, forward);
    result = collected.result;
    if (!collected.more || result.rows.length >= promptTarget || pages >= 12) return result;
    // Measure the scan between complete pages. A following request gets the
    // same useful timeout as the first, even near the end of this scan.
    if (performance.now() - start >= scanBudgetMs) return result;
    cursor = collected.next;
  }
}
