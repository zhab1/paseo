import {
  accessDenied,
  readPrompts,
  type Cursor,
  type Prompt,
  type PromptPage,
  type PromptRequest,
  type Timeline,
} from "./scan.ts";

type Observation = ReturnType<Timeline["subscribe"]>;
type Direction = "before" | "after";
type ReadDirection = PromptRequest["direction"];

interface View {
  prompt?: Prompt;
  offset: number | null;
  hasOlder: boolean;
  hasNewer: boolean;
  pending: boolean;
  validating: boolean;
  waiting: Direction | null;
  failed: ReadDirection | "observation" | "validation" | null;
}

interface ValidatedSelection {
  page: PromptPage;
  selected?: Prompt;
  stale?: boolean;
}

function samePrompt(previous: Prompt | undefined, current: Prompt) {
  return (
    previous?.seq === current.seq &&
    previous.text === current.text &&
    previous.timestamp === current.timestamp &&
    previous.complete === current.complete
  );
}

const promptLimit = 64;
const textLimit = 256 * 1024;
const scansPerLoad = 8;
const empty: View = {
  offset: 0,
  hasOlder: false,
  hasNewer: false,
  pending: true,
  validating: false,
  waiting: null,
  failed: null,
};

// Keep a contiguous window around the selection. Crossing an evicted edge pages
// again, so the memory limit does not put a limit on the walk through history.
export class History {
  private readonly agentId: string;
  private readonly timeline: Pick<Timeline, "refetch" | "subscribe">;
  private rows: Prompt[] = [];
  private epoch: string | null = null;
  private head: Cursor | null = null;
  private older: Cursor | null = null;
  private newer: Cursor | null = null;
  private offset: number | null = 0;
  private selected?: number;
  private seek?: { direction: Direction; seq: number };
  private listeners = new Set<() => void>();
  private view = empty;
  private generation = 0;
  private dirty = false;
  private needsValidation = false;
  private reading?: symbol;
  private failed: View["failed"] = null;
  private disposed = false;
  private stop?: Observation;
  private waitingForObservationError = false;

  constructor(agentId: string, timeline: Pick<Timeline, "refetch" | "subscribe">) {
    this.agentId = agentId;
    this.timeline = timeline;
  }

  snapshot = () => this.view;

  canAct(prompt: Prompt) {
    return (
      !this.disposed && !this.needsValidation && prompt.complete && this.view.prompt === prompt
    );
  }

  observe = (listener: () => void) => {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    this.watch();
    this.resume();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        this.releaseObservation();
        this.requireValidation();
        this.publish();
      }
    };
  };

  private get index() {
    return Math.max(
      0,
      this.rows.findIndex(({ seq }) => seq === this.selected),
    );
  }

  private publish() {
    if (this.disposed) return;
    const index = this.index;
    const next: View = {
      prompt: this.waitingForObservationError ? undefined : this.rows[index],
      offset: this.offset === null || (this.newer && this.dirty) ? null : this.offset + index,
      hasOlder: Boolean(this.older) || index + 1 < this.rows.length,
      hasNewer: Boolean(this.newer) || index > 0,
      pending: Boolean(this.reading),
      validating: this.needsValidation,
      waiting: this.seek?.direction ?? null,
      failed: this.failed,
    };
    const previous = this.view;
    if (
      next.prompt === previous.prompt &&
      next.offset === previous.offset &&
      next.hasOlder === previous.hasOlder &&
      next.hasNewer === previous.hasNewer &&
      next.pending === previous.pending &&
      next.validating === previous.validating &&
      next.waiting === previous.waiting &&
      next.failed === previous.failed
    )
      return;
    this.view = next;
    for (const listener of this.listeners) listener();
  }

  private reset() {
    this.generation++;
    this.epoch = null;
    this.rows = [];
    this.head = this.older = this.newer = null;
    this.offset = 0;
    this.selected = undefined;
    this.seek = undefined;
    this.dirty = false;
    this.needsValidation = false;
    this.failed = null;
  }

  private requireValidation() {
    this.generation++;
    this.seek = undefined;
    this.needsValidation = true;
  }

  private releaseObservation() {
    const stop = this.stop;
    this.stop = undefined;
    this.waitingForObservationError = false;
    this.reading = undefined;
    stop?.();
  }

  private loseObservation(denied = false) {
    this.releaseObservation();
    if (denied) this.reset();
    else this.requireValidation();
    this.failed = "observation";
    this.publish();
  }

  private watch() {
    if (this.stop || this.disposed || !this.listeners.size) return;
    try {
      let ready = false;
      const subscription = this.timeline.subscribe((update) => {
        if (this.disposed || update.agentId !== this.agentId || this.stop !== subscription) return;
        const { event } = update;
        if (event.type === "error") {
          const denied = accessDenied(event.error);
          if (ready || denied) this.loseObservation(denied);
          else {
            // The generic event can precede the structured readiness error.
            this.waitingForObservationError = true;
            this.requireValidation();
            this.publish();
          }
          return;
        }
        if (event.type === "replacement" || String(event.type) === "rewind") {
          this.reset();
        } else if (event.type === "subscription_restored") {
          this.requireValidation();
        } else if (event.type === "timeline" && event.item.type === "user_message") {
          if ("epoch" in update && update.epoch && this.epoch && update.epoch !== this.epoch)
            this.requireValidation();
          this.dirty = true;
        } else {
          return;
        }
        this.publish();
        this.resume();
      });
      this.stop = subscription;
      void subscription.ready.then(
        () => {
          ready = true;
          if (this.stop === subscription && this.waitingForObservationError) this.loseObservation();
          return undefined;
        },
        (error) => {
          if (this.stop === subscription) this.loseObservation(accessDenied(error));
        },
      );
    } catch (error) {
      this.loseObservation(accessDenied(error));
    }
  }

  private resume() {
    if (!this.listeners.size || this.disposed) return;
    if (this.needsValidation || this.epoch === null || (this.dirty && !this.newer))
      void this.load();
  }

  private isCurrent(generation: number) {
    return !this.disposed && generation === this.generation;
  }

  private async readChecked(request: PromptRequest, generation: number) {
    const page = await readPrompts(this.agentId, this.timeline, request, () =>
      this.isCurrent(generation),
    );
    // A tail scan can cross into an older page while the timeline resets.
    if (request.direction === "tail" && page.reset) throw new Error("Prompt history changed.");
    return page;
  }

  private async validateSelection(
    tail: PromptPage,
    previous: Prompt,
    generation: number,
  ): Promise<ValidatedSelection> {
    const atTail = tail.rows.find(({ seq }) => seq === previous.seq);
    if (atTail) return { page: tail, selected: samePrompt(previous, atTail) ? atTail : undefined };
    if (!tail.endCursor || previous.seq > tail.endCursor.seq) return { page: tail };
    const nearby = await this.readChecked(
      {
        direction: "before",
        cursor: { epoch: tail.epoch, seq: previous.seq + 1 },
      },
      generation,
    );
    if (nearby.reset || nearby.epoch !== tail.epoch) return { page: tail, stale: true };
    const selected = nearby.rows.find((row) => samePrompt(previous, row));
    if (selected) return { page: nearby, selected };
    return { page: tail };
  }

  private async revalidate(generation: number) {
    // Reconnect does not replay rewinds. Refresh the tail even when the reader
    // has evicted its newest rows, and keep only rows read on this observation.
    this.dirty = false;
    const previous = this.rows[this.index];
    const request = { direction: "tail" as const };
    let tail = await this.readChecked(request, generation);
    if (!this.isCurrent(generation)) return;
    let restored: ValidatedSelection = { page: tail };
    if (previous && !tail.timedOut && tail.epoch === this.epoch)
      restored = await this.validateSelection(tail, previous, generation);
    if (!this.isCurrent(generation)) return;
    if (restored.stale) {
      tail = await this.readChecked(request, generation);
      if (!this.isCurrent(generation)) return;
      restored = { page: tail };
    }
    const { page, selected } = restored;
    this.epoch = tail.epoch;
    this.head = tail.endCursor;
    this.older = page.hasOlder ? page.startCursor : null;
    this.newer = page === tail || !selected ? null : { seq: selected.seq, epoch: tail.epoch };
    this.offset = this.newer ? null : 0;
    this.selected = selected?.seq;
    this.rows = [...page.rows].sort((a, b) => b.seq - a.seq);
    this.needsValidation = false;
    if (tail.timedOut) this.failed = "tail";
    this.trim(page === tail ? "tail" : "before");
    this.publish();
  }

  private request(warmOlder: boolean): PromptRequest | undefined {
    if (this.epoch === null || (this.dirty && !this.head && !this.newer)) {
      this.dirty = false;
      return { direction: "tail" };
    }
    if (this.newer && (this.seek?.direction === "after" || !this.rows.length))
      return { direction: "after", cursor: this.newer };
    if (this.seek?.direction === "before" && this.older)
      return { direction: "before", cursor: this.older };
    if (this.dirty && this.head && !this.newer) {
      this.dirty = false;
      return { direction: "after", cursor: this.head };
    }
    if (warmOlder && this.older && this.rows.length - this.index < 12)
      return { direction: "before", cursor: this.older };
  }

  private mergeRows(rows: Prompt[]) {
    const bySeq = new Map(this.rows.map((row) => [row.seq, row]));
    let added = 0;
    for (const row of rows) {
      const saved = bySeq.get(row.seq);
      if (!saved) added++;
      if (!samePrompt(saved, row)) bySeq.set(row.seq, row);
    }
    this.rows = [...bySeq.values()].sort((a, b) => b.seq - a.seq);
    return added;
  }

  private advanceWindow(
    page: PromptPage,
    direction: ReadDirection,
    added: number,
    canContinue: boolean,
  ) {
    if (direction === "after") {
      this.newer = page.hasNewer ? page.endCursor : null;
      if (!this.newer) this.offset = 0;
      else if (this.offset !== null) this.offset = Math.max(this.offset - added, 0);
    } else {
      this.older = page.hasOlder ? page.startCursor : null;
      if (direction === "tail") this.offset = 0;
    }
    if (page.endCursor && (!this.head || this.head.seq < page.endCursor.seq))
      this.head = page.endCursor;
    if (direction === "after" && page.hasNewer && !this.seek && canContinue) {
      // Continue live catch-up within this load. At the limit, leave the newer
      // cursor available so the reader can resume with another tap.
      this.head = page.endCursor;
      this.newer = null;
      this.dirty = true;
    }
  }

  private accept(page: PromptPage, request: PromptRequest, canContinue: boolean) {
    const { direction } = request;
    if (page.reset || (direction !== "tail" && page.epoch !== request.cursor.epoch)) {
      this.reset();
      return false;
    }
    if (this.epoch !== null && this.epoch !== page.epoch) this.reset();
    this.epoch = page.epoch;
    const previous = this.rows[this.index]?.seq;
    this.advanceWindow(page, direction, this.mergeRows(page.rows), canContinue);
    if (this.listeners.size && previous !== undefined) this.selected = previous;
    else if (direction !== "before") this.selected = undefined;
    this.advanceSeek();
    return this.trim(direction);
  }

  private advanceSeek() {
    const seek = this.seek;
    if (!seek) return;
    const row =
      seek.direction === "before"
        ? this.rows.find(({ seq }) => seq < seek.seq)
        : this.rows.findLast(({ seq }) => seq > seek.seq);
    if (row) this.selected = row.seq;
    if (row || !(seek.direction === "before" ? this.older : this.newer)) this.seek = undefined;
  }

  private trim(direction: ReadDirection) {
    if (this.epoch === null) return false;
    const index = this.index;
    let first = 0;
    let last = this.rows.length - 1;
    let size = this.rows.reduce((total, row) => total + row.text.length, 0);
    while (first < last && (last - first + 1 > promptLimit || size > textLimit)) {
      if (first < index && (direction === "before" || index === last))
        size -= this.rows[first++].text.length;
      else size -= this.rows[last--].text.length;
    }
    if (first > 0) {
      if (this.offset !== null) this.offset += first;
      this.newer = { seq: this.rows[first].seq, epoch: this.epoch };
    }
    const evictedOlder = last < this.rows.length - 1;
    if (evictedOlder) this.older = { seq: this.rows[last].seq, epoch: this.epoch };
    if (first > 0 || evictedOlder) this.rows = this.rows.slice(first, last + 1);
    return evictedOlder;
  }

  private async waitUntilReady(observation: Observation) {
    try {
      await observation.ready;
      return this.stop === observation && !this.disposed;
    } catch {
      return false;
    }
  }

  private async validateCurrent() {
    const generation = this.generation;
    try {
      await this.revalidate(generation);
      return true;
    } catch (error) {
      if (generation !== this.generation) return true;
      if (accessDenied(error)) this.reset();
      this.failed = "validation";
      return false;
    }
  }

  private failRead(direction: ReadDirection) {
    // An opened, empty chat has no cursor. Retry its tail after a failed
    // refresh just as we retry a failed forward catch-up from a known cursor.
    if (direction === "tail" || (direction === "after" && !this.newer)) this.dirty = true;
    this.failed = direction;
  }

  private async readNext(request: PromptRequest, generation: number, canContinue: boolean) {
    try {
      const page = await this.readChecked(request, generation);
      if (!this.isCurrent(generation)) return false;
      const evictedOlder = this.accept(page, request, canContinue);
      if (page.timedOut) this.failed = request.direction;
      this.publish();
      return evictedOlder;
    } catch (error) {
      if (this.isCurrent(generation)) {
        if (accessDenied(error)) this.reset();
        this.failRead(request.direction);
      }
      return false;
    }
  }

  private finishLoad() {
    this.seek = undefined;
    this.reading = undefined;
    if (!this.failed) {
      // An event can invalidate the final scan while its load still owns the reader.
      if (this.needsValidation || this.epoch === null) this.failed = "validation";
      else if (this.dirty && !this.newer) this.failed = "after";
    }
    this.publish();
  }

  private async load() {
    if (this.reading || this.disposed || !this.stop) return;
    const reading = Symbol();
    this.reading = reading;
    this.failed = null;
    this.publish();
    try {
      let prefetchOlder = true;
      for (
        let scans = 0;
        scans < scansPerLoad && this.listeners.size && this.reading === reading;
        scans++
      ) {
        // Subscribe before reading so events that race the page are observed.
        const observation = this.stop;
        if (!observation) break;
        if (!(await this.waitUntilReady(observation)) || this.reading !== reading) continue;
        if (this.needsValidation) {
          if (!(await this.validateCurrent()) || this.failed) break;
          prefetchOlder = false;
          continue;
        }
        const request = this.request(prefetchOlder && scans < 3);
        if (!request) break;
        // An older prefetch after a newer read can evict the rows just loaded.
        if (request.direction === "after") prefetchOlder = false;
        // Speculation must not reread older rows immediately after evicting them.
        if (await this.readNext(request, this.generation, scans + 1 < scansPerLoad))
          prefetchOlder = false;
        if (this.failed) break;
      }
    } finally {
      if (this.reading === reading) this.finishLoad();
    }
  }

  retry = () => {
    this.watch();
    void this.load();
  };

  move(direction: Direction) {
    if (this.needsValidation) return;
    const index = this.index;
    const row = this.rows[index + (direction === "before" ? 1 : -1)];
    if (row) {
      this.seek = undefined;
      this.selected = row.seq;
      this.publish();
      if (direction === "before" && this.older && this.rows.length - index <= 3) this.retry();
    } else {
      const current = this.rows[index];
      if (current && (direction === "before" ? this.older : this.newer)) {
        this.seek = { direction, seq: current.seq };
        this.publish();
        this.retry();
      }
    }
  }

  dispose() {
    this.disposed = true;
    this.listeners.clear();
    this.releaseObservation();
    this.reset();
    this.view = empty;
  }
}
