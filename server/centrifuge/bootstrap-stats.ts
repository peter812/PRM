// Where the bootstrap's time goes (step 2). One BootstrapStats per run of the account step; the
// latest is kept in memory so Settings → Centrifuge can show it while the run goes and after it ends.
import type { BootstrapTiming, BootstrapTimingPhase } from "@shared/centrifuge-status";
import { pool } from "../db";
import type { Limiter } from "./limit";
import type { UploadTiming } from "./media-upload";

/** Work done many at a time. Their totals are summed across everything in flight, so they add up to more than the run's length. */
export type Phase =
  "accountChecks" | "centrifugeLookup" | "postRows" | "transferQueue" | "s3Read" | "uploadIntent" | "uploadPut";

/** The commit loop, which runs one thing at a time: these add up to (about) the run's length. */
export type LoopPart = "readingPages" | "waitingForUploads" | "committing" | "drainingOutbox";

const PHASES: Phase[] = [
  "accountChecks",
  "centrifugeLookup",
  "postRows",
  "transferQueue",
  "s3Read",
  "uploadIntent",
  "uploadPut",
];
const LOOP_PARTS: LoopPart[] = ["readingPages", "waitingForUploads", "committing", "drainingOutbox"];
const WINDOW_MS = 60_000;

/** Totals for one second (t is the second's start, in ms). */
interface Event {
  t: number;
  accounts: number;
  images: number;
  bytesRead: number;
  bytesPut: number;
}

const mbit = (bytes: number, ms: number) => (ms > 0 ? (bytes * 8) / 1e6 / (ms / 1000) : 0);
const round = (n: number, places = 1) => Math.round(n * 10 ** places) / 10 ** places;

export class BootstrapStats {
  private readonly started = Date.now();
  private ended: number | null = null;
  private readonly phases = new Map<Phase, { count: number; totalMs: number; maxMs: number }>();
  private readonly loop: Record<LoopPart, number> = {
    readingPages: 0,
    waitingForUploads: 0,
    committing: 0,
    drainingOutbox: 0,
  };
  private readonly totals = {
    accounts: 0,
    images: 0,
    imagesUploaded: 0,
    imagesAlreadyThere: 0,
    imagesFailed: 0,
    bytesRead: 0,
    bytesPut: 0,
  };
  private linked = 0;
  private bytesSaved = 0;
  private events: Event[] = [];
  private transfersActive = 0;
  private transfersQueued = 0;
  private accountsPreparing = 0;

  get refStats(): { linked: number; bytesSaved: number } {
    return { linked: this.linked, bytesSaved: this.bytesSaved };
  }

  constructor(
    private readonly transferLimit: number,
    private readonly accountsAhead: number,
  ) {}

  add(phase: Phase, ms: number): void {
    const p = this.phases.get(phase) ?? { count: 0, totalMs: 0, maxMs: 0 };
    p.count += 1;
    p.totalMs += ms;
    if (ms > p.maxMs) p.maxMs = ms;
    this.phases.set(phase, p);
  }

  async time<T>(phase: Phase, fn: () => Promise<T>): Promise<T> {
    const t = performance.now();
    try {
      return await fn();
    } finally {
      this.add(phase, performance.now() - t);
    }
  }

  async timeLoop<T>(part: LoopPart, fn: () => Promise<T>): Promise<T> {
    const t = performance.now();
    try {
      return await fn();
    } finally {
      this.loop[part] += performance.now() - t;
    }
  }

  /** Wraps the step's transfer limiter to count what waits for a slot and what holds one. */
  limit(run: Limiter): Limiter {
    return <T>(fn: () => Promise<T>): Promise<T> => {
      const queuedAt = performance.now();
      this.transfersQueued += 1;
      return run(async () => {
        this.transfersQueued -= 1;
        this.add("transferQueue", performance.now() - queuedAt);
        this.transfersActive += 1;
        try {
          return await fn();
        } finally {
          this.transfersActive -= 1;
        }
      });
    };
  }

  /** Counts an account as being prepared until `p` settles. */
  preparing(p: Promise<unknown>): void {
    this.accountsPreparing += 1;
    const done = () => {
      this.accountsPreparing -= 1;
    };
    p.then(done, done);
  }

  imageRead(bytes: number): void {
    this.totals.bytesRead += bytes;
    this.push({ bytesRead: bytes });
  }

  /** From uploadOriginal: the upload-intent call, and the PUT when Centrifuge didn't have it yet. */
  uploaded = (t: UploadTiming): void => {
    this.add("uploadIntent", t.intentMs);
    this.totals.images += 1;
    if (t.linked) {
      this.linked += 1;
      this.bytesSaved += t.bytesSaved;
    }
    if (t.putMs === null) {
      this.totals.imagesAlreadyThere += 1;
      this.push({ images: 1 });
    } else {
      this.add("uploadPut", t.putMs);
      this.totals.imagesUploaded += 1;
      this.totals.bytesPut += t.bytes;
      this.push({ images: 1, bytesPut: t.bytes });
    }
  };

  imageFailed(): void {
    this.totals.imagesFailed += 1;
  }

  accountDone(): void {
    this.totals.accounts += 1;
    this.push({ accounts: 1 });
  }

  finish(): void {
    this.ended ??= Date.now();
  }

  /** Adds to the one-second bucket for now; buckets older than the window are dropped. */
  private push(e: Partial<Omit<Event, "t">>): void {
    const now = Date.now();
    const sec = Math.floor(now / 1000) * 1000;
    let b = this.events[this.events.length - 1];
    if (!b || b.t !== sec) {
      b = { t: sec, accounts: 0, images: 0, bytesRead: 0, bytesPut: 0 };
      this.events.push(b);
      while (this.events.length > 0 && this.events[0].t < now - WINDOW_MS - 1000) this.events.shift();
    }
    b.accounts += e.accounts ?? 0;
    b.images += e.images ?? 0;
    b.bytesRead += e.bytesRead ?? 0;
    b.bytesPut += e.bytesPut ?? 0;
  }


  snapshot(): BootstrapTiming {
    const end = this.ended ?? Date.now();
    const elapsedMs = end - this.started;
    const windowStart = Math.max(this.started, end - WINDOW_MS);
    const windowMs = end - windowStart;
    const recent = { accounts: 0, images: 0, bytesRead: 0, bytesPut: 0 };
    for (const e of this.events) {
      if (e.t + 1000 <= windowStart) continue;
      recent.accounts += e.accounts;
      recent.images += e.images;
      recent.bytesRead += e.bytesRead;
      recent.bytesPut += e.bytesPut;
    }

    const phases = {} as Record<Phase, BootstrapTimingPhase>;
    for (const name of PHASES) {
      const p = this.phases.get(name) ?? { count: 0, totalMs: 0, maxMs: 0 };
      phases[name] = {
        count: p.count,
        totalMs: Math.round(p.totalMs),
        avgMs: p.count ? round(p.totalMs / p.count) : 0,
        maxMs: Math.round(p.maxMs),
      };
    }
    const loop = {} as Record<LoopPart, number>;
    for (const part of LOOP_PARTS) loop[part] = Math.round(this.loop[part]);

    const poolMax = (pool as unknown as { options?: { max?: number } }).options?.max ?? null;
    const now = {
      transfersActive: this.transfersActive,
      transfersQueued: this.transfersQueued,
      transferLimit: this.transferLimit,
      accountsPreparing: this.accountsPreparing,
      accountsAhead: this.accountsAhead,
      dbPool: {
        total: pool.totalCount,
        idle: pool.idleCount,
        waiting: pool.waitingCount,
        max: poolMax,
      },
    };

    const timing: BootstrapTiming = {
      startedAt: new Date(this.started).toISOString(),
      endedAt: this.ended ? new Date(this.ended).toISOString() : null,
      elapsedMs,
      loop,
      phases,
      totals: { ...this.totals },
      rates: {
        windowSec: Math.round(windowMs / 1000),
        accountsPerMin: windowMs > 0 ? round((recent.accounts * 60_000) / windowMs) : 0,
        imagesPerSec: windowMs > 0 ? round((recent.images * 1000) / windowMs) : 0,
        readMbps: round(mbit(recent.bytesRead, windowMs)),
        uploadMbps: round(mbit(recent.bytesPut, windowMs)),
        overallAccountsPerMin: elapsedMs > 0 ? round((this.totals.accounts * 60_000) / elapsedMs) : 0,
        overallImagesPerSec: elapsedMs > 0 ? round((this.totals.images * 1000) / elapsedMs) : 0,
      },
      now,
      hint: "",
    };
    timing.hint = hintFor(timing);
    return timing;
  }

  /** One line for the server log. */
  summaryLine(): string {
    const s = this.snapshot();
    const pct = (ms: number) => (s.elapsedMs > 0 ? Math.round((ms / s.elapsedMs) * 100) : 0);
    const ph = s.phases;
    return (
      `[bootstrap] timing: ${s.rates.accountsPerMin} accounts/min, ${s.rates.imagesPerSec} images/s, ` +
      `read ${s.rates.readMbps} Mbit/s, upload ${s.rates.uploadMbps} Mbit/s, ` +
      `linked ${this.linked}, bytes saved ${this.bytesSaved} | loop: ` +
      `waiting for uploads ${pct(s.loop.waitingForUploads)}%, committing ${pct(s.loop.committing)}%, ` +
      `draining outbox ${pct(s.loop.drainingOutbox)}%, reading pages ${pct(s.loop.readingPages)}% | avg ms: ` +
      `s3 read ${ph.s3Read.avgMs}, upload intent ${ph.uploadIntent.avgMs}, put ${ph.uploadPut.avgMs}, ` +
      `queue ${ph.transferQueue.avgMs}, lookup ${ph.centrifugeLookup.avgMs}, post rows ${ph.postRows.avgMs}, ` +
      `account checks ${ph.accountChecks.avgMs} | db pool ${s.now.dbPool.total - s.now.dbPool.idle}/${s.now.dbPool.max ?? "?"} busy, ` +
      `${s.now.dbPool.waiting} waiting | ${s.hint}`
    );
  }
}

/** A plain-language guess at what is holding the run back, from where the commit loop waits. */
function hintFor(s: BootstrapTiming): string {
  if (s.elapsedMs < 15_000) return "Gathering timings…";
  const share = (ms: number) => ms / s.elapsedMs;
  const ph = s.phases;
  if (share(s.loop.drainingOutbox) > 0.35) {
    return "Mostly waiting for the outbox to drain: pushing commits to Centrifuge is the slow part, not the images.";
  }
  if (share(s.loop.committing) > 0.35) {
    return "Mostly in each account's transaction: the local database writes are the slow part.";
  }
  if (share(s.loop.waitingForUploads) > 0.5) {
    if (s.now.dbPool.waiting > 0) {
      return "Waiting on image prep, and queries are queuing for a database connection: the DB pool is the limit.";
    }
    if (s.now.transfersQueued > 0 || ph.transferQueue.avgMs > Math.max(ph.s3Read.avgMs, 50)) {
      return "Waiting on image prep, and images queue for a transfer slot: every slot is busy. Look at the S3 read and upload times per image.";
    }
    const slowest = (
      [
        ["S3 reads", ph.s3Read.avgMs],
        ["upload-intent calls", ph.uploadIntent.avgMs],
        ["PUTs to Centrifuge's store", ph.uploadPut.avgMs],
        ["post row reads", ph.postRows.avgMs],
        ["Centrifuge lookups", ph.centrifugeLookup.avgMs],
      ] as const
    ).reduce((a, b) => (b[1] > a[1] ? b : a));
    return `Waiting on image prep with free transfer slots: not enough work is fed in. Slowest step per item: ${slowest[0]} (${slowest[1]} ms).`;
  }
  return "No single stage dominates.";
}

let latest: BootstrapStats | null = null;

export function startBootstrapStats(transferLimit: number, accountsAhead: number): BootstrapStats {
  latest = new BootstrapStats(transferLimit, accountsAhead);
  return latest;
}

export function clearBootstrapStats(): void {
  latest = null;
}

/** The latest step-2 run's timing (running or finished), or null before one has run in this process. */
export function bootstrapTiming(): BootstrapTiming | null {
  return latest ? latest.snapshot() : null;
}
