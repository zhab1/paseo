import type { ProjectedTimelineRow } from "../../timeline-projection.js";
import type { TimelineEntry, TimelinePrompt } from "./backend.js";

export type ProviderHistoryPlan =
  | { kind: "unchanged" }
  | { kind: "append"; entries: TimelineEntry[] }
  | { kind: "diverged"; reason: string };

interface Prompt {
  id: string | undefined;
  text: string;
}

interface ProviderPrompt extends Prompt {
  start: number;
  clientMessageId?: string;
}

/**
 * Sync only whole new turns. The provider's prompts must start with Paseo's acknowledged prompts
 * in order, with matching IDs and text. An unread prefix allows the earlier window to start
 * before the other, provided the overlap is unique and complete. Live output and replay may represent
 * the same turn differently, so neither decides whether an existing turn matches.
 */
export function planProviderHistory(input: {
  rows: readonly ProjectedTimelineRow[];
  prompts: readonly TimelinePrompt[];
  provider: readonly TimelineEntry[];
  activeSegmentStartSeq?: number;
  ownedWindowTruncated?: boolean;
  providerWindowTruncated?: boolean;
}): ProviderHistoryPlan {
  const segmentStart = input.activeSegmentStartSeq ?? 0;
  const segmentRows =
    segmentStart > 0 ? input.rows.filter((row) => row.seqStart > segmentStart) : input.rows;
  const segmentPrompts =
    segmentStart > 0
      ? input.prompts.filter((prompt) => prompt.seqStart > segmentStart)
      : input.prompts;
  const owned = ownedPrompts(segmentRows, segmentPrompts);
  const provider = providerPrompts(input.provider);
  const partialHistory = input.ownedWindowTruncated || input.providerWindowTruncated;
  if ([...owned.prompts, ...provider].some((prompt) => prompt.id === undefined)) {
    return { kind: "diverged", reason: "A prompt has no provider id" };
  }
  if (!partialHistory && owned.prompts.length > provider.length) {
    return { kind: "diverged", reason: "The provider history is missing turns Paseo shows" };
  }
  // Adjacent prompts from one bundled batch share a provider ID across distinct `clientMessageId`s.
  if (
    provider.some(
      (prompt, index) =>
        index > 0 &&
        prompt.id === provider[index - 1].id &&
        prompt.clientMessageId === provider[index - 1].clientMessageId,
    )
  ) {
    return { kind: "diverged", reason: "The provider history has two prompts with one id" };
  }
  if (partialHistory) {
    if (owned.prompts.length === 0 && provider.length === 0) return { kind: "unchanged" };
    const overlap = findPromptOverlap(owned.prompts, provider, {
      owned: input.ownedWindowTruncated === true,
      provider: input.providerWindowTruncated === true,
    });
    if (overlap === null)
      return { kind: "diverged", reason: "The provider window has no unique owned prompt overlap" };
    return planAppend(input.provider, provider[overlap], owned.trailingUndeliveredPrompt);
  } else if (owned.prompts.some((prompt, index) => !samePrompt(prompt, provider[index]))) {
    return { kind: "diverged", reason: "The provider history has different prompts" };
  }

  return planAppend(
    input.provider,
    provider[owned.prompts.length],
    owned.trailingUndeliveredPrompt,
  );
}

function findPromptOverlap(
  owned: readonly Prompt[],
  provider: readonly ProviderPrompt[],
  truncated: { owned: boolean; provider: boolean },
): number | null {
  if (owned.length === 0 || provider.length === 0) return null;
  const matches: { start: number; end: number }[] = [];
  for (let start = 0; start < (truncated.provider ? owned.length : 1); start++) {
    const tail = owned.slice(start);
    if (
      tail.length <= provider.length &&
      tail.every((prompt, index) => samePrompt(prompt, provider[index]))
    ) {
      matches.push({ start: 0, end: tail.length });
    }
  }
  if (truncated.owned) {
    for (let start = 1; start + owned.length <= provider.length; start++) {
      if (owned.every((prompt, index) => samePrompt(prompt, provider[start + index]))) {
        matches.push({ start, end: start + owned.length });
      }
    }
  }
  if (matches.length !== 1) return null;
  const [{ start, end }] = matches;
  const ownedIds = new Set(owned.map((prompt) => prompt.id));
  if (
    [...provider.slice(0, start), ...provider.slice(end)].some((prompt) => ownedIds.has(prompt.id))
  )
    return null;
  const earlierIds = new Set(provider.slice(0, start).map((prompt) => prompt.id));
  return provider.slice(end).some((prompt) => earlierIds.has(prompt.id)) ? null : end;
}

function planAppend(
  entries: readonly TimelineEntry[],
  next: ProviderPrompt | undefined,
  trailingUndeliveredPrompt: boolean,
): ProviderHistoryPlan {
  if (!next) return { kind: "unchanged" };
  if (trailingUndeliveredPrompt) {
    return { kind: "diverged", reason: "A prompt the provider did not receive is last" };
  }
  return { kind: "append", entries: entries.slice(next.start) };
}

function ownedPrompts(
  rows: readonly ProjectedTimelineRow[],
  prompts: readonly TimelinePrompt[],
): { prompts: Prompt[]; trailingUndeliveredPrompt: boolean } {
  const promptsBySeq = new Map(prompts.map((prompt) => [prompt.seqStart, prompt]));
  const acknowledged: Prompt[] = [];
  let trailingUndeliveredPrompt = false;
  for (const row of rows) {
    if (row.item.type !== "user_message") continue;
    const prompt = promptsBySeq.get(row.seqStart);
    if (!prompt) continue;
    trailingUndeliveredPrompt = prompt.submitted && !prompt.providerMessageId;
    if (!trailingUndeliveredPrompt) {
      acknowledged.push({
        id: prompt.providerMessageId ?? prompt.messageId,
        text: row.providerPromptText ?? row.item.text,
      });
    }
  }
  return { prompts: acknowledged, trailingUndeliveredPrompt };
}

function providerPrompts(entries: readonly TimelineEntry[]): ProviderPrompt[] {
  const prompts: ProviderPrompt[] = [];
  entries.forEach((entry, start) => {
    const { item } = entry;
    if (item.type !== "user_message") return;
    const prompt: ProviderPrompt = {
      id: entry.providerMessageId ?? item.messageId,
      text: item.text,
      start,
      clientMessageId: item.clientMessageId,
    };
    const previous = prompts.at(-1);
    // Some providers replay a prompt twice. Reusing an ID for different text (or a second
    // bundled row with its own clientMessageId) is kept distinct so validation can judge it.
    if (
      previous &&
      prompt.id !== undefined &&
      prompt.clientMessageId === previous.clientMessageId &&
      samePrompt(prompt, previous)
    ) {
      return;
    }
    prompts.push(prompt);
  });
  return prompts;
}

function samePrompt(a: Prompt, b: Prompt): boolean {
  return a.id === b.id && a.text === b.text;
}
