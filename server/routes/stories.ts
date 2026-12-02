/**
 * Ingest for the prm-stories scraper (see instagram-stories-plan.md).
 * A story becomes a social_account_posts row with postType "story" plus a
 * photos row. Stories from unknown accounts are not stored; the run log
 * records that they were seen. Stories are instance-wide: the scraper
 * authenticates with the run token PRM minted when it triggered the run
 * (server/stories-scheduler.ts), and everything runs as system. A token
 * writes only to runs of the importer it was minted for.
 */
import type { Express, NextFunction, Request, Response } from "express";
import crypto from "crypto";
import multer from "multer";
import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { storage } from "../storage";
import { requireAuth } from "../auth";
import { uploadStoryImage, uploadMedia, deleteImageFromPrmS3, deleteMediaFromPrmS3 } from "../prm-s3";
import { people, photos, socialAccountPosts, socialAccounts, storyImporters, storyScrapeRuns, imageTaskGroups, type SentNote, type StoryImporter, type StorySeenBy } from "@shared/schema";
import { formatPersonName } from "@shared/person-name";
import { generateDeterministicUuid } from "./social-media";
import { queueMentioned } from "./tracking";
import { DEFAULT_WINDOW, broadcastStoryRun, kickManualTrackingJobs, kickManualTrackingJobsAfterRun, normalizeStoriesServiceUrl, runForToken, storiesServiceHeaders, storiesServiceUrl, trackNow, triggerStoriesRun } from "../stories-scheduler";
import { failUnfinishedJobs } from "../tracking";
import { assertSafeServiceUrl } from "../utils/ssrf";
import { enqueueAutoRecognition } from "../recognition";
import { getImageDimensions } from "../profile-image";
import { onPostAddedForSummary } from "../summary-queue";
import { findInstagramAccount, instagramPkOf } from "../instagram-identity";
import { linkNewAccount } from "../centrifuge/link-account";
import { afterSentNotesChange } from "../centrifuge/writers";
import { isBannedImport } from "../centrifuge/bans-guard";
import { centrifugeEnabled } from "../centrifuge/config";
import { enqueuePostChanges, loadPostState, uploadPostMedia } from "../centrifuge/post-commits";

const INSTAGRAM_TYPE_ID = "00000000-0000-0000-0001-000000000001";
// A story video (≤ 60 s) is usually 3–15 MB; the scraper skips anything over its own cap (50 MB by default).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024, files: 2, fields: 10 } });

export function storyPostId(storyPk: string): string {
  return generateDeterministicUuid(`instagram:story:${storyPk.trim()}`);
}

export const storyMetaSchema = z.object({
  storyPk: z.string().min(1),
  username: z.string().min(1),
  /** The @username the scraper was logged in as — audit provenance, required. */
  scrapedFrom: z.string().min(1),
  takenAt: z.string().datetime(),
  accessibilityCaption: z.string().nullable().optional(),
  mentions: z.array(z.string()).default([]),
  width: z.number().nullable().optional(),
  height: z.number().nullable().optional(),
}).passthrough();

const seenBySchema = z.object({
  storyPk: z.string().min(1),
  viewerCount: z.number().int().nonnegative(),
  viewers: z.array(z.object({
    pk: z.string().min(1),
    username: z.string().min(1),
    fullName: z.string().nullable(),
    liked: z.boolean(),
    reply: z.string().nullable(),
  })),
});

// One inbox note as prm-stories' deliverNotes sends it (inbox-notes-plan.md).
const noteSchema = z.object({
  noteId: z.string().min(1),
  text: z.string(),
  song: z.object({ title: z.string(), artist: z.string() }).nullable(),
  createdAt: z.string().datetime(),
  seenAt: z.string().datetime(),
  user: z.object({ pk: z.string(), username: z.string().min(1), fullName: z.string().nullable() }),
});

const runSchema = z.object({
  runId: z.string().min(1),
  status: z.string().min(1),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().nullable().optional(),
  counts: z.record(z.unknown()).default({}),
  items: z.array(z.unknown()).default([]),
  error: z.string().nullable().optional(),
  scrapedFrom: z.string().nullable().optional(),
});

const timeOfDay = /^\d{1,2}:\d{2}$/;
const timeWindow = (name: string) =>
  z.string().refine((w) => {
    const [a, b] = w.split("-");
    return Boolean(a && b && timeOfDay.test(a) && timeOfDay.test(b) && a < b);
  }, `${name} must be HH:MM-HH:MM with the end after the start`);
/** Quiet hours may wrap midnight ("23:00-07:00"), so only the shape is checked. */
const quietHours = z.string().refine((w) => {
  const [a, b] = w.split("-");
  return Boolean(a && b && timeOfDay.test(a) && timeOfDay.test(b) && a !== b && a <= "23:59" && b <= "23:59");
}, "trackingQuietHours must be HH:MM-HH:MM with different start and end");
const importerPatchSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  serviceUrl: z
    .string()
    .trim()
    .max(500)
    .refine((v) => normalizeStoriesServiceUrl(v) !== null, "serviceUrl must be a valid http(s) URL and not a metadata endpoint")
    .optional(),
  serviceSecret: z.string().trim().min(1).max(500).optional(),
  enabled: z.boolean().optional(),
  runEveryDays: z.number().int().min(1).max(30).optional(),
  runWindow: timeWindow("runWindow").optional(),
  skipDayProbability: z.number().min(0).max(1).optional(),
  downloadVideos: z.boolean().optional(),
  unseenOnly: z.boolean().optional(),
  runNowUnseenOnly: z.boolean().optional(),
  trackingEnabled: z.boolean().optional(),
  trackingQuietHours: quietHours.optional(),
  trackingMaxJobs: z.number().int().min(1).max(500).optional(),
  trackingMinBatch: z.number().int().min(1).max(500).optional(),
}).strict();

/** An importer as the settings pages see it: whether a secret is stored, never the secret. */
function publicImporter({ serviceSecret, ...importer }: StoryImporter) {
  return { ...importer, serviceSecretSet: serviceSecret !== "" };
}

/** The importer for `:id`, or null with a 404 already sent. */
async function importerFor(req: Request, res: Response): Promise<StoryImporter | null> {
  const [importer] = await db.select().from(storyImporters).where(eq(storyImporters.id, req.params.id)).limit(1);
  if (!importer) res.status(404).json({ error: "Importer not found" });
  return importer ?? null;
}

const checkStoriesSchema = z.object({
  storyPks: z.array(z.string().min(1)).optional(),
  usernames: z.array(z.string().min(1)).optional(),
  items: z.array(z.object({
    storyPk: z.string().min(1),
    username: z.string().min(1).optional(),
    userPk: z.string().optional(),
  })).optional(),
}).refine(data => Boolean(data.storyPks?.length || data.items?.length || data.usernames?.length), {
  message: "At least one of storyPks, items, or usernames must be provided",
});

/** The run whose live token is on the request, or null with a 401 already sent. */
export async function authedRun(req: Request, res: Response): Promise<{ id: string; importerId: string | null } | null> {
  const token = req.headers["x-stories-token"];
  const run = typeof token === "string" ? await runForToken(token) : null;
  if (!run) res.status(401).json({ error: "Invalid or expired run token" });
  return run;
}

/** `authedRun` as middleware, ahead of multer: a request without a live run token is answered before its body is read. */
export function requireRunToken(req: Request, res: Response, next: NextFunction) {
  authedRun(req, res).then((run) => run && next(), next);
}

/**
 * The token's run, when it may write to run `runId`: its own, or another of
 * the same importer's (a run left undelivered goes out with the next run's
 * token). `allowNew` lets the manifest create a run PRM never minted (the
 * service's `now` CLI). Null with the error sent otherwise.
 */
async function authedRunFor(req: Request, res: Response, runId: string, opts: { allowNew?: boolean } = {}) {
  const run = await authedRun(req, res);
  if (!run || run.id === runId) return run;
  const [target] = await db.select({ importerId: storyScrapeRuns.importerId }).from(storyScrapeRuns).where(eq(storyScrapeRuns.id, runId)).limit(1);
  if (target ? target.importerId === run.importerId : opts.allowNew) return run;
  res.status(403).json({ error: "This token can't write to that run" });
  return null;
}

/**
 * Authorize `/api/v1/stories/ready` via an authenticated user session, a valid
 * `x-stories-token` run token, or an `x-stories-secret` matching any configured
 * importer's `serviceSecret`.
 */
async function isAuthorizedStoriesReady(req: Request): Promise<boolean> {
  if (req.isAuthenticated?.()) return true;

  const token = req.headers["x-stories-token"];
  if (typeof token === "string" && token.length > 0 && (await runForToken(token))) {
    return true;
  }

  const secretHeader = req.headers["x-stories-secret"];
  if (typeof secretHeader === "string") {
    const supplied = secretHeader.trim();
    if (supplied.length > 0) {
      const suppliedBuf = Buffer.from(supplied, "utf8");
      const importers = await db.select({ serviceSecret: storyImporters.serviceSecret }).from(storyImporters);
      for (const imp of importers) {
        const expected = imp.serviceSecret.trim();
        if (!expected) continue;
        const expectedBuf = Buffer.from(expected, "utf8");
        if (expectedBuf.length === suppliedBuf.length && crypto.timingSafeEqual(expectedBuf, suppliedBuf)) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * The image task group a run's photos are recognized under, made on first use.
 * A story run has one; a tracking run has one per account.
 */
export async function runImageTaskGroup(runId: string, accountId: string, username: string, kind: "story_run" | "tracking_job"): Promise<string> {
  const perAccount = kind === "tracking_job";
  const [existing] = await db
    .select({ id: imageTaskGroups.id })
    .from(imageTaskGroups)
    .where(and(eq(imageTaskGroups.socialRunId, runId), perAccount ? eq(imageTaskGroups.socialAccountId, accountId) : undefined))
    .limit(1);
  if (existing) return existing.id;
  const group = await storage.createImageTaskGroup({
    title: `${perAccount ? "Tracking" : "Story Run"} - @${username}`,
    kind,
    socialRunId: runId,
    socialAccountId: accountId,
  });
  return group.id;
}

/** Which of these story pks PRM already holds. */
export async function existingStoryPks(pks: string[]): Promise<string[]> {
  if (!pks.length) return [];
  const pkById = new Map(pks.map((pk) => [storyPostId(pk), pk]));
  const rows = await db.select({ id: socialAccountPosts.id }).from(socialAccountPosts).where(inArray(socialAccountPosts.id, [...pkById.keys()]));
  return rows.map((r) => pkById.get(r.id)!);
}

/** Multipart fields a story arrives in. Put `requireRunToken` ahead of it. */
export const storyUpload = upload.fields([{ name: "image", maxCount: 1 }, { name: "video", maxCount: 1 }]);

/** A received file: a multer upload, or one read back from disk. */
export type Upload = { buffer: Buffer; mimetype?: string };

export type StoryMeta = z.infer<typeof storyMetaSchema>;
export type StoryOutcome = { outcome: "no_account" | "skipped" | "banned" | "duplicate" | "stored"; postId?: string };
/** A tracking job already holds the account its highlights belong to; a story run looks each item's up. */
type StoryRun = { runId: string | null; groupKind: "story_run" | "tracking_job"; account?: { id: string; skipStories: boolean } };

/**
 * Store one story, already authenticated by the caller: a story run's item, or
 * a highlight's item under a tracking job.
 */
export async function ingestStoryItem(meta: StoryMeta, image: Upload, video: Upload | null, run: StoryRun): Promise<StoryOutcome> {
  const { storyPk, username, scrapedFrom, takenAt, accessibilityCaption, mentions, width, height, ...rest } = meta;
  const cleanStoryPk = storyPk.trim();

  const account = run.account ?? (await findInstagramAccount(instagramPkOf({ pk: meta.userPk }), username));
  if (!account) return { outcome: "no_account" };
  if (account.skipStories) return { outcome: "skipped" };
  // D44: a banned account's own stories are never written.
  const [poster] = await db
    .select({ typeId: socialAccounts.typeId, instagramUserId: socialAccounts.instagramUserId, username: socialAccounts.username })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, account.id))
    .limit(1);
  if (poster && (await isBannedImport({ typeId: poster.typeId, platformUserId: poster.instagramUserId ?? null, username: poster.username || null })).banned) {
    return { outcome: "banned" };
  }

  const postId = storyPostId(cleanStoryPk);
  const [existing] = await db.select({ id: socialAccountPosts.id }).from(socialAccountPosts).where(eq(socialAccountPosts.id, postId)).limit(1);
  if (existing) return { outcome: "duplicate", postId };

  const buffer = image.buffer;
  const fileHash = crypto.createHash("sha256").update(buffer).digest("hex");
  // Files go up first; whatever this request uploaded is removed again if a racing delivery wins the insert.
  const uploaded: { url: string; kind: "image" | "video" }[] = [];
  const metadata: Record<string, unknown> = { ...rest };

  const resolveImage = async (): Promise<string> => {
    const existingUrl = (await storage.getPhotoByFileHash(fileHash))?.location;
    if (existingUrl) return existingUrl;
    const url = await uploadStoryImage(buffer, `${cleanStoryPk}.jpg`, image.mimetype || "image/jpeg");
    uploaded.push({ url, kind: "image" });
    return url;
  };

  // The video is a bonus on top of the cover frame: if storing it fails the story is still kept.
  const resolveVideo = async (): Promise<void> => {
    if (!video) return;
    try {
      const mime = video.mimetype?.startsWith("video/") ? video.mimetype : "video/mp4";
      const videoUrl = await uploadMedia(video.buffer, `${cleanStoryPk}.mp4`, mime);
      metadata.videoUrl = videoUrl;
      uploaded.push({ url: videoUrl, kind: "video" });
    } catch (err) {
      console.error(`Story ${cleanStoryPk}: video not stored:`, err);
      metadata.videoError = err instanceof Error ? err.message : String(err);
    }
  };

  const [imageUrl, , cfMedia] = await Promise.all([
    resolveImage(),
    resolveVideo(),
    // Centrifuge's copy of the frame, uploaded before the transaction (sub-plan 22). [] when off.
    uploadPostMedia(account.id, [{ index: 0, buffer, mime: image.mimetype }]),
  ]);

  // The post row goes first so a duplicate writes nothing; the photo lands with it or not at all.
  // The stored file can be smaller than the size Instagram reports; face boxes use the file's pixels.
  const dims = getImageDimensions(buffer);
  const photoId = await db.transaction(async (tx) => {
    const [post] = await tx
      .insert(socialAccountPosts)
      .values({
        id: postId,
        instagramPk: cleanStoryPk,
        socialAccountId: account.id,
        postType: "story",
        // Every tracking-job story is a highlight item; a story run reads the live tray.
        captureType: run.groupKind === "tracking_job" ? "highlight" : "daily",
        content: JSON.stringify([imageUrl]),
        description: accessibilityCaption ?? null,
        mentionedAccounts: mentions.length ? JSON.stringify([{ imageIndex: 0, accounts: mentions }]) : null,
        postedAt: new Date(takenAt),
        metadata,
        scrapedFrom,
      })
      .onConflictDoNothing({ target: socialAccountPosts.id })
      .returning({ id: socialAccountPosts.id });
    if (!post) return null;
    const [photo] = await tx
      .insert(photos)
      .values({
        location: imageUrl,
        prmLocation: `post:${postId}`,
        isSubImage: false,
        fileHash,
        widthPx: dims?.width ?? width ?? null,
        heightPx: dims?.height ?? height ?? null,
        ogMetadata: { source: "instagram-story", storyPk: cleanStoryPk, takenAt },
      })
      .returning({ id: photos.id });
    await enqueuePostChanges(tx, { postId, before: null, source: "prm-stories", observedAt: new Date(), media: cfMedia });
    return photo.id;
  });

  if (!photoId) {
    for (const f of uploaded) await (f.kind === "video" ? deleteMediaFromPrmS3(f.url) : deleteImageFromPrmS3(f.url)).catch(() => {});
    return { outcome: "duplicate", postId };
  }
  await queueMentioned(mentions);

  const imageTaskGroupId = run.runId ? await runImageTaskGroup(run.runId, account.id, username, run.groupKind) : undefined;
  await db.update(socialAccounts).set({ lastScrapedAt: new Date() }).where(eq(socialAccounts.id, account.id));
  void enqueueAutoRecognition({ kind: "story", photoIds: [photoId], videoPostId: metadata.videoUrl ? postId : undefined, imageTaskGroupId, socialAccountId: account.id });
  void onPostAddedForSummary(postId, account.id);
  return { outcome: "stored", postId };
}

const STORY_STATUS: Record<StoryOutcome["outcome"], number> = { no_account: 202, skipped: 202, banned: 202, duplicate: 200, stored: 201 };

/**
 * `ingestStoryItem` for a multipart request (`meta` + `image` + optional
 * `video`, parsed by `storyUpload`). Answers the request.
 */
export async function storeStoryItem(req: Request, res: Response, run: StoryRun): Promise<unknown> {
  try {
    let raw: unknown;
    try {
      raw = JSON.parse(req.body?.meta ?? "{}");
    } catch {
      return res.status(400).json({ error: "meta is not valid JSON" });
    }
    const parsed = storyMetaSchema.safeParse(raw);
    const files = (req.files ?? {}) as Record<string, Express.Multer.File[] | undefined>;
    const image = files.image?.[0];
    if (!parsed.success || !image) {
      return res.status(400).json({ error: "meta json (with scrapedFrom) and image file are required", issues: parsed.success ? [] : parsed.error.issues });
    }
    const { outcome, postId } = await ingestStoryItem(parsed.data, image, files.video?.[0] ?? null, run);
    res.status(STORY_STATUS[outcome]).json(postId ? { outcome, postId } : { outcome });
  } catch (error) {
    console.error("Error storing story:", error);
    res.status(500).json({ error: "Failed to store story" });
  }
}

export function registerStories(app: Express) {
  // The scraper confirms a freshly received run token here before it starts.
  app.get("/api/v1/stories/auth", async (req, res) => {
    const run = await authedRun(req, res);
    if (run) res.json({ ok: true, runId: run.id });
  });

  // A service just came up logged in: queued manual jobs needn't wait for the
  // unreachable retry. Requires a logged-in session, run token, or importer secret.
  app.post("/api/v1/stories/ready", async (req, res) => {
    try {
      if (!(await isAuthorizedStoriesReady(req))) {
        return res.status(401).json({ error: "Authentication required" });
      }
      kickManualTrackingJobs();
      res.json({ ok: true });
    } catch (error) {
      console.error("Error in /api/v1/stories/ready:", error);
      res.status(500).json({ error: "Failed to kick tracking jobs" });
    }
  });

  // Pre-upload duplication & account check
  app.post("/api/v1/stories/check", async (req, res) => {
    try {
      if (!(await authedRun(req, res))) return;
      const parsed = checkStoriesSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid request", issues: parsed.error.issues });
      }

      const pksToCheck = Array.from(new Set([
        ...(parsed.data.storyPks ?? []),
        ...(parsed.data.items?.map(i => i.storyPk) ?? []),
      ].map(pk => pk.trim()).filter(Boolean)));

      const usernamesToCheck = Array.from(new Set([
        ...(parsed.data.usernames ?? []),
        ...(parsed.data.items?.map(i => i.username).filter((u): u is string => Boolean(u)) ?? []),
      ].map(u => u.trim().toLowerCase()).filter(Boolean)));

      let missingAccountUsernames: string[] = [];

      if (usernamesToCheck.length > 0) {
        const existingAccounts = await db
          .select({ username: sql<string>`LOWER(${socialAccounts.username})` })
          .from(socialAccounts)
          .where(and(
            inArray(sql`LOWER(${socialAccounts.username})`, usernamesToCheck),
            eq(socialAccounts.typeId, INSTAGRAM_TYPE_ID),
            // A skipped account reads as unknown, so the scraper never downloads its stories.
            eq(socialAccounts.skipStories, false),
          ));

        const foundSet = new Set(existingAccounts.map(a => a.username));
        missingAccountUsernames = usernamesToCheck.filter(u => !foundSet.has(u));
      }

      // A poster unknown by name may be an account that renamed: its id still finds it, and ingest follows the rename.
      const pkByName = new Map<string, string>();
      for (const i of parsed.data.items ?? []) {
        const pk = instagramPkOf({ pk: i.userPk });
        if (pk && i.username) pkByName.set(i.username.trim().toLowerCase(), pk);
      }
      const pksOfMissing = missingAccountUsernames.map(u => pkByName.get(u)).filter((pk): pk is string => Boolean(pk));
      if (pksOfMissing.length > 0) {
        const held = new Set((await db
          .select({ pk: socialAccounts.instagramUserId })
          .from(socialAccounts)
          .where(and(inArray(socialAccounts.instagramUserId, pksOfMissing), eq(socialAccounts.skipStories, false)))
        ).map(a => a.pk));
        missingAccountUsernames = missingAccountUsernames.filter(u => !held.has(pkByName.get(u) ?? null));
      }

      res.json({
        existingStoryPks: await existingStoryPks(pksToCheck),
        missingAccountUsernames,
      });
    } catch (error) {
      console.error("Error checking story duplicates:", error);
      res.status(500).json({ error: "Failed to check duplicates" });
    }
  });

  // One story: multipart `meta` (json string) + `image` (+ optional `video`, the mp4 of a video story).
  app.post("/api/v1/stories/runs/:runId/items", requireRunToken, storyUpload, async (req, res) => {
    if (await authedRunFor(req, res, req.params.runId)) await storeStoryItem(req, res, { runId: req.params.runId, groupKind: "story_run" });
  });

  // An own story's "Seen by" list (story-seen-by-plan.md). Merged into what's
  // stored, never replacing it: a later capture updates a viewer, and a viewer
  // only an earlier capture listed is kept. Only the run's own account's stories
  // take a list: nobody else's "Seen by" is visible to the scraper.
  app.post("/api/v1/stories/runs/:runId/seen-by", async (req, res) => {
    try {
      if (!(await authedRunFor(req, res, req.params.runId))) return;
      const parsed = seenBySchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Invalid request", issues: parsed.error.issues });
      const { storyPk, viewerCount, viewers } = parsed.data;
      const postId = storyPostId(storyPk);
      const [post] = await db
        .select({ seenBy: socialAccountPosts.seenBy, username: socialAccounts.username, scrapedFrom: storyScrapeRuns.scrapedFrom })
        .from(socialAccountPosts)
        .innerJoin(socialAccounts, eq(socialAccounts.id, socialAccountPosts.socialAccountId))
        .leftJoin(storyScrapeRuns, eq(storyScrapeRuns.id, req.params.runId))
        .where(eq(socialAccountPosts.id, postId));
      if (!post) return res.status(202).json({ outcome: "no_story" });
      if (!post.scrapedFrom || post.username?.toLowerCase() !== post.scrapedFrom.toLowerCase()) {
        return res.status(403).json({ outcome: "not_own_story", error: "Seen-by is only taken for the run's own account" });
      }
      const merged = new Map((post.seenBy?.viewers ?? []).map((v) => [v.pk, v]));
      for (const v of viewers) merged.set(v.pk, { ...v, reply: v.reply ?? merged.get(v.pk)?.reply ?? null });
      const seenBy: StorySeenBy = { capturedAt: new Date().toISOString(), viewerCount, viewers: [...merged.values()] };
      await db.transaction(async (tx) => {
        const before = centrifugeEnabled() ? await loadPostState(tx, postId) : null;
        await tx.update(socialAccountPosts).set({ seenBy, updatedAt: new Date() }).where(eq(socialAccountPosts.id, postId));
        await enqueuePostChanges(tx, { postId, before, source: "prm-stories", observedAt: new Date() });
      });
      res.json({ outcome: "stored", viewers: seenBy.viewers.length });
    } catch (error) {
      console.error("Error storing story seen-by:", error);
      res.status(500).json({ error: "Failed to store seen-by" });
    }
  });

  // An inbox note (inbox-notes-plan.md). Every sighting is kept: a note already
  // stored only gains this run's seenAt, and the Notes page collapses repeats.
  // An Instagram poster PRM doesn't track yet gets an account.
  app.post("/api/v1/stories/runs/:runId/notes", async (req, res) => {
    try {
      if (!(await authedRunFor(req, res, req.params.runId))) return;
      const parsed = noteSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Invalid request", issues: parsed.error.issues });
      const { user, seenAt, ...note } = parsed.data;
      const outcome = await db.transaction(async (tx) => {
        let created = false;
        const byName = sql`lower(${socialAccounts.username}) = ${user.username.toLowerCase()} AND ${socialAccounts.typeId} = ${INSTAGRAM_TYPE_ID}`;
        let [account] = await tx.select({ id: socialAccounts.id, sentNotes: socialAccounts.sentNotes }).from(socialAccounts).where(byName).limit(1).for("update");
        if (!account) {
          [account] = await tx.insert(socialAccounts)
            .values({ username: user.username, nickname: user.fullName, typeId: INSTAGRAM_TYPE_ID, internalAccountCreationType: "inbox notes", accountUrl: `https://instagram.com/${user.username}` })
            .returning({ id: socialAccounts.id, sentNotes: socialAccounts.sentNotes });
          created = true;
        }
        const notes = [...account.sentNotes];
        const i = notes.findIndex((n) => n.noteId === note.noteId);
        if (i < 0) notes.push({ ...note, seenAt: [seenAt] });
        else if (notes[i].seenAt.includes(seenAt)) return { kind: "seen_again" as const }; // a retried delivery
        else notes[i] = { ...notes[i], seenAt: [...notes[i].seenAt, seenAt].sort() };
        await tx.update(socialAccounts).set({ sentNotes: notes }).where(eq(socialAccounts.id, account.id));
        await afterSentNotesChange(tx, account.id, account.sentNotes, notes, "prm-stories");
        return created ? { kind: "created_account" as const, accountId: account.id } : { kind: i < 0 ? ("stored" as const) : ("seen_again" as const) };
      });
      if (outcome.kind === "created_account") void linkNewAccount(outcome.accountId);
      res.json({ outcome: outcome.kind });
    } catch (error) {
      console.error("Error storing inbox note:", error);
      res.status(500).json({ error: "Failed to store note" });
    }
  });

  // Every stored inbox note, newest first, for the Notes page. (/api/notes is the person notes table.)
  // ?socialAccountId= narrows it to one account's notes, for that account's Notes tab.
  app.get("/api/inbox-notes", async (req, res) => {
    try {
      const accountId = typeof req.query.socialAccountId === "string" ? req.query.socialAccountId : null;
      const offset = Math.max(0, parseInt(req.query.offset as string, 10) || 0);
      const limit = Math.min(500, Math.max(1, parseInt(req.query.limit as string, 10) || 100));
      const { rows } = await db.execute<{
        social_account_id: string;
        username: string;
        image_url: string | null;
        owner_uuid: string | null;
        first_name: string | null;
        last_name: string | null;
        nickname: string | null;
        note: SentNote;
      }>(sql`
        SELECT
          sa.id AS social_account_id,
          sa.username,
          sa.image_url,
          sa.owner_uuid,
          p.first_name,
          p.last_name,
          p.nickname,
          note
        FROM social_accounts sa
        LEFT JOIN people p ON p.id = sa.owner_uuid
        CROSS JOIN LATERAL jsonb_array_elements(sa.sent_notes) AS note
        WHERE jsonb_array_length(sa.sent_notes) > 0
          ${accountId ? sql`AND sa.id = ${accountId}` : sql``}
        ORDER BY (note->>'createdAt') DESC
        LIMIT ${limit} OFFSET ${offset}
      `);
      const notes = rows.map((r) => ({
        socialAccountId: r.social_account_id,
        username: r.username,
        imageUrl: r.image_url,
        ownerUuid: r.owner_uuid,
        ownerName: r.owner_uuid
          ? formatPersonName({ firstName: r.first_name, lastName: r.last_name, nickname: r.nickname })
          : null,
        ...r.note,
      }));
      res.json(notes);
    } catch (error) {
      console.error("Error listing inbox notes:", error);
      res.status(500).json({ error: "Failed to list notes" });
    }
  });

  // The run manifest, sent once everything above is done. The row already
  // exists (PRM minted it); this fills in the result. Idempotent.
  app.post("/api/v1/stories/runs", async (req, res) => {
    try {
      const parsed = runSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Invalid run manifest", issues: parsed.error.issues });
      const m = parsed.data;
      const run = await authedRunFor(req, res, m.runId, { allowNew: true });
      if (!run) return;
      const row = {
        status: m.status,
        startedAt: new Date(m.startedAt),
        finishedAt: m.finishedAt ? new Date(m.finishedAt) : null,
        counts: m.counts,
        items: m.items,
        error: m.error ?? null,
        ...(m.scrapedFrom ? { scrapedFrom: m.scrapedFrom } : {}),
      };
      // importer_id is not in `row`, so the upsert keeps the card PRM minted the run under; a new run takes the token's.
      await db.insert(storyScrapeRuns).values({ id: m.runId, importerId: run.importerId, ...row }).onConflictDoUpdate({ target: storyScrapeRuns.id, set: row });
      // The closing manifest follows every job's result: a tracking job still open was never reported (a start that failed, say).
      // Manual jobs queued while this run held the importer go next.
      if (m.finishedAt) {
        await failUnfinishedJobs(m.runId, m.status);
        kickManualTrackingJobsAfterRun();
      }
      broadcastStoryRun();
      res.status(201).json({ ok: true });
    } catch (error) {
      console.error("Error storing story run:", error);
      res.status(500).json({ error: "Failed to store run" });
    }
  });

  // Settings page: recent runs, newest first. Token columns never leave the server.
  app.get("/api/stories/runs", async (_req, res) => {
    try {
      const runs = await db
        .select({
          id: storyScrapeRuns.id,
          importerId: storyScrapeRuns.importerId,
          importerLabel: storyImporters.label,
          kind: storyScrapeRuns.kind,
          status: storyScrapeRuns.status,
          startedAt: storyScrapeRuns.startedAt,
          finishedAt: storyScrapeRuns.finishedAt,
          counts: storyScrapeRuns.counts,
          items: storyScrapeRuns.items,
          error: storyScrapeRuns.error,
          scrapedFrom: storyScrapeRuns.scrapedFrom,
        })
        .from(storyScrapeRuns)
        .leftJoin(storyImporters, eq(storyImporters.id, storyScrapeRuns.importerId))
        .orderBy(desc(storyScrapeRuns.startedAt))
        .limit(30);

      const allUsernames = new Set<string>();
      for (const run of runs) {
        const items = Array.isArray(run.items) ? (run.items as any[]) : [];
        for (const item of items) {
          if (item && typeof item.username === "string" && item.username.trim()) {
            allUsernames.add(item.username.trim().toLowerCase());
          }
        }
      }

      const accountMap = new Map<string, string>();
      if (allUsernames.size > 0) {
        const matchingAccounts = await db
          .select({
            id: socialAccounts.id,
            username: sql<string>`LOWER(${socialAccounts.username})`,
          })
          .from(socialAccounts)
          .where(
            and(
              inArray(sql`LOWER(${socialAccounts.username})`, Array.from(allUsernames)),
              eq(socialAccounts.typeId, INSTAGRAM_TYPE_ID)
            )
          );

        for (const acc of matchingAccounts) {
          accountMap.set(acc.username, acc.id);
        }
      }

      const runIds = runs.map((r) => r.id);
      const groupsForRuns = runIds.length > 0 ? await db
        .select({
          id: imageTaskGroups.id,
          socialRunId: imageTaskGroups.socialRunId,
          status: imageTaskGroups.status,
        })
        .from(imageTaskGroups)
        .where(inArray(imageTaskGroups.socialRunId, runIds)) : [];

      const groupMap = new Map<string, { id: string; status: string }>();
      for (const g of groupsForRuns) {
        if (g.socialRunId) groupMap.set(g.socialRunId, { id: g.id, status: g.status });
      }

      const enrichedRuns = runs.map((run) => {
        const items = Array.isArray(run.items) ? (run.items as any[]) : [];
        const enrichedItems = items.map((item) => {
          if (!item || typeof item !== "object") return item;
          const uname = typeof item.username === "string" ? item.username.trim().toLowerCase() : "";
          const accountId = uname ? (accountMap.get(uname) ?? null) : null;
          return {
            ...item,
            accountId,
          };
        });
        return {
          ...run,
          items: enrichedItems,
          imageTaskGroup: groupMap.get(run.id) ?? null,
        };
      });

      res.json(enrichedRuns);
    } catch (error) {
      console.error("Error listing story runs:", error);
      res.status(500).json({ error: "Failed to list runs" });
    }
  });

  // Task tracker: stories runs queued or going, plus those that ended in the last two minutes.
  app.get("/api/stories/runs/current", requireAuth, async (_req, res) => {
    try {
      const runs = await db
        .select({
          id: storyScrapeRuns.id,
          status: storyScrapeRuns.status,
          importerLabel: storyImporters.label,
          scrapedFrom: storyScrapeRuns.scrapedFrom,
        })
        .from(storyScrapeRuns)
        .leftJoin(storyImporters, eq(storyImporters.id, storyScrapeRuns.importerId))
        .where(and(
          eq(storyScrapeRuns.kind, "stories"),
          or(
            inArray(storyScrapeRuns.status, ["queued", "starting", "running"]),
            gt(storyScrapeRuns.finishedAt, new Date(Date.now() - 2 * 60_000)),
          ),
        ))
        .orderBy(storyScrapeRuns.startedAt)
        .limit(50);
      res.json(runs);
    } catch (error) {
      console.error("Error listing current story runs:", error);
      res.status(500).json({ error: "Failed to list current runs" });
    }
  });

  // Settings page: delete a single story run.
  app.delete("/api/stories/runs/:id", requireAuth, async (req, res) => {
    try {
      const { id } = req.params;
      await failUnfinishedJobs(id, "run_deleted");
      kickManualTrackingJobsAfterRun();
      const result = await db.delete(storyScrapeRuns).where(eq(storyScrapeRuns.id, id)).returning({ id: storyScrapeRuns.id });
      if (!result.length) {
        return res.status(404).json({ error: "Run not found" });
      }
      broadcastStoryRun();
      res.json({ ok: true, deletedId: id });
    } catch (error) {
      console.error("Error deleting story run:", error);
      res.status(500).json({ error: "Failed to delete run" });
    }
  });

  // Settings page: bulk delete story runs.
  app.post("/api/stories/runs/bulk-delete", requireAuth, async (req, res) => {
    try {
      const bulkDeleteSchema = z.object({
        ids: z.array(z.string()).min(1),
      });
      const parsed = bulkDeleteSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid request, ids array required", issues: parsed.error.issues });
      }
      const { ids } = parsed.data;
      await Promise.all(ids.map((id) => failUnfinishedJobs(id, "run_deleted")));
      kickManualTrackingJobsAfterRun();
      const result = await db.delete(storyScrapeRuns).where(inArray(storyScrapeRuns.id, ids)).returning({ id: storyScrapeRuns.id });
      broadcastStoryRun();
      res.json({ ok: true, deletedCount: result.length });
    } catch (error) {
      console.error("Error bulk deleting story runs:", error);
      res.status(500).json({ error: "Failed to delete runs" });
    }
  });

  // ── Importers: one card per prm-stories install ──
  app.get("/api/stories/importers", requireAuth, async (_req, res) => {
    try {
      res.json((await db.select().from(storyImporters).orderBy(storyImporters.createdAt)).map(publicImporter));
    } catch (error) {
      console.error("Error listing story importers:", error);
      res.status(500).json({ error: "Failed to list importers" });
    }
  });

  app.post("/api/stories/importers", requireAuth, async (_req, res) => {
    try {
      const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(storyImporters);
      const [created] = await db.insert(storyImporters).values({ label: `Importer ${n + 1}`, runWindow: DEFAULT_WINDOW, downloadVideos: true }).returning();
      res.status(201).json(publicImporter(created));
    } catch (error) {
      console.error("Error creating story importer:", error);
      res.status(500).json({ error: "Failed to create importer" });
    }
  });

  app.patch("/api/stories/importers/:id", requireAuth, async (req, res) => {
    try {
      const parsed = importerPatchSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Invalid importer", issues: parsed.error.issues });
      const importer = await importerFor(req, res);
      if (!importer) return;
      const patch = parsed.data;
      const serviceUrlChanged = patch.serviceUrl !== undefined && patch.serviceUrl !== importer.serviceUrl;
      // Clear stored secret when serviceUrl changes without a replacement secret to prevent exfiltration.
      const clearSecret = serviceUrlChanged && patch.serviceSecret === undefined;
      // A new URL, window or cadence means the planned time no longer applies; the scheduler re-rolls it.
      const reschedule =
        serviceUrlChanged ||
        (patch.runWindow !== undefined && patch.runWindow !== importer.runWindow) ||
        (patch.runEveryDays !== undefined && patch.runEveryDays !== importer.runEveryDays);
      // Same for tracking: new quiet hours, or switching it on or off, drops the planned check.
      const rescheduleTracking =
        (patch.trackingQuietHours !== undefined && patch.trackingQuietHours !== importer.trackingQuietHours) ||
        (patch.trackingEnabled !== undefined && patch.trackingEnabled !== importer.trackingEnabled);
      const [updated] = await db
        .update(storyImporters)
        .set({
          ...patch,
          ...(clearSecret ? { serviceSecret: "" } : {}),
          ...(reschedule ? { nextRunAt: null } : {}),
          ...(rescheduleTracking ? { nextTrackingRunAt: null } : {}),
        })
        .where(eq(storyImporters.id, importer.id))
        .returning();
      res.json(publicImporter(updated));
    } catch (error) {
      console.error("Error updating story importer:", error);
      res.status(500).json({ error: "Failed to update importer" });
    }
  });

  // Runs keep their history; importer_id becomes null (ON DELETE SET NULL).
  app.delete("/api/stories/importers/:id", requireAuth, async (req, res) => {
    try {
      const result = await db.delete(storyImporters).where(eq(storyImporters.id, req.params.id)).returning({ id: storyImporters.id });
      if (!result.length) return res.status(404).json({ error: "Importer not found" });
      res.json({ ok: true, deletedId: req.params.id });
    } catch (error) {
      console.error("Error deleting story importer:", error);
      res.status(500).json({ error: "Failed to delete importer" });
    }
  });

  // Settings page: have the importer's service open Instagram in a visible
  // Chrome window on its profile so a person can log in.
  app.post("/api/stories/importers/:id/login", requireAuth, async (req, res) => {
    try {
      const importer = await importerFor(req, res);
      if (!importer) return;
      const apiUrl = storiesServiceUrl(importer);
      if (!apiUrl) return res.status(400).json({ ok: false, reason: "no_service_url" });
      await assertSafeServiceUrl(apiUrl, "Stories service URL");
      const upstream = await fetch(`${apiUrl}/login`, { method: "POST", headers: storiesServiceHeaders(importer), redirect: "error", signal: AbortSignal.timeout(60_000) });
      const body = (await upstream.json().catch(() => ({}))) as { ok?: boolean; reason?: string };
      res.status(upstream.ok ? 200 : 409).json({ ok: Boolean(body.ok), reason: body.reason ?? null });
    } catch (error) {
      res.status(502).json({ ok: false, reason: "unreachable", error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Settings page: which account the service's profile is logged in as now. A
  // re-login as another account otherwise only reaches PRM on the next run.
  app.post("/api/stories/importers/:id/whoami", requireAuth, async (req, res) => {
    const importer = await importerFor(req, res);
    if (!importer) return;
    let username: string | null = null;
    let reachable = false;
    try {
      const apiUrl = storiesServiceUrl(importer);
      if (apiUrl) {
        await assertSafeServiceUrl(apiUrl, "Stories service URL");
        const upstream = await fetch(`${apiUrl}/whoami`, { method: "POST", headers: storiesServiceHeaders(importer), redirect: "error", signal: AbortSignal.timeout(5_000) });
        reachable = upstream.ok;
        const body = (await upstream.json().catch(() => ({}))) as { username?: unknown };
        if (typeof body.username === "string" && body.username) username = body.username;
      }
      if (username && username !== importer.lastUsername) {
        await db.update(storyImporters).set({ lastUsername: username }).where(eq(storyImporters.id, importer.id));
      }
    } catch {
      // Service offline: keep showing the account from the last run.
    }
    // loggedInAs is what the service said just now; username falls back to the last run.
    res.json({ username: username ?? importer.lastUsername, reachable, loggedInAs: username });
  });

  // Settings page: trigger this importer's run outside its nightly window.
  app.post("/api/stories/importers/:id/run-now", requireAuth, async (req, res) => {
    try {
      const importer = await importerFor(req, res);
      if (!importer) return;
      res.json(await triggerStoriesRun(importer, importer.runNowUnseenOnly));
    } catch (error) {
      console.error("Error triggering story run:", error);
      res.status(500).json({ error: "Failed to trigger run" });
    }
  });

  // Settings page: start a tracking run for this importer now.
  app.post("/api/stories/importers/:id/track-now", requireAuth, async (req, res) => {
    try {
      const importer = await importerFor(req, res);
      if (!importer) return;
      res.json(await trackNow(importer));
    } catch (error) {
      console.error("Error triggering tracking run:", error);
      res.status(500).json({ error: "Failed to trigger tracking run" });
    }
  });
}
