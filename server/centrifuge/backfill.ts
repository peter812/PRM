// Pulls the history Centrifuge already holds for an account PRM is following: every post and story, the
// highlights, and the profile history (username, display name, bio, location, picture) from before PRM
// started tracking the account. Pull-side only: nothing here writes the outbox, so a backfill never
// pushes another instance's history back to Centrifuge.
import { and, asc, eq, gt, isNotNull } from "drizzle-orm";
import { z } from "zod";
import {
  accountCommitsResponseSchema,
  highlightsResponseSchema,
  postsPageResponseSchema,
  type AccountCommitsResponse,
  type HighlightsResponse,
  type PostsPageResponse,
  type StoredCommit,
} from "@centrifuge/protocol";
import { photos, socialAccountHistory, socialAccounts } from "@shared/schema";
import { db } from "../db";
import { getCentrifugeConfig } from "./config";
import { queueMediaCopy } from "./media-jobs";
import { applyHighlightSnapshots, applyPostSnapshots } from "./posts-apply";
import { cfRequest } from "./transport";

/** History rows the backfill writes carry this change source; one existing row means the profile part already ran. */
export const BACKFILL_SOURCE = "centrifuge-backfill" as const;

const COMMITS_PAGE = 500;

type ProfileField = "username" | "nickname" | "bio" | "location" | "image";
const TEXT_FIELDS = ["username", "nickname", "bio", "location"] as const;
const PREVIOUS_COLUMN = {
  username: "previousUsername",
  nickname: "previousNickname",
  bio: "previousBio",
  location: "previousLocation",
} as const;

export interface BackfillResult {
  postPages: number;
  highlights: number;
  historyRows: number;
}

/** Posts (every kind, stories included) and highlights. applyPostSnapshots diffs, so a re-run is cheap. */
export async function backfillPostsAndHighlights(
  centrifugeId: string,
  localId: string,
): Promise<{ postPages: number; highlights: number }> {
  let postPages = 0;
  let cursor: string | undefined;
  do {
    const page = await cfRequest<PostsPageResponse>(
      "GET",
      `/v1/accounts/${encodeURIComponent(centrifugeId)}/posts`,
      {
        query: cursor ? { cursor } : undefined,
        schema: postsPageResponseSchema as unknown as z.ZodType<PostsPageResponse>,
      },
    );
    await db.transaction((tx) => applyPostSnapshots(tx, page, localId));
    postPages++;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);

  const highlights = await cfRequest<HighlightsResponse>(
    "GET",
    `/v1/accounts/${encodeURIComponent(centrifugeId)}/highlights`,
    { schema: highlightsResponseSchema as unknown as z.ZodType<HighlightsResponse> },
  );
  await db.transaction((tx) => applyHighlightSnapshots(tx, highlights, localId));

  return { postPages, highlights: highlights.highlights.length };
}

/** When Centrifuge accepted it bounds when it can have been seen; the server clamps the same way. */
function effectiveObservedMs(c: StoredCommit): number {
  const obs = Date.parse(c.observedAt);
  const acc = Date.parse(c.acceptedAt);
  if (!Number.isFinite(obs)) return acc;
  if (!Number.isFinite(acc)) return obs;
  return Math.min(obs, acc);
}

async function fetchAccountCommits(centrifugeId: string): Promise<StoredCommit[]> {
  const out: StoredCommit[] = [];
  let cursor: string | undefined;
  do {
    const page = await cfRequest<AccountCommitsResponse>(
      "GET",
      `/v1/accounts/${encodeURIComponent(centrifugeId)}/commits`,
      {
        query: cursor ? { limit: COMMITS_PAGE, cursor } : { limit: COMMITS_PAGE },
        schema: accountCommitsResponseSchema as unknown as z.ZodType<AccountCommitsResponse>,
      },
    );
    for (const c of page.items) if (c.entityType === "social_account") out.push(c);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
}

/** The url PRM already stores a picture at, if it has those bytes. */
async function storedUrlForSha(sha256: string): Promise<string | null> {
  const [row] = await db
    .select({ location: photos.location })
    .from(photos)
    .where(eq(photos.fileHash, sha256))
    .limit(1);
  return row?.location ?? null;
}

async function shaForStoredUrl(url: string): Promise<string | null> {
  const [row] = await db
    .select({ fileHash: photos.fileHash })
    .from(photos)
    .where(eq(photos.location, url))
    .limit(1);
  return row?.fileHash ?? null;
}

interface PendingRow {
  detectedAt: Date;
  fields: ProfileField[];
  previous: Partial<Record<ProfileField, string | null>>;
  followersAfter: number;
  followingAfter: number;
  commit: StoredCommit | null;
}

/**
 * Rebuilds the profile history from before PRM's own record of the account starts (T0: the account's
 * creation or its oldest local history entry, whichever is earlier).
 *
 * DECISION: only commits seen before T0 are replayed, and each becomes a history row stamped at its
 * (clamped) observedAt. PRM's own rows from T0 on are left exactly as they are, so the backfill only ever
 * adds the older part of the timeline. A closing row just before T0 joins the two when Centrifuge's last
 * value differs from what PRM saw first. Old pictures are copied in the background and fill the row's
 * previousImageUrl when they land.
 */
export async function backfillProfileHistory(centrifugeId: string, localId: string): Promise<number> {
  const [already] = await db
    .select({ id: socialAccountHistory.id })
    .from(socialAccountHistory)
    .where(and(eq(socialAccountHistory.socialAccountId, localId), eq(socialAccountHistory.changeSource, BACKFILL_SOURCE)))
    .limit(1);
  if (already) return 0;

  const [account] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, localId)).limit(1);
  if (!account) return 0;

  const localRows = await db
    .select()
    .from(socialAccountHistory)
    .where(eq(socialAccountHistory.socialAccountId, localId))
    .orderBy(asc(socialAccountHistory.detectedAt));

  const createdMs = account.createdAt ? account.createdAt.getTime() : Date.now();
  const t0 = Math.min(createdMs, localRows[0]?.detectedAt.getTime() ?? createdMs);

  const myUuid = getCentrifugeConfig().instanceUuid;
  const knownHashes = new Set(localRows.map((r) => r.commitHash).filter((h): h is string => !!h));
  const commits = (await fetchAccountCommits(centrifugeId))
    .filter((c) => c.authorInstance !== myUuid && effectiveObservedMs(c) < t0)
    .sort((a, b) => effectiveObservedMs(a) - effectiveObservedMs(b) || a.seq - b.seq);
  if (commits.length === 0) return 0;

  // Replay oldest first. The first value seen for a field is its baseline; each later difference is a change.
  const state: Partial<Record<ProfileField, string | null>> = {};
  let followers: number | null = null;
  let following: number | null = null;
  const pending: PendingRow[] = [];

  for (const c of commits) {
    const fields: ProfileField[] = [];
    const previous: PendingRow["previous"] = {};
    const note = (field: ProfileField, value: string | null) => {
      if (!(field in state)) {
        state[field] = value;
        return;
      }
      if (state[field] === value) return;
      if (!fields.includes(field)) {
        fields.push(field);
        previous[field] = state[field] ?? null;
      }
      state[field] = value;
    };

    for (const op of c.ops) {
      if (op.op === "set") {
        if ((TEXT_FIELDS as readonly string[]).includes(op.field)) {
          const v = typeof op.to === "string" ? op.to : null;
          // Same rule as the live apply: an empty username is never a real value.
          if (op.field === "username" && !v) continue;
          note(op.field as ProfileField, v);
        } else if (op.field === "followers_count" && typeof op.to === "number") {
          followers = op.to;
        } else if (op.field === "following_count" && typeof op.to === "number") {
          following = op.to;
        }
      } else if (op.op === "media" && op.field === "image") {
        note("image", op.sha256);
      }
    }

    if (fields.length > 0 && !knownHashes.has(c.hash)) {
      pending.push({
        detectedAt: new Date(effectiveObservedMs(c)),
        fields,
        previous,
        followersAfter: followers ?? 0,
        followingAfter: following ?? 0,
        commit: c,
      });
    }
  }

  // What PRM itself saw at T0: the previous value of its oldest row that changed the field, else today's value.
  const localAtT0 = async (field: ProfileField): Promise<string | null | undefined> => {
    const first = localRows.find((r) => r.profileFieldsChanged.includes(field));
    if (field === "image") {
      if (!first) return account.imageSha256 ?? null;
      // PRM keeps urls, not hashes; without the bytes on file the two can't be compared.
      return first.previousImageUrl ? ((await shaForStoredUrl(first.previousImageUrl)) ?? undefined) : null;
    }
    if (first) return (first[PREVIOUS_COLUMN[field]] as string | null) ?? null;
    return (account[field] as string | null | undefined) ?? null;
  };

  const closingFields: ProfileField[] = [];
  const closingPrevious: PendingRow["previous"] = {};
  for (const field of Object.keys(state) as ProfileField[]) {
    const mine = await localAtT0(field);
    if (mine === undefined) continue;
    if ((state[field] ?? null) !== mine) {
      closingFields.push(field);
      closingPrevious[field] = state[field] ?? null;
    }
  }
  if (closingFields.length > 0) {
    pending.push({
      detectedAt: new Date(t0 - 1),
      fields: closingFields,
      previous: closingPrevious,
      followersAfter: localRows[0]?.followersAfter ?? account.followersCount ?? 0,
      followingAfter: localRows[0]?.followingAfter ?? account.followingCount ?? 0,
      commit: null,
    });
  }
  if (pending.length === 0) return 0;

  // Resolve picture urls up front; the ones PRM lacks are copied once the rows exist.
  const urlBySha = new Map<string, string | null>();
  for (const p of pending) {
    const sha = p.previous.image;
    if (sha && !urlBySha.has(sha)) urlBySha.set(sha, await storedUrlForSha(sha));
  }

  const toCopy: Array<{ sha256: string; historyId: string }> = [];
  await db.transaction(async (tx) => {
    for (const p of pending) {
      const values: typeof socialAccountHistory.$inferInsert = {
        socialAccountId: localId,
        batchId: crypto.randomUUID(),
        entryKind: "direct",
        changeSource: BACKFILL_SOURCE,
        captureScope: "profile",
        origin: "remote",
        detectedAt: p.detectedAt,
        followersAfter: p.followersAfter,
        followingAfter: p.followingAfter,
        profileFieldsChanged: p.fields,
        commitHash: p.commit?.hash ?? null,
        authorInstance: p.commit?.authorInstance ?? null,
        authorNickname: p.commit?.authorNickname ?? null,
      };
      for (const f of TEXT_FIELDS) {
        if (p.fields.includes(f)) (values as Record<string, unknown>)[PREVIOUS_COLUMN[f]] = p.previous[f] ?? null;
      }
      const sha = p.previous.image;
      if (sha) values.previousImageUrl = urlBySha.get(sha) ?? null;

      const [row] = await tx
        .insert(socialAccountHistory)
        .values(values)
        .onConflictDoNothing()
        .returning({ id: socialAccountHistory.id });
      if (row && sha && !urlBySha.get(sha)) toCopy.push({ sha256: sha, historyId: row.id });
    }
  });

  for (const { sha256, historyId } of toCopy) {
    await queueMediaCopy({
      sha256,
      target: { kind: "account_image", accountId: localId, isCurrent: false, historyId },
    });
  }
  return pending.length;
}

/** Everything Centrifuge holds for the account from before this PRM tracked it. */
export async function backfillAccount(centrifugeId: string, localId: string): Promise<BackfillResult> {
  const { postPages, highlights } = await backfillPostsAndHighlights(centrifugeId, localId);
  const historyRows = await backfillProfileHistory(centrifugeId, localId);
  return { postPages, highlights, historyRows };
}

/** Accounts a backfill step walks: followed in Centrifuge, ordered by local id so a cursor can resume. */
export async function backfillCandidates(
  afterId: string | null,
  limit: number,
): Promise<Array<{ id: string; centrifugeId: string }>> {
  const rows = await db
    .select({ id: socialAccounts.id, centrifugeId: socialAccounts.centrifugeId })
    .from(socialAccounts)
    .where(
      and(
        eq(socialAccounts.centrifugeSubscribed, true),
        isNotNull(socialAccounts.centrifugeId),
        afterId ? gt(socialAccounts.id, afterId) : undefined,
      ),
    )
    .orderBy(asc(socialAccounts.id))
    .limit(limit);
  return rows.filter((r): r is { id: string; centrifugeId: string } => r.centrifugeId !== null);
}
