// The database side of post and highlight commits (sub-plan 22). Writers read `before` with
// loadPostState / loadHighlightState inside their transaction, write, then call
// enqueuePostChanges / enqueueHighlightChanges in the same transaction. All no-ops when Centrifuge is off.
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Op } from "@centrifuge/protocol";
import { INSTAGRAM_TYPE_ID } from "@shared/constants";
import {
  centrifugeOutbox,
  instagramHighlightMemberships,
  instagramHighlights,
  photos,
  socialAccountPosts,
  socialAccountPostTags,
  socialAccounts,
  socialPostComments,
  type SocialAccountPost,
} from "@shared/schema";
import { fetchImageBuffer, getRecentUploadedRef, isStoredImageUrl, keyFromLocation } from "../prm-s3";
import { getImageDimensions, tierOf } from "../profile-image";
import { ensureAccountCreated, ensureStubsCreated } from "./account-commits";
import { isBannedImport } from "./bans-guard";
import { commitSource, type StoredDraft } from "./commit-builder";
import { centrifugeEnabled } from "./config";
import type { DbExec } from "./db-exec";
import { POST_FIELDS } from "./fields-map";
import { type Limiter, unlimited } from "./limit";
import { uploadOriginal, type UploadSource, type UploadTiming } from "./media-upload";
import type { BootstrapStats } from "./bootstrap-stats";
import { enqueueCommit } from "./outbox";
import {
  commentCfId,
  diffPost,
  encodeMention,
  highlightOps,
  type HighlightState,
  type PostMedia,
  type PostState,
} from "./post-builder";
import { mayPushAccount } from "./share";

/** The protocol caps a commit at 5000 ops. */
const MAX_OPS = 5000;
/** Postgres bound-parameter headroom for IN lists. */
const CHUNK = 500;

function chunks<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function logFailure(what: string, err: unknown): void {
  console.error(`[Centrifuge] ${what}:`, err instanceof Error ? err.message : err);
}

/** Local account ids → Centrifuge ids (centrifuge_id, else the local id), order kept. */
async function cfIdsFor(tx: DbExec, localIds: string[]): Promise<string[]> {
  if (localIds.length === 0) return [];
  const map = new Map<string, string>();
  for (const batch of chunks([...new Set(localIds)])) {
    const rows = await tx
      .select({
        id: socialAccounts.id,
        centrifugeId: socialAccounts.centrifugeId,
      })
      .from(socialAccounts)
      .where(inArray(socialAccounts.id, batch));
    for (const r of rows) map.set(r.id, r.centrifugeId ?? r.id);
  }
  return localIds.map((id) => map.get(id) ?? id);
}

/** Whether a create commit for this post / highlight is already in the outbox (anything but failed). */
async function hasQueuedCreate(tx: DbExec, entityType: "post" | "highlight", localId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: centrifugeOutbox.id })
    .from(centrifugeOutbox)
    .where(
      and(
        eq(centrifugeOutbox.localEntityId, localId),
        sql`${centrifugeOutbox.commit}->>'entityType' = ${entityType}`,
        sql`${centrifugeOutbox.commit}->>'isCreate' = 'true'`,
        ne(centrifugeOutbox.status, "failed"),
      ),
    )
    .limit(1);
  return !!row;
}

async function isInstagramAccount(tx: DbExec, accountId: string): Promise<boolean> {
  const [row] = await tx
    .select({ typeId: socialAccounts.typeId })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, accountId))
    .limit(1);
  return row?.typeId === INSTAGRAM_TYPE_ID;
}

async function loadPostRow(tx: DbExec, postId: string): Promise<SocialAccountPost | null> {
  const [row] = await tx.select().from(socialAccountPosts).where(eq(socialAccountPosts.id, postId)).limit(1);
  return row ?? null;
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

// ── Story viewers ─────────────────────────────────────────────────────────────

/**
 * The local account of a story viewer: by Instagram pk, then by username. With `create`, an unknown
 * viewer gets a local stub (is_simple) that ensureStubsCreated then pushes.
 * DECISION: the spec says "via resolveReference", but that function takes a Centrifuge id and matches
 * identity only on rows without one, so for a viewer PRM already shares it would make a duplicate, and
 * the stub it creates has centrifuge_id set, so ensureStubsCreated would never push it. The lookup and
 * the stub are done here instead; a banned viewer still resolves to its shell, as resolveReference does.
 */
async function viewerAccountId(
  tx: DbExec,
  v: { pk?: string | null; username?: string | null; fullName?: string | null },
  create: boolean,
): Promise<string | null> {
  const pk = v.pk?.trim() || null;
  const username = v.username?.trim() || null;
  if (pk) {
    const [byPk] = await tx
      .select({ id: socialAccounts.id, mergedInto: socialAccounts.mergedInto })
      .from(socialAccounts)
      .where(eq(socialAccounts.instagramUserId, pk))
      .limit(1);
    if (byPk) return byPk.mergedInto ?? byPk.id;
  }
  if (username) {
    const [byName] = await tx
      .select({ id: socialAccounts.id, mergedInto: socialAccounts.mergedInto })
      .from(socialAccounts)
      .where(
        and(
          eq(socialAccounts.typeId, INSTAGRAM_TYPE_ID),
          eq(sql`lower(${socialAccounts.username})`, username.toLowerCase()),
        ),
      )
      .limit(1);
    if (byName) return byName.mergedInto ?? byName.id;
  }
  if (!create || !username) return null;
  const verdict = await isBannedImport({
    typeId: INSTAGRAM_TYPE_ID,
    platformUserId: pk,
    username,
  });
  if (verdict.banned) return verdict.shellId;
  const [stub] = await tx
    .insert(socialAccounts)
    .values({
      username,
      typeId: INSTAGRAM_TYPE_ID,
      instagramUserId: pk ?? undefined,
      nickname: v.fullName ?? undefined,
      isSimple: true,
      internalAccountCreationType: "Story seen-by",
    })
    .returning({ id: socialAccounts.id });
  return stub.id;
}

// ── Post state ────────────────────────────────────────────────────────────────

interface BuiltPost {
  state: PostState;
  /** Local account ids the post references (coauthors, tags, viewers): pushed as stubs before the post. */
  refs: string[];
}

async function buildPostState(tx: DbExec, row: SocialAccountPost, createViewers: boolean): Promise<BuiltPost> {
  const postCf = row.centrifugeId ?? row.id;

  const fields: PostState["fields"] = {};
  for (const f of POST_FIELDS) fields[f.cf] = f.toCf(row[f.prm]);
  // POST_FIELDS maps socialAccountId as is; the commit carries the poster's Centrifuge id.
  [fields.account_id] = await cfIdsFor(tx, [row.socialAccountId]);

  const coauthorLocal = [...new Set(row.coauthorAccountIds ?? [])];

  const tagRows = await tx
    .select({ accountId: socialAccountPostTags.socialAccountId })
    .from(socialAccountPostTags)
    .where(and(eq(socialAccountPostTags.postId, row.id), isNull(socialAccountPostTags.removedSeenAt)))
    .orderBy(asc(socialAccountPostTags.firstSeenAt));
  const tagLocal = tagRows.map((t) => t.accountId);

  const mentioned: string[] = [];
  for (const m of parseJsonArray<{ imageIndex?: number; accounts?: string[] }>(row.mentionedAccounts)) {
    const index = typeof m.imageIndex === "number" ? m.imageIndex : 0;
    for (const u of m.accounts ?? []) if (u?.trim()) mentioned.push(encodeMention(index, u.trim()));
  }

  const viewerLocal: string[] = [];
  for (const v of row.seenBy?.viewers ?? []) {
    const id = await viewerAccountId(tx, v, createViewers);
    if (id) viewerLocal.push(id);
  }

  const commentRows = await tx
    .select()
    .from(socialPostComments)
    .where(eq(socialPostComments.postId, row.id))
    .orderBy(asc(socialPostComments.instagramCommentId));
  const comments = commentRows.map((c) => ({
    id: commentCfId(postCf, c.instagramCommentId),
    platform_comment_id: c.instagramCommentId,
    username: c.username,
    text: c.text,
    like_count: c.likeCount,
    posted_at: c.postedAt ? c.postedAt.toISOString() : null,
  }));

  // Only the sha is compared; the rest is filled from the upload when an op is built.
  const media: PostMedia[] = [];
  (row.mediaSha256s ?? []).forEach((sha256, index) => {
    if (sha256)
      media.push({
        index,
        sha256,
        key: "",
        mime: "",
        width: 0,
        height: 0,
        quality: "lq",
      });
  });

  return {
    state: {
      fields,
      coauthors: await cfIdsFor(tx, coauthorLocal),
      tags: await cfIdsFor(tx, tagLocal),
      mentioned: [...new Set(mentioned)],
      seenBy: [...new Set(await cfIdsFor(tx, viewerLocal))],
      comments,
      media,
    },
    refs: [...coauthorLocal, ...tagLocal, ...viewerLocal],
  };
}

const EMPTY_POST: PostState = {
  fields: {},
  coauthors: [],
  tags: [],
  mentioned: [],
  seenBy: [],
  comments: [],
  media: [],
};

/**
 * The post as Centrifuge would see it now. Call before the write to get `before`. Viewers PRM has no
 * account for are left out here (nothing is created); they come up as adds in the `after` state.
 */
export async function loadPostState(tx: DbExec, postId: string): Promise<PostState> {
  const row = await loadPostRow(tx, postId);
  if (!row) return EMPTY_POST;
  return (await buildPostState(tx, row, false)).state;
}

async function markPostObserved(tx: DbExec, postId: string, ops: Op[], observedAt: string): Promise<void> {
  const fields = [...new Set(ops.filter((o) => o.op === "set").map((o) => (o as { field: string }).field))];
  if (fields.length === 0) return;
  const patch = Object.fromEntries(fields.map((f) => [f, observedAt]));
  await tx
    .update(socialAccountPosts)
    .set({
      cfFieldObservedAt: sql`${socialAccountPosts.cfFieldObservedAt} || ${JSON.stringify(patch)}::jsonb`,
    })
    .where(eq(socialAccountPosts.id, postId));
}

async function enqueueOps(
  tx: DbExec,
  p: {
    entityType: "post" | "highlight";
    localId: string;
    ops: Op[];
    isCreate: boolean;
    source: string;
    observedAt: string;
    batchId?: string;
  },
): Promise<void> {
  // A create is a single commit: its ops must fit (they do, short of 5000 comments).
  const parts = chunks(p.ops, MAX_OPS);
  for (let i = 0; i < parts.length; i++) {
    const draft: StoredDraft = {
      entityType: p.entityType,
      entityId: p.localId,
      localEntityId: p.localId,
      source: commitSource(p.source),
      observedAt: p.observedAt,
      ...(p.batchId ? { batchId: p.batchId } : {}),
      ops: parts[i],
      ...(p.isCreate && i === 0 ? { isCreate: true } : {}),
    };
    await enqueueCommit(tx, draft, "observation");
  }
}

/**
 * Builds `after` from the post as written, diffs it against `before` and queues one commit
 * (more only past 5000 ops). `media` are the slides this write uploaded (uploadPostMedia).
 */
export async function enqueuePostChanges(
  tx: DbExec,
  p: {
    postId: string;
    before: PostState | null;
    source: string;
    observedAt: Date;
    batchId?: string;
    media?: PostMedia[];
  },
): Promise<void> {
  if (!centrifugeEnabled()) return;
  let row = await loadPostRow(tx, p.postId);
  if (!row) return;
  if (!(await mayPushAccount(row.socialAccountId, tx))) return;

  const isCreate = !row.centrifugeId && !(await hasQueuedCreate(tx, "post", row.id));
  // DECISION: a post that existed before Centrifuge was turned on (no centrifuge_id, no queued create)
  // is not pushed by a later change to it; bootstrap (sub-plan 26) sends it whole with enqueueFullPost.
  if (isCreate && p.before !== null) return;

  if (!(await ensureAccountCreated(tx, row.socialAccountId, p.source, p.observedAt))) return;

  const uploads = p.media ?? [];
  // DECISION: Centrifuge rejects an Instagram post create with no slides (a blank post on every
  // instance). Hold it back instead: the slide sweep sends it whole once its slides upload.
  if (isCreate && uploads.length === 0 && (await isInstagramAccount(tx, row.socialAccountId))) {
    console.log(`[Centrifuge] post ${row.id} held back: no slides uploaded yet`);
    return;
  }
  if (uploads.length) {
    const shas = [...(row.mediaSha256s ?? [])];
    for (const m of uploads) {
      while (shas.length < m.index) shas.push("");
      shas[m.index] = m.sha256;
    }
    await tx.update(socialAccountPosts).set({ mediaSha256s: shas }).where(eq(socialAccountPosts.id, row.id));
    row = { ...row, mediaSha256s: shas };
  }

  const built = await buildPostState(tx, row, true);
  // Stub creates go into the outbox before the post, so they are sent first.
  await ensureStubsCreated(tx, built.refs, p.observedAt);

  const after = built.state;
  // Media ops need the upload's details: what this write uploaded, plus what `before` already had.
  const uploaded = new Map(uploads.map((m) => [m.index, m]));
  after.media = [...uploads, ...(isCreate ? [] : (p.before?.media ?? []).filter((m) => !uploaded.has(m.index)))].sort(
    (a, b) => a.index - b.index,
  );

  const ops = diffPost(isCreate ? null : p.before, after);
  if (ops.length === 0) return;

  const observedAt = p.observedAt.toISOString();
  await enqueueOps(tx, {
    entityType: "post",
    localId: row.id,
    ops,
    isCreate,
    source: p.source,
    observedAt,
    batchId: p.batchId,
  });
  await markPostObserved(tx, row.id, ops, observedAt);
}

/**
 * Uploads a write's slides to Centrifuge's media store before the transaction opens. Returns the
 * media for enqueuePostChanges; a slide whose upload fails is logged and left out (its op goes with
 * a later capture). Nothing is uploaded when Centrifuge is off or the poster isn't shared.
 * DECISION: posts never set `replaces`. PRM has no "same picture, better copy" check for post slides
 * (profile-image.ts has one for profile pictures only), so every slide goes up as its own picture.
 */
export async function uploadPostMedia(
  accountId: string,
  slides: Array<{ index: number; buffer: Buffer; mime?: string | null }>,
): Promise<PostMedia[]> {
  if (!centrifugeEnabled() || slides.length === 0) return [];
  if (!(await mayPushAccount(accountId))) return [];
  const out: PostMedia[] = [];
  for (const s of slides) {
    try {
      const m = await uploadSlide(s);
      if (m) out.push(m);
    } catch (err) {
      logFailure(`media upload for slide ${s.index} failed`, err);
    }
  }
  return out;
}

function mimeFromLocation(location: string, ogMetadata?: unknown): string {
  const og = ogMetadata as { contentType?: unknown; mimeType?: unknown } | null;
  if (typeof og?.contentType === "string" && og.contentType.startsWith("image/")) return og.contentType;
  if (typeof og?.mimeType === "string" && og.mimeType.startsWith("image/")) return og.mimeType;
  const lower = location.split("?")[0].toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return "image/jpeg";
}

type SlideInput =
  | { index: number; buffer: Buffer; mime?: string | null; phash?: string | null }
  | {
      index: number;
      location: string;
      width: number;
      height: number;
      mime: string;
      phash?: string | null;
      buffer?: Buffer;
    };

/** One slide's original to Centrifuge. Null for bytes that aren't a readable image. Throws on upload failure. */
async function uploadSlide(s: SlideInput, onTiming?: (t: UploadTiming) => void): Promise<PostMedia | null> {
  let source: UploadSource;
  let dims: { width: number; height: number };
  let mime: string;

  if ("location" in s) {
    const key = keyFromLocation(s.location);
    if (key) {
      source = {
        kind: "stored",
        key,
        ...(s.buffer ? { buffer: s.buffer } : {}),
        ref: getRecentUploadedRef(key),
      };
      dims = { width: s.width, height: s.height };
      mime = s.mime;
    } else {
      const fetched = s.buffer
        ? { buffer: s.buffer, mimeType: s.mime }
        : await fetchImageBuffer(s.location);
      const measured = getImageDimensions(fetched.buffer);
      if (!measured) return null;
      source = { kind: "buffer", buffer: fetched.buffer };
      dims = measured;
      mime = fetched.mimeType.startsWith("image/") ? fetched.mimeType : "image/jpeg";
    }
  } else {
    const measured = getImageDimensions(s.buffer);
    if (!measured) return null;
    source = { kind: "buffer", buffer: s.buffer };
    dims = measured;
    mime = s.mime && s.mime.startsWith("image/") ? s.mime : "image/jpeg";
  }

  const quality = tierOf(dims);
  const up = await uploadOriginal(
    {
      source,
      mime,
      width: dims.width,
      height: dims.height,
      quality,
      phash: s.phash || undefined,
    },
    onTiming,
  );
  return up
    ? {
        index: s.index,
        sha256: up.sha256,
        key: up.key,
        // What Centrifuge holds: a slide sent by ref from a converting bucket is the stored (WebP) type.
        mime: up.mime,
        width: dims.width,
        height: dims.height,
        quality,
      }
    : null;
}

interface StoredSlide {
  index: number;
  location: string;
  widthPx: number | null;
  heightPx: number | null;
  perceptualHash: string | null;
  mime: string;
}

/** A post's stored slides: their slide index, PRM-S3 location, and photo metadata, one per index. */
async function storedSlidesOf(tx: DbExec, row: SocialAccountPost): Promise<StoredSlide[]> {
  const photoRows = await tx
    .select({
      location: photos.location,
      ogMetadata: photos.ogMetadata,
      widthPx: photos.widthPx,
      heightPx: photos.heightPx,
      perceptualHash: photos.perceptualHash,
    })
    .from(photos)
    .where(eq(photos.prmLocation, `post:${row.id}`))
    .orderBy(asc(photos.id));
  const contentUrls = parseJsonArray<string | null>(row.content);
  const out: StoredSlide[] = [];
  for (const [i, p] of photoRows.entries()) {
    const slide = (p.ogMetadata as { slide?: unknown } | null)?.slide;
    const byUrl = contentUrls.indexOf(p.location);
    const index = typeof slide === "number" ? slide : byUrl >= 0 ? byUrl : i;
    if (!isStoredImageUrl(p.location) || out.some((s) => s.index === index)) continue;
    out.push({
      index,
      location: p.location,
      widthPx: p.widthPx,
      heightPx: p.heightPx,
      perceptualHash: p.perceptualHash,
      mime: mimeFromLocation(p.location, p.ogMetadata),
    });
  }
  return out;
}

/**
 * For bootstrap (26), before its transaction: uploads each of the post's slides via content ref
 * (falling back to reading PRM-S3 when dimensions or key are missing), every slide through `run`
 * (so a shared limiter bounds the transfers in flight). Returns null when enqueueFullPost would
 * send nothing (already on Centrifuge or queued, or not shareable). A slide that can't be read or
 * uploaded is logged and left out, as enqueueFullPost does. `stats` (the bootstrap's timing) is
 * told how long the row reads, S3 reads and uploads took.
 */
export async function prepareFullPostMedia(
  tx: DbExec,
  postId: string,
  run: Limiter = unlimited,
  stats?: BootstrapStats,
): Promise<PostMedia[] | null> {
  if (!centrifugeEnabled()) return null;
  const readRows = async () => {
    const row = await loadPostRow(tx, postId);
    if (!row || row.centrifugeId || (await hasQueuedCreate(tx, "post", row.id))) return null;
    if (!(await mayPushAccount(row.socialAccountId, tx))) return null;
    return { row, slides: await storedSlidesOf(tx, row) };
  };
  const found = stats ? await stats.time("postRows", readRows) : await readRows();
  if (!found) return null;
  const { row, slides } = found;

  const media = await Promise.all(
    slides.map((s) =>
      run(async () => {
        try {
          let m: PostMedia | null;
          if (s.widthPx && s.heightPx && keyFromLocation(s.location)) {
            m = await uploadSlide(
              {
                index: s.index,
                location: s.location,
                width: s.widthPx,
                height: s.heightPx,
                mime: s.mime,
                phash: s.perceptualHash,
              },
              stats?.uploaded,
            );
          } else {
            const read = () => fetchImageBuffer(s.location);
            const { buffer, mimeType } = stats ? await stats.time("s3Read", read) : await read();
            stats?.imageRead(buffer.length);
            m = await uploadSlide(
              { index: s.index, buffer, mime: mimeType, phash: s.perceptualHash },
              stats?.uploaded,
            );
          }
          if (!m) stats?.imageFailed();
          return m;
        } catch (err) {
          stats?.imageFailed();
          logFailure(`slide ${s.index} of post ${row.id} not uploaded`, err);
          return null;
        }
      }),
    ),
  );
  return media.filter((m): m is PostMedia => m !== null);
}

/**
 * For bootstrap (26): one create commit with the whole post as it is now. Does nothing for a post
 * already on Centrifuge or queued. `media` is what prepareFullPostMedia uploaded before the
 * transaction; without it the slides are uploaded here (via content ref when possible, else read back from PRM-S3), one at a time.
 */
export async function enqueueFullPost(tx: DbExec, postId: string, source: string, media?: PostMedia[]): Promise<void> {
  if (!centrifugeEnabled()) return;
  const row = await loadPostRow(tx, postId);
  if (!row || row.centrifugeId || (await hasQueuedCreate(tx, "post", row.id))) return;
  if (!(await mayPushAccount(row.socialAccountId, tx))) return;

  if (!media) {
    const out: PostMedia[] = [];
    for (const s of await storedSlidesOf(tx, row)) {
      try {
        let m: PostMedia | null;
        if (s.widthPx && s.heightPx && keyFromLocation(s.location)) {
          m = await uploadSlide({
            index: s.index,
            location: s.location,
            width: s.widthPx,
            height: s.heightPx,
            mime: s.mime,
            phash: s.perceptualHash,
          });
        } else {
          const { buffer, mimeType } = await fetchImageBuffer(s.location);
          m = await uploadSlide({ index: s.index, buffer, mime: mimeType, phash: s.perceptualHash });
        }
        if (m) out.push(m);
      } catch (err) {
        logFailure(`could not upload slide ${s.index} of post ${row.id}`, err);
      }
    }
    media = out;
  }
  // DECISION: stamp the post with when PRM last wrote it, not "now". Centrifuge fields are
  // newest-wins by observedAt, so stamping old bootstrap data as new would let it overwrite what a
  // longer-running instance has seen since.
  await enqueuePostChanges(tx, {
    postId: row.id,
    before: null,
    source,
    observedAt: row.updatedAt ?? row.createdAt ?? new Date(),
    media,
  });
}

/** One stored slide to Centrifuge: by key when the photo row has its dimensions, else from its bytes. */
async function uploadStoredSlide(s: StoredSlide): Promise<PostMedia | null> {
  if (s.widthPx && s.heightPx && keyFromLocation(s.location)) {
    return uploadSlide({
      index: s.index,
      location: s.location,
      width: s.widthPx,
      height: s.heightPx,
      mime: s.mime,
      phash: s.perceptualHash,
    });
  }
  const { buffer, mimeType } = await fetchImageBuffer(s.location);
  return uploadSlide({ index: s.index, buffer, mime: mimeType, phash: s.perceptualHash });
}

/**
 * For a post already on Centrifuge: uploads each stored slide that never got a sha256 (its upload
 * failed when the post was captured, and nothing retried it). Run before the transaction that hands
 * the result to enqueueMissingSlides. Null when there is nothing to send or the post isn't shareable.
 */
export async function uploadMissingSlides(
  exec: DbExec,
  postId: string,
): Promise<{ media: PostMedia[]; failed: number } | null> {
  if (!centrifugeEnabled()) return null;
  const row = await loadPostRow(exec, postId);
  if (!row || !row.centrifugeId) return null;
  if (!(await mayPushAccount(row.socialAccountId, exec))) return null;
  const shas = row.mediaSha256s ?? [];
  const missing = (await storedSlidesOf(exec, row)).filter((s) => !shas[s.index]);
  if (missing.length === 0) return null;

  const media: PostMedia[] = [];
  let failed = 0;
  for (const s of missing) {
    try {
      const m = await uploadStoredSlide(s);
      if (m) media.push(m);
      else failed++;
    } catch (err) {
      failed++;
      logFailure(`resend of slide ${s.index} of post ${row.id} failed`, err);
    }
  }
  return { media, failed };
}

/**
 * Queues the media ops for slides uploadMissingSlides sent. Only those slots change, so the commit
 * carries only media ops. DECISION: stamped with when PRM last wrote the post, as enqueueFullPost
 * does, so a resend never outranks what another instance has seen since.
 */
export async function enqueueMissingSlides(
  tx: DbExec,
  postId: string,
  source: string,
  media: PostMedia[],
): Promise<void> {
  if (!centrifugeEnabled() || media.length === 0) return;
  const row = await loadPostRow(tx, postId);
  if (!row || !row.centrifugeId) return;
  const before = await loadPostState(tx, postId);
  await enqueuePostChanges(tx, {
    postId,
    before,
    source,
    observedAt: row.updatedAt ?? row.createdAt ?? new Date(),
    media,
  });
}

// ── Highlights ────────────────────────────────────────────────────────────────

const EMPTY_HIGHLIGHT: HighlightState = { fields: {} };

/**
 * The highlight as Centrifuge would see it. `items` are the Centrifuge ids of the story posts in its
 * open memberships, in order.
 * DECISION: the protocol's `items` is a list of post uuids, not story pks (sharedHighlightSchema), so
 * each pk is mapped to the poster's story post; a pk PRM holds no story for (its upload failed) is
 * left out. A deleted set has no open memberships, so it goes up as `items: []`: the protocol has
 * no deleted field for highlights. The cover isn't kept by PRM, so `highlight_cover` is never sent.
 */
export async function loadHighlightState(tx: DbExec, highlightId: string): Promise<HighlightState> {
  const [row] = await tx.select().from(instagramHighlights).where(eq(instagramHighlights.id, highlightId)).limit(1);
  if (!row) return EMPTY_HIGHLIGHT;
  const open = await tx
    .select({ storyPk: instagramHighlightMemberships.storyPk })
    .from(instagramHighlightMemberships)
    .where(and(eq(instagramHighlightMemberships.highlightId, row.id), isNull(instagramHighlightMemberships.leftSeenAt)))
    .orderBy(asc(instagramHighlightMemberships.position));
  const pks = open.map((m) => m.storyPk);
  const postByPk = new Map<string, string>();
  for (const batch of chunks(pks)) {
    const posts = await tx
      .select({
        id: socialAccountPosts.id,
        centrifugeId: socialAccountPosts.centrifugeId,
        pk: socialAccountPosts.instagramPk,
      })
      .from(socialAccountPosts)
      .where(
        and(
          eq(socialAccountPosts.socialAccountId, row.socialAccountId),
          eq(socialAccountPosts.postType, "story"),
          inArray(socialAccountPosts.instagramPk, batch),
        ),
      );
    for (const p of posts) if (p.pk) postByPk.set(p.pk, p.centrifugeId ?? p.id);
  }
  const [accountCf] = await cfIdsFor(tx, [row.socialAccountId]);
  return {
    fields: {
      account_id: accountCf,
      platform_highlight_id: row.instagramId,
      title: row.title ?? null,
      items: pks.map((pk) => postByPk.get(pk)).filter((v): v is string => !!v),
    },
  };
}

export async function enqueueHighlightChanges(
  tx: DbExec,
  p: {
    highlightId: string;
    before: HighlightState | null;
    source: string;
    observedAt: Date;
  },
): Promise<void> {
  if (!centrifugeEnabled()) return;
  const [row] = await tx.select().from(instagramHighlights).where(eq(instagramHighlights.id, p.highlightId)).limit(1);
  if (!row) return;
  if (!(await mayPushAccount(row.socialAccountId, tx))) return;
  const isCreate = !row.centrifugeId && !(await hasQueuedCreate(tx, "highlight", row.id));
  // DECISION: as for posts, a set that predates Centrifuge is left to bootstrap (enqueueFullHighlight).
  if (isCreate && p.before !== null) return;
  if (!(await ensureAccountCreated(tx, row.socialAccountId, p.source, p.observedAt))) return;

  const after = await loadHighlightState(tx, row.id);
  const ops = highlightOps(isCreate ? null : p.before, after);
  if (ops.length === 0) return;
  // DECISION: highlights have no cf_field_observed_at column (PLAN §15.2 lists none), so pushes stamp
  // nothing and a pulled set applies whenever it arrives.
  await enqueueOps(tx, {
    entityType: "highlight",
    localId: row.id,
    ops,
    isCreate,
    source: p.source,
    observedAt: p.observedAt.toISOString(),
  });
}

/** For bootstrap (26): one create commit with the set as it is now. */
export async function enqueueFullHighlight(tx: DbExec, highlightId: string, source: string): Promise<void> {
  if (!centrifugeEnabled()) return;
  const [row] = await tx.select().from(instagramHighlights).where(eq(instagramHighlights.id, highlightId)).limit(1);
  if (!row || row.centrifugeId || (await hasQueuedCreate(tx, "highlight", row.id))) return;
  // DECISION: as for posts, stamp with when PRM last saw the set (or saw it deleted), not "now".
  const seen = row.deletedSeenAt && row.deletedSeenAt > row.lastSeenAt ? row.deletedSeenAt : row.lastSeenAt;
  await enqueueHighlightChanges(tx, {
    highlightId,
    before: null,
    source,
    observedAt: seen ?? new Date(),
  });
}

/**
 * For writes that touch many posts at once (tag links, deletion flags): reads each post's `before`,
 * runs `write`, then queues each post's changes, all on `tx`. Every id must be a post that exists
 * before the write. Just runs `write` when Centrifuge is off.
 */
export async function withPostChanges<T>(
  tx: DbExec,
  postIds: string[],
  p: { source: string; observedAt: Date; batchId?: string },
  write: () => Promise<T>,
): Promise<T> {
  if (!centrifugeEnabled() || postIds.length === 0) return write();
  const befores = new Map<string, PostState>();
  for (const id of new Set(postIds)) befores.set(id, await loadPostState(tx, id));
  const out = await write();
  for (const [postId, before] of befores) {
    await enqueuePostChanges(tx, {
      postId,
      before,
      source: p.source,
      observedAt: p.observedAt,
      batchId: p.batchId,
    });
  }
  return out;
}

/** withPostChanges for highlight sets. */
export async function withHighlightChanges<T>(
  tx: DbExec,
  highlightIds: string[],
  p: { source: string; observedAt: Date },
  write: () => Promise<T>,
): Promise<T> {
  if (!centrifugeEnabled() || highlightIds.length === 0) return write();
  const befores = new Map<string, HighlightState>();
  for (const id of new Set(highlightIds)) befores.set(id, await loadHighlightState(tx, id));
  const out = await write();
  for (const [highlightId, before] of befores) {
    await enqueueHighlightChanges(tx, {
      highlightId,
      before,
      source: p.source,
      observedAt: p.observedAt,
    });
  }
  return out;
}
