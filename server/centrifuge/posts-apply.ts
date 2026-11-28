// Pulled post and highlight commits and snapshots (sub-plan 22). Nothing here enqueues: a pulled
// change is never pushed back.
import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { HighlightsResponse, Op, PostsPageResponse, SharedHighlight, SharedPost, StoredCommit } from "@centrifuge/protocol";
import {
  instagramHighlightMemberships,
  instagramHighlights,
  nextHighlightColor,
  photos,
  socialAccountPosts,
  socialAccountPostTags,
  socialAccounts,
  socialPostComments,
  type SocialAccountPost,
  type StorySeenBy,
} from "@shared/schema";
import { db } from "../db";
import { recordPostsCapture, type ChangeSource } from "../social-account-history";
import type { DbExec } from "./db-exec";
import { POST_FIELDS } from "./fields-map";
import { localPostId, localHighlightId } from "./ids";
import { resolveReference } from "./match";
import { queueMediaCopy } from "./media-jobs";
import { decodeMention, diffPost, highlightOps, type HighlightState, type PostComment, type PostState } from "./post-builder";
import { loadHighlightState, loadPostState } from "./post-commits";

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Same as routes/social-media.ts generateDeterministicUuid (copied to keep routes out of this module). */
function deterministicUuid(input: string): string {
  const hash = createHash("sha256").update(input).digest("hex");
  return [hash.substring(0, 8), hash.substring(8, 12), "5" + hash.substring(13, 16), "a" + hash.substring(17, 20), hash.substring(20, 32)].join("-");
}

/** The id PRM's own importers give a post with this pk (routes/tracking.ts postId, routes/stories.ts storyPostId). */
function localIdForPk(pk: string, postType: string | null | undefined): string {
  return deterministicUuid(`instagram:${postType === "story" ? "story" : "post"}:${pk.trim()}`);
}

function toChangeSource(source: string): ChangeSource {
  switch (source) {
    case "extension":
    case "xml-import":
    case "csv-import":
    case "manual":
    case "prm-stories":
    case "image-pipeline":
    case "centrifuge":
      return source;
    default:
      return "centrifuge";
  }
}

function parseJsonArray<T>(text: string | null | undefined): T[] {
  if (!text) return [];
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

function setValue(ops: Op[], field: string): unknown {
  for (const o of ops) if (o.op === "set" && o.field === field) return o.to;
  return undefined;
}

/** B9: apply when there's no stamp, or the incoming observation is not older than it. */
function isNewer(stamps: Record<string, string>, field: string, observedAt: string): boolean {
  const prev = Date.parse(stamps[field] ?? "");
  const now = Date.parse(observedAt);
  return !Number.isFinite(prev) || !Number.isFinite(now) || now >= prev;
}

/** Columns that are NOT NULL locally: a null from Centrifuge leaves them as they are. */
const NOT_NULL_POST_COLUMNS = new Set<keyof SocialAccountPost>(["socialAccountId", "postType", "likeCount", "likesHidden", "commentCount", "isDeleted"]);

// ── Posts ─────────────────────────────────────────────────────────────────────

interface PostApply {
  cfId: string;
  ops: Op[];
  observedAt: string;
  isCreate: boolean;
  localAccountId: string;
  /** Set for a commit; null for a snapshot. */
  commit: { hash: string; source: string; authorInstance: string; authorNickname: string | null } | null;
}

/** Local post for a Centrifuge post id: by id, then (account, pk), then the importer's id for the pk. Adopts the id. */
async function findLocalPost(tx: DbExec, cfId: string, localAccountId: string, ops: Op[]): Promise<SocialAccountPost | null> {
  const byId = await localPostId(cfId, tx);
  if (byId) {
    const [row] = await tx.select().from(socialAccountPosts).where(eq(socialAccountPosts.id, byId)).limit(1);
    if (row && (row.centrifugeId === cfId || row.centrifugeId === null)) return row;
  }
  const pk = setValue(ops, "platform_pk");
  if (typeof pk !== "string" || !pk.trim()) return null;
  const postType = setValue(ops, "post_type") as string | null | undefined;
  const [row] =
    (await tx
      .select()
      .from(socialAccountPosts)
      .where(and(eq(socialAccountPosts.socialAccountId, localAccountId), eq(socialAccountPosts.instagramPk, pk), isNull(socialAccountPosts.centrifugeId)))
      .limit(1)) ?? [];
  const found =
    row ??
    (
      await tx
        .select()
        .from(socialAccountPosts)
        .where(and(eq(socialAccountPosts.id, localIdForPk(pk, postType)), isNull(socialAccountPosts.centrifugeId)))
        .limit(1)
    )[0];
  return found ?? null;
}

async function applyPostOps(tx: DbExec, p: PostApply): Promise<string | null> {
  let row = await findLocalPost(tx, p.cfId, p.localAccountId, p.ops);
  let created = false;
  if (!row) {
    if (!p.isCreate) {
      // DECISION: a change to a post PRM never got the create for is dropped here; the account's
      // posts snapshot (subscriptions.ts, on track) brings the whole post.
      return null;
    }
    const pk = setValue(p.ops, "platform_pk");
    const postType = (setValue(p.ops, "post_type") as string | null | undefined) ?? "post";
    const id = typeof pk === "string" && pk.trim() ? localIdForPk(pk, postType) : p.cfId;
    [row] = await tx
      .insert(socialAccountPosts)
      .values({ id, centrifugeId: p.cfId, socialAccountId: p.localAccountId, postType })
      .onConflictDoNothing({ target: socialAccountPosts.id })
      .returning();
    if (!row) {
      // The importer's id is taken by a row already shared under another Centrifuge id: keep both apart.
      [row] = await tx
        .insert(socialAccountPosts)
        .values({ id: p.cfId, centrifugeId: p.cfId, socialAccountId: p.localAccountId, postType })
        .onConflictDoNothing({ target: socialAccountPosts.id })
        .returning();
      if (!row) return null;
    }
    created = true;
  } else if (!row.centrifugeId) {
    await tx.update(socialAccountPosts).set({ centrifugeId: p.cfId }).where(eq(socialAccountPosts.id, row.id));
  }

  const postId = row.id;
  const stamps: Record<string, string> = { ...(row.cfFieldObservedAt ?? {}) };
  const updates: Partial<SocialAccountPost> = {};
  let coauthors = [...(row.coauthorAccountIds ?? [])];
  let coauthorsChanged = false;
  const mentions = new Map<number, string[]>();
  for (const m of parseJsonArray<{ imageIndex?: number; accounts?: string[] }>(row.mentionedAccounts)) {
    mentions.set(m.imageIndex ?? 0, [...(m.accounts ?? [])]);
  }
  let mentionsChanged = false;
  let seenBy: StorySeenBy | null = row.seenBy ?? null;
  let seenByChanged = false;
  const shas = [...(row.mediaSha256s ?? [])];
  const mediaJobs: Array<{ sha256: string; index: number }> = [];
  let deletedNow = false;

  for (const op of p.ops) {
    if (op.op === "set") {
      const mapping = POST_FIELDS.find((f) => f.cf === op.field);
      if (!mapping || !isNewer(stamps, op.field, p.observedAt)) continue;
      let value: unknown;
      if (op.field === "account_id") {
        value = typeof op.to === "string" ? await resolveReference(tx, op.to) : null;
      } else {
        value = mapping.fromCf(op.to);
      }
      if ((value === null || value === undefined) && NOT_NULL_POST_COLUMNS.has(mapping.prm)) continue;
      (updates as Record<string, unknown>)[mapping.prm] = value;
      stamps[op.field] = p.observedAt;
      if (op.field === "is_deleted" && value === true && !row.isDeleted) deletedNow = true;
    } else if (op.op === "add" || op.op === "remove") {
      if (op.field === "coauthors") {
        for (const cfId of op.ids) {
          const local = await resolveReference(tx, cfId);
          if (op.op === "add" && !coauthors.includes(local)) coauthors.push(local);
          if (op.op === "remove") coauthors = coauthors.filter((c) => c !== local);
        }
        coauthorsChanged = true;
      } else if (op.field === "tags") {
        for (const cfId of op.ids) {
          const local = await resolveReference(tx, cfId);
          if (op.op === "add") {
            await tx
              .insert(socialAccountPostTags)
              .values({ postId, socialAccountId: local, firstSeenAt: new Date(p.observedAt), lastSeenAt: new Date(p.observedAt) })
              .onConflictDoUpdate({
                target: [socialAccountPostTags.postId, socialAccountPostTags.socialAccountId],
                set: { removedSeenAt: null, lastSeenAt: new Date(p.observedAt) },
              });
          } else {
            await tx
              .update(socialAccountPostTags)
              .set({ removedSeenAt: new Date(p.observedAt) })
              .where(and(eq(socialAccountPostTags.postId, postId), eq(socialAccountPostTags.socialAccountId, local), isNull(socialAccountPostTags.removedSeenAt)));
          }
        }
      } else if (op.field === "mentioned_accounts") {
        for (const s of op.ids) {
          const m = decodeMention(s);
          if (!m) continue;
          const list = mentions.get(m.imageIndex) ?? [];
          const has = list.some((u) => u.toLowerCase() === m.username.toLowerCase());
          if (op.op === "add" && !has) list.push(m.username);
          if (op.op === "remove") {
            const kept = list.filter((u) => u.toLowerCase() !== m.username.toLowerCase());
            list.length = 0;
            list.push(...kept);
          }
          mentions.set(m.imageIndex, list);
        }
        mentionsChanged = true;
      } else if (op.field === "seen_by" && op.op === "add") {
        const viewers = [...(seenBy?.viewers ?? [])];
        for (const cfId of op.ids) {
          const local = await resolveReference(tx, cfId);
          const [acct] = await tx
            .select({ pk: socialAccounts.instagramUserId, username: socialAccounts.username, nickname: socialAccounts.nickname })
            .from(socialAccounts)
            .where(eq(socialAccounts.id, local))
            .limit(1);
          if (!acct) continue;
          const pk = acct.pk ?? "";
          const there = viewers.some(
            (v) => (pk && v.pk === pk) || (!!acct.username && v.username?.toLowerCase() === acct.username.toLowerCase()),
          );
          if (!there) viewers.push({ pk, username: acct.username ?? "", fullName: acct.nickname ?? null, liked: false, reply: null });
        }
        seenBy = {
          capturedAt: seenBy?.capturedAt ?? p.observedAt,
          // Never lower the count Instagram reported.
          viewerCount: Math.max(seenBy?.viewerCount ?? 0, viewers.length),
          viewers,
        };
        seenByChanged = true;
      }
    } else if (op.op === "upsert" && op.field === "comments") {
      for (const r of op.rows) {
        const platformId = typeof r.platform_comment_id === "string" ? r.platform_comment_id : null;
        if (!platformId) continue;
        const values = {
          username: typeof r.username === "string" ? r.username : "",
          text: typeof r.text === "string" ? r.text : "",
          likeCount: typeof r.like_count === "number" ? r.like_count : 0,
          postedAt: typeof r.posted_at === "string" ? new Date(r.posted_at) : null,
        };
        await tx
          .insert(socialPostComments)
          .values({ postId, instagramCommentId: platformId, ...values })
          .onConflictDoUpdate({ target: socialPostComments.instagramCommentId, set: { ...values, updatedAt: new Date() } });
      }
    } else if (op.op === "media" && op.field === "post_media" && typeof op.index === "number") {
      while (shas.length < op.index) shas.push("");
      if (shas[op.index] !== op.sha256) {
        shas[op.index] = op.sha256;
        mediaJobs.push({ sha256: op.sha256, index: op.index });
      }
    }
  }

  if (coauthorsChanged) updates.coauthorAccountIds = coauthors;
  if (mentionsChanged) {
    const grouped = [...mentions.entries()]
      .filter(([, accounts]) => accounts.length)
      .sort(([a], [b]) => a - b)
      .map(([imageIndex, accounts]) => ({ imageIndex, accounts }));
    updates.mentionedAccounts = grouped.length ? JSON.stringify(grouped) : null;
  }
  if (seenByChanged) updates.seenBy = seenBy;
  if (mediaJobs.length) updates.mediaSha256s = shas;
  updates.cfFieldObservedAt = stamps;
  if (p.commit) updates.headCommitHash = p.commit.hash;
  updates.updatedAt = new Date();

  await tx.update(socialAccountPosts).set(updates).where(eq(socialAccountPosts.id, postId));
  for (const m of mediaJobs) await queueMediaCopy({ sha256: m.sha256, target: { kind: "post_media", postId, index: m.index } });

  if (p.commit) {
    const accountId = (updates.socialAccountId as string | undefined) ?? row.socialAccountId;
    await recordPostsCapture(
      accountId,
      { added: created ? [postId] : [], deleted: deletedNow ? [postId] : [] },
      toChangeSource(p.commit.source),
      {
        tx,
        origin: "remote",
        skipCommit: true,
        commitHash: p.commit.hash,
        authorInstance: p.commit.authorInstance,
        authorNickname: p.commit.authorNickname,
      },
    );
  }
  return postId;
}

export async function applyPostCommit(
  tx: DbExec,
  c: StoredCommit,
  localAccountId: string,
): Promise<void> {
  await applyPostOps(tx, {
    cfId: c.entityId,
    ops: c.ops,
    observedAt: c.observedAt,
    isCreate: c.parentHash === null,
    localAccountId,
    commit: { hash: c.hash, source: c.source, authorInstance: c.authorInstance, authorNickname: c.authorNickname ?? null },
  });
}

function sharedPostState(post: SharedPost): PostState {
  return {
    fields: {
      account_id: post.accountId,
      platform_pk: post.platformPk,
      post_type: post.postType,
      capture_type: post.captureType,
      description: post.description,
      posted_at: post.postedAt,
      like_count: post.likeCount,
      likes_hidden: post.likesHidden,
      comment_count: post.commentCount,
      metadata: post.metadata,
      scraped_from: post.scrapedFrom,
      is_deleted: post.isDeleted,
    },
    coauthors: post.coauthors,
    tags: post.tags,
    mentioned: post.mentionedAccounts,
    seenBy: post.seenBy,
    comments: post.comments as unknown as PostComment[],
    media: post.media.map((m) => ({ ...m, key: "" })),
  };
}

/**
 * Upserts each post as a create commit would, diffed against what PRM holds so lists lose what the
 * snapshot no longer has. Fields are stamped with the post's updatedAt. No journal row: there is no
 * commit to point at.
 */
export async function applyPostSnapshots(
  tx: DbExec,
  page: PostsPageResponse,
  localAccountId: string,
): Promise<void> {
  for (const { post } of page.items) {
    const after = sharedPostState(post);
    const ops0 = diffPost(null, after);
    const local = await findLocalPost(tx, post.id, localAccountId, ops0);
    const ops = local ? diffPost(await loadPostState(tx, local.id), after) : ops0;
    if (local && ops.length === 0) continue;
    await applyPostOps(tx, {
      cfId: post.id,
      ops,
      observedAt: post.updatedAt,
      isCreate: true,
      localAccountId,
      commit: null,
    });
    // TODO(23): hand `analysis` to applyAnalysisCurrent once sub-plan 23 replaces its stub.
  }
}

// ── Highlights ────────────────────────────────────────────────────────────────

/** Opens, closes and re-positions memberships so the open ones are `pks`, in order (as upsertHighlight does). */
async function setHighlightItems(tx: DbExec, highlightId: string, pks: string[], at: Date): Promise<void> {
  const position = new Map<string, number>();
  for (const pk of pks) if (!position.has(pk)) position.set(pk, position.size);
  const open = await tx
    .select()
    .from(instagramHighlightMemberships)
    .where(and(eq(instagramHighlightMemberships.highlightId, highlightId), isNull(instagramHighlightMemberships.leftSeenAt)));
  const openPks = new Set(open.map((m) => m.storyPk));
  const joined = [...position].filter(([pk]) => !openPks.has(pk));
  const left = open.filter((m) => !position.has(m.storyPk));
  if (joined.length) {
    await tx
      .insert(instagramHighlightMemberships)
      .values(joined.map(([storyPk, pos]) => ({ highlightId, storyPk, position: pos, placedSeenAt: at, lastConfirmedAt: at })));
  }
  if (left.length) {
    await tx
      .update(instagramHighlightMemberships)
      .set({ leftSeenAt: at, leftReason: "removed" })
      .where(inArray(instagramHighlightMemberships.id, left.map((m) => m.id)));
  }
  for (const m of open) {
    const pos = position.get(m.storyPk);
    if (pos !== undefined && pos !== m.position) {
      await tx.update(instagramHighlightMemberships).set({ position: pos }).where(eq(instagramHighlightMemberships.id, m.id));
    }
  }
}

async function applyHighlightOps(
  tx: DbExec,
  p: { cfId: string; ops: Op[]; observedAt: string; isCreate: boolean; localAccountId: string; hash: string | null },
): Promise<void> {
  let localId = await localHighlightId(p.cfId, tx);
  const platformId = setValue(p.ops, "platform_highlight_id");
  if (!localId && typeof platformId === "string") {
    const [match] = await tx
      .select({ id: instagramHighlights.id })
      .from(instagramHighlights)
      .where(and(eq(instagramHighlights.socialAccountId, p.localAccountId), eq(instagramHighlights.instagramId, platformId), isNull(instagramHighlights.centrifugeId)))
      .limit(1);
    localId = match?.id ?? null;
  }
  if (!localId) {
    if (!p.isCreate) return; // DECISION: as for posts, the highlights snapshot brings a missed set.
    const live = await tx
      .select({ color: instagramHighlights.color })
      .from(instagramHighlights)
      .where(and(eq(instagramHighlights.socialAccountId, p.localAccountId), isNull(instagramHighlights.deletedSeenAt)));
    const at = new Date(p.observedAt);
    const [row] = await tx
      .insert(instagramHighlights)
      .values({
        socialAccountId: p.localAccountId,
        instagramId: typeof platformId === "string" ? platformId : p.cfId,
        title: (setValue(p.ops, "title") as string | null | undefined) ?? null,
        color: nextHighlightColor(live.map((l) => l.color)),
        firstSeenAt: at,
        lastSeenAt: at,
        centrifugeId: p.cfId,
      })
      .onConflictDoNothing()
      .returning({ id: instagramHighlights.id });
    if (!row) return;
    localId = row.id;
  }

  const updates: Partial<typeof instagramHighlights.$inferInsert> = { centrifugeId: p.cfId };
  if (p.hash) updates.headCommitHash = p.hash;
  for (const op of p.ops) {
    if (op.op !== "set") continue; // highlight_cover: PRM doesn't keep covers (DECISION in post-commits.ts).
    if (op.field === "title") updates.title = (op.to as string | null) ?? null;
    else if (op.field === "platform_highlight_id" && typeof op.to === "string") updates.instagramId = op.to;
    else if (op.field === "account_id" && typeof op.to === "string") updates.socialAccountId = await resolveReference(tx, op.to);
    else if (op.field === "items" && Array.isArray(op.to)) {
      // Items are Centrifuge post ids; memberships are keyed by story pk. Ids PRM holds no story for are skipped.
      const pks: string[] = [];
      for (const cfPost of op.to as string[]) {
        const postId = await localPostId(cfPost, tx);
        if (!postId) continue;
        const [post] = await tx.select({ pk: socialAccountPosts.instagramPk }).from(socialAccountPosts).where(eq(socialAccountPosts.id, postId)).limit(1);
        if (post?.pk) pks.push(post.pk);
      }
      await setHighlightItems(tx, localId, pks, new Date(p.observedAt));
    }
  }
  await tx.update(instagramHighlights).set(updates).where(eq(instagramHighlights.id, localId));
}

export async function applyHighlightCommit(
  tx: DbExec,
  c: StoredCommit,
  localAccountId: string,
): Promise<void> {
  await applyHighlightOps(tx, {
    cfId: c.entityId,
    ops: c.ops,
    observedAt: c.observedAt,
    isCreate: c.parentHash === null,
    localAccountId,
    hash: c.hash,
  });
}

function sharedHighlightState(h: SharedHighlight): HighlightState {
  return { fields: { account_id: h.accountId, platform_highlight_id: h.platformHighlightId, title: h.title, items: h.items } };
}

export async function applyHighlightSnapshots(
  tx: DbExec,
  res: HighlightsResponse,
  localAccountId: string,
): Promise<void> {
  for (const h of res.highlights) {
    const after = sharedHighlightState(h);
    const localId = await localHighlightId(h.id, tx);
    const ops = highlightOps(localId ? await loadHighlightState(tx, localId) : null, after);
    if (localId && ops.length === 0) continue;
    await applyHighlightOps(tx, { cfId: h.id, ops, observedAt: h.updatedAt, isCreate: true, localAccountId, hash: null });
  }
}

// ── Media copies ──────────────────────────────────────────────────────────────

/** The media job copied a pulled slide into PRM-S3: put it in the post's content. False = post not here yet. */
export async function attachPulledPostMedia(p: {
  postId: string;
  index: number;
  sha256: string;
  s3Url: string;
  photoId: string;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [post] = await tx
      .select({ content: socialAccountPosts.content })
      .from(socialAccountPosts)
      .where(eq(socialAccountPosts.id, p.postId))
      .limit(1)
      // Slides of one post are copied in parallel: without the row lock, two read-modify-writes of
      // `content` race and the later one drops the earlier slide.
      .for("update");
    if (!post) return false;
    const content = parseJsonArray<string | null>(post.content);
    while (content.length <= p.index) content.push(null);
    content[p.index] = p.s3Url;
    await tx.update(socialAccountPosts).set({ content: JSON.stringify(content) }).where(eq(socialAccountPosts.id, p.postId));
    // The job already wrote the photo with prmLocation post:<id>; record its slide as the importers do.
    await tx
      .update(photos)
      .set({ prmLocation: `post:${p.postId}`, ogMetadata: sql`coalesce(${photos.ogMetadata}, '{}'::jsonb) || ${JSON.stringify({ slide: p.index })}::jsonb` })
      .where(eq(photos.id, p.photoId));
    return true;
  });
}

/** PRM keeps no highlight covers (DECISION in post-commits.ts): accept the copy once the set exists. */
export async function attachPulledHighlightCover(p: {
  highlightId: string;
  sha256: string;
  s3Url: string;
  photoId: string;
}): Promise<boolean> {
  const [row] = await db
    .select({ id: instagramHighlights.id })
    .from(instagramHighlights)
    .where(eq(instagramHighlights.id, p.highlightId))
    .limit(1);
  return !!row;
}
