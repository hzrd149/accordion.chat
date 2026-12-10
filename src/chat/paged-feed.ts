import { BehaviorSubject, Subscription, type Observable } from "rxjs";

export interface MessageCoordinate {
  ms: number;
  id: string;
}

export interface MessagePage<T> {
  rows: T[];
  provisional?: boolean;
  complete: boolean;
  next?: MessageCoordinate;
}

export interface PagedFeedState<T> {
  rows: T[];
  loading: boolean;
  localEnd: boolean;
  anchored: boolean;
  error?: string;
}

interface Page<T> {
  before?: MessageCoordinate;
  value?: MessagePage<T>;
  subscription: Subscription;
  error?: string;
  /** Emission counts, for diagnostics: how often the window re-emitted provisional vs settled. */
  opened: number;
  provisionals: number;
  settled: number;
  lastSettledAt?: number;
}

const sameCoordinate = (a?: MessageCoordinate, b?: MessageCoordinate) =>
  a?.id === b?.id && a?.ms === b?.ms;

/** Live bounded SDK pages. A moved page boundary rebinds its successors so
 * arrivals/deletions cannot leave holes between independently observed pages.
 * Only the mounted feed owns pagination; badges and other readers stay independent.
 */
export class PagedFeed<T> {
  readonly state$ = new BehaviorSubject<PagedFeedState<T>>({ rows: [], loading: true, localEnd: false, anchored: false });
  private pages: Page<T>[] = [];
  private wanted = 1;
  private queued = false;
  private disposed = false;
  private readonly read: (before?: MessageCoordinate) => Observable<MessagePage<T>>;
  private readonly id: (row: T) => string;
  private readonly coordinate: (row: T) => MessageCoordinate;
  private oldest?: MessageCoordinate;

  constructor(
    read: (before?: MessageCoordinate) => Observable<MessagePage<T>>,
    id: (row: T) => string,
    coordinate: (row: T) => MessageCoordinate,
  ) {
    this.read = read;
    this.id = id;
    this.coordinate = coordinate;
  }

  start() {
    if (!this.disposed && !this.pages.length) this.open();
  }

  /** Open directly at a known signed coordinate without walking intervening pages. */
  seek(before?: MessageCoordinate) {
    if (this.disposed) return;
    this.trim(0);
    this.wanted = 1;
    this.oldest = undefined;
    this.open(before);
  }

  latest = () => this.seek();

  loadOlder = () => {
    const state = this.state$.value;
    if (this.disposed || state.loading || state.localEnd || state.error) return;
    this.wanted++;
    this.reconcile();
  };

  retry = () => {
    if (this.disposed) return;
    const failed = this.pages.findIndex((page) => page.error ||
      (page.value && !page.value.provisional && !page.value.complete && !page.value.next));
    if (failed < 0) return;
    const before = this.pages[failed].before;
    this.trim(failed);
    this.open(before);
  };

  dispose() {
    this.disposed = true;
    this.trim(0);
    this.state$.complete();
  }

  /** What each page holds, for diagnostics (performance tests, hang reports). */
  inspect() {
    return {
      wanted: this.wanted,
      pages: this.pages.map((page) => ({
        before: page.before,
        error: page.error,
        state: !page.value ? "pending" : page.value.provisional ? "provisional" : page.value.complete ? "complete" : "partial",
        rows: page.value?.rows.length ?? 0,
        next: page.value?.next,
        ageMs: Date.now() - page.opened,
        provisionals: page.provisionals,
        settled: page.settled,
        sinceSettledMs: page.lastSettledAt === undefined ? undefined : Date.now() - page.lastSettledAt,
      })),
    };
  }

  private trim(index: number) {
    for (const page of this.pages.splice(index)) page.subscription.unsubscribe();
  }

  private open(before?: MessageCoordinate) {
    const page: Page<T> = { before, subscription: new Subscription(), opened: Date.now(), provisionals: 0, settled: 0 };
    this.pages.push(page);
    this.publish();
    page.subscription.add(this.read(before).subscribe({
      next: (value) => {
        page.value = value;
        if (value.provisional) page.provisionals++;
        else {
          page.settled++;
          page.lastSettledAt = Date.now();
        }
        page.error = undefined;
        this.schedule();
      },
      error: (error: unknown) => {
        page.error = error instanceof Error ? error.message : String(error);
        this.schedule();
      },
    }));
  }

  private schedule() {
    if (this.queued || this.disposed) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (!this.disposed) this.reconcile();
    });
  }

  private reconcile() {
    for (let index = 0; index < this.pages.length; index++) {
      const page = this.pages[index];
      const value = page.value;
      if (page.error || !value || value.provisional) break;
      if (!value.next) {
        this.trim(index + 1);
        break;
      }
      if ((page.before && !older(value.next, page.before)) ||
        this.pages.slice(0, index).some((prior) => sameCoordinate(prior.before, value.next))) {
        page.error = "Channel history did not advance. Retry the local read.";
        this.trim(index + 1);
        break;
      }
      const following = this.pages[index + 1];
      if (following && !sameCoordinate(following.before, value.next)) this.trim(index + 1);
      // A busy live head can push the reader's oldest loaded row out of the
      // requested page count. Retain that depth rather than silently truncating it.
      if (index + 1 === this.wanted && this.oldest && older(this.oldest, value.next)) this.wanted++;
      if (!this.pages[index + 1] && index + 1 < this.wanted) {
        this.open(value.next);
        break;
      }
    }
    this.publish();
  }

  private publish() {
    const rows = new Map<string, T>();
    let loading = !this.pages.length;
    let error: string | undefined;
    let tail: MessagePage<T> | undefined;
    // Do not expose stale descendants across an unresolved policy or boundary.
    for (const [index, page] of this.pages.entries()) {
      if (page.error) { error = page.error; break; }
      const value = page.value;
      if (!value || value.provisional) { loading = true; break; }
      for (const row of value.rows) {
        if (!rows.has(this.id(row))) rows.set(this.id(row), row);
        const position = this.coordinate(row);
        if (!this.oldest || older(position, this.oldest)) this.oldest = position;
      }
      tail = value;
      if (!value.next) {
        if (!value.complete) error = "Channel history is not ready. Retry the local read.";
        break;
      }
      const following = this.pages[index + 1];
      if (following && !sameCoordinate(following.before, value.next)) { loading = true; break; }
    }
    this.state$.next({
      rows: [...rows.values()],
      loading,
      localEnd: !loading && !error && !!tail?.complete && !tail.next,
      anchored: this.pages[0]?.before !== undefined,
      error,
    });
  }
}

function older(a: MessageCoordinate, b: MessageCoordinate) {
  return a.ms < b.ms || (a.ms === b.ms && a.id > b.id);
}
