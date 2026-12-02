// Bootstrap step 2, per account: replay PRM's own social_account_history onto Centrifuge, oldest first and
// backdated, so a fresh Centrifuge gets this instance's whole timeline and not only the current state.
//
// One history row is one batch: every commit made for a row carries batchId = row.batchId,
// observedAt = row.detectedAt and source = commitSource(row.changeSource).
//   baseline (or the oldest row)  -> the account's create commit, built from the oldest known state
//                                    (or, when the account already exists, a set commit of that state)
//   direct row                    -> social_account commit: checkedOps(captureScope) + set ops for what the
//                                    row changed (profile fields from previous* -> value after, counts,
//                                    joined_at) + the image media op when the picture changed
//                                  + follow_batch from delta.followers/followingAdded/Lost
//   neighbour row                 -> nothing (the other side rebuilds it from the owning account's follow_batch)
//   origin remote, commit_hash set, or already queued -> nothing (Centrifuge has it, or will)
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Op } from "@centrifuge/protocol";
import { centrifugeOutbox, socialAccountHistory, type SocialAccount, type SocialAccountHistory } from "@shared/schema";
import { isStoredImageUrl } from "../../prm-s3";
import { enqueueAccountChanges, enqueueFollowBatch, ensureAccountCreatedDetailed } from "../account-commits";
import { checkedOps, commitSource } from "../commit-builder";
import type { DbExec } from "../db-exec";

const SOURCE = "bootstrap";

/** Text fields the journal keeps a previous value for. */
const TEXT_FIELDS = [
  { name: "username", prm: "username", previous: "previousUsername" },
  { name: "nickname", prm: "nickname", previous: "previousNickname" },
  { name: "bio", prm: "bio", previous: "previousBio" },
  { name: "location", prm: "location", previous: "previousLocation" },
] as const;

export interface HistoryStep {
  row: SocialAccountHistory;
  /** The whole replayed state before the row. */
  before: Partial<SocialAccount>;
  /** Only the fields the row records, as they were after it. */
  after: Partial<SocialAccount>;
  /** The picture the row changed to, when it changed one. */
  imageUrl: string | null;
}

export interface HistoryPlan {
  /** The oldest known state: the current row with every journaled change undone. */
  initial: Partial<SocialAccount>;
  initialAt: Date;
  initialImageUrl: string | null;
  /** The baseline row the initial state stands for, when there is one and it is still to send. */
  initialRow: SocialAccountHistory | null;
  /** The oldest row is still to send, so Centrifuge has nothing of this account's past yet. */
  sendInitial: boolean;
  /** Rows still to send, oldest first. */
  steps: HistoryStep[];
  currentImageUrl: string | null;
  /** When PRM first saw the current picture. */
  currentImageSince: Date;
}

const names = (r: SocialAccountHistory, field: string) => (r.profileFieldsChanged ?? []).includes(field);

/** Ids of `rows` whose commit is already in the outbox (anything but failed). */
async function queuedHistoryIds(exec: DbExec, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await exec
    .select({ id: sql<string>`${centrifugeOutbox.commit}->>'historyId'` })
    .from(centrifugeOutbox)
    .where(and(inArray(sql`${centrifugeOutbox.commit}->>'historyId'`, ids), ne(centrifugeOutbox.status, "failed")));
  return new Set(rows.map((r) => r.id));
}

/** Reads the account's journal and works out what is still to send. `fallbackAt` dates an account with no history. */
export async function planHistory(exec: DbExec, current: SocialAccount, fallbackAt: Date): Promise<HistoryPlan> {
  const rows = await exec
    .select()
    .from(socialAccountHistory)
    .where(
      and(
        eq(socialAccountHistory.socialAccountId, current.id),
        ne(socialAccountHistory.entryKind, "neighbour"),
        eq(socialAccountHistory.isAnalysis, false),
      ),
    )
    .orderBy(asc(socialAccountHistory.detectedAt), asc(socialAccountHistory.id));
  const queued = await queuedHistoryIds(
    exec,
    rows.filter((r) => r.origin !== "remote" && !r.commitHash).map((r) => r.id),
  );
  const sendable = (r: SocialAccountHistory) => r.origin !== "remote" && !r.commitHash && !queued.has(r.id);

  // Backwards from the current row: each row's after-value is what the walk holds when it reaches the row,
  // and the row's previous* value is what held before it (reverse-delta journal, see schema.ts).
  const value: Partial<SocialAccount> = {
    ...Object.fromEntries(TEXT_FIELDS.map((f) => [f.prm, current[f.prm]])),
    joinedAt: current.joinedAt,
    imageUrl: current.imageUrl,
  };
  const afterText = new Map<string, Partial<SocialAccount>>();
  const afterImage = new Map<string, string | null>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    const after: Partial<SocialAccount> = {};
    for (const f of TEXT_FIELDS) {
      if (!names(r, f.name)) continue;
      (after as Record<string, unknown>)[f.prm] = value[f.prm];
      (value as Record<string, unknown>)[f.prm] = r[f.previous];
    }
    // joined_at has no previous column: it is only ever filled in.
    if (names(r, "joined")) {
      after.joinedAt = value.joinedAt;
      value.joinedAt = null;
    }
    if (names(r, "image")) {
      afterImage.set(r.id, value.imageUrl ?? null);
      value.imageUrl = r.previousImageUrl;
    }
    afterText.set(r.id, after);
  }

  const first = rows[0];
  const baseline = first?.entryKind === "baseline" ? first : null;
  // Counts move forwards: each row records them as they were after it.
  const initial: Partial<SocialAccount> = {
    ...current,
    ...value,
    followersCount: baseline
      ? baseline.followersAfter
      : first
        ? first.followersAfter - first.followersAdded + first.followersLost
        : current.followersCount,
    followingCount: baseline
      ? baseline.followingAfter
      : first
        ? first.followingAfter - first.followingAdded + first.followingLost
        : current.followingCount,
    reportedFollowersCount: first ? (baseline?.reportedFollowersAfter ?? null) : current.reportedFollowersCount,
    reportedFollowingCount: first ? (baseline?.reportedFollowingAfter ?? null) : current.reportedFollowingCount,
    // Not journaled; the current-state observation sends today's value.
    reportedPostsCount: null,
  };

  const steps: HistoryStep[] = [];
  let state = initial;
  let currentImageSince = first?.detectedAt ?? fallbackAt;
  for (const r of baseline ? rows.slice(1) : rows) {
    const after: Partial<SocialAccount> = {
      ...afterText.get(r.id),
      followersCount: r.followersAfter,
      followingCount: r.followingAfter,
      ...(r.reportedFollowersAfter !== null ? { reportedFollowersCount: r.reportedFollowersAfter } : {}),
      ...(r.reportedFollowingAfter !== null ? { reportedFollowingCount: r.reportedFollowingAfter } : {}),
    };
    if (names(r, "image")) currentImageSince = r.detectedAt;
    if (sendable(r)) steps.push({ row: r, before: state, after, imageUrl: afterImage.get(r.id) ?? null });
    state = { ...state, ...after };
  }

  return {
    initial,
    initialAt: first?.detectedAt ?? fallbackAt,
    initialImageUrl: value.imageUrl ?? null,
    initialRow: baseline && sendable(baseline) ? baseline : null,
    sendInitial: !!first && sendable(first),
    steps,
    currentImageUrl: current.imageUrl,
    currentImageSince,
  };
}

/** Stored pictures the plan will send, for uploading ahead of the transaction. */
export function planPictureUrls(plan: HistoryPlan): string[] {
  const urls = [
    ...(plan.sendInitial ? [plan.initialImageUrl] : []),
    ...plan.steps.map((s) => s.imageUrl),
    plan.currentImageUrl,
  ];
  return [...new Set(urls.filter((u): u is string => !!u && isStoredImageUrl(u)))];
}

/** The row's follower/following delta as a follow_batch in the row's batch (stubs for the ids it names go first). */
async function enqueueRowFollows(tx: DbExec, localId: string, row: SocialAccountHistory, source: string): Promise<void> {
  const d = (row.delta ?? {}) as Partial<Record<"followersAdded" | "followersLost" | "followingAdded" | "followingLost", string[]>>;
  await enqueueFollowBatch(tx, {
    localId,
    followerIdsAdded: d.followersAdded ?? [],
    followerIdsRemoved: d.followersLost ?? [],
    followingIdsAdded: d.followingAdded ?? [],
    followingIdsRemoved: d.followingLost ?? [],
    source,
    observedAt: row.detectedAt,
    batchId: row.batchId,
  });
}

/**
 * Enqueues the plan: the create (from the oldest state) if the account has none, the initial state and
 * picture, then every row still to send. `imageOps` maps picture urls to their uploaded media op; a
 * picture missing from it is left out. Returns what ensureAccountCreatedDetailed said (false: not pushed).
 */
export async function enqueueHistory(
  tx: DbExec,
  localId: string,
  plan: HistoryPlan,
  imageOps: Map<string, Op>,
): Promise<"created" | "exists" | false> {
  const initialSource = plan.initialRow ? commitSource(plan.initialRow.changeSource) : SOURCE;
  const created = await ensureAccountCreatedDetailed(
    tx,
    localId,
    initialSource,
    plan.initialAt,
    { historyId: plan.initialRow?.id, initial: plan.initial, batchId: plan.initialRow?.batchId },
  );
  if (created === false) return false;

  const sent = new Set<string>();
  const imageOp = (url: string | null): Op[] => {
    const op = url ? imageOps.get(url) : undefined;
    if (!op) return [];
    sent.add(url!);
    return [op];
  };

  if (plan.sendInitial) {
    // A create just queued already carries the initial state, so only the picture is left; an account that
    // already existed (a stub, or one another instance made) gets the initial state as a set.
    await enqueueAccountChanges(tx, {
      localId,
      before: created === "created" ? plan.initial : {},
      after: plan.initial,
      extraOps: imageOp(plan.initialImageUrl),
      source: initialSource,
      observedAt: plan.initialAt,
      batchId: plan.initialRow?.batchId,
      historyId: plan.initialRow?.id,
    });
    if (plan.initialRow) await enqueueRowFollows(tx, localId, plan.initialRow, initialSource);
  }

  for (const s of plan.steps) {
    const source = commitSource(s.row.changeSource);
    await enqueueAccountChanges(tx, {
      localId,
      before: s.before,
      after: s.after,
      extraOps: [...checkedOps(s.row.captureScope), ...imageOp(s.imageUrl)],
      source,
      observedAt: s.row.detectedAt,
      batchId: s.row.batchId,
      historyId: s.row.id,
    });
    await enqueueRowFollows(tx, localId, s.row, source);
  }

  // The current picture, when no row above carried it (its change was sent before, or predates the journal
  // and the oldest row was sent before): its own commit, dated when PRM first saw it.
  if (plan.currentImageUrl && !sent.has(plan.currentImageUrl)) {
    const op = imageOp(plan.currentImageUrl);
    if (op.length) {
      await enqueueAccountChanges(tx, {
        localId,
        before: {},
        after: {},
        extraOps: op,
        source: SOURCE,
        observedAt: plan.currentImageSince,
      });
    }
  }
  return created;
}
