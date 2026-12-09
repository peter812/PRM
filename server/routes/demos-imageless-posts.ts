/**
 * Imageless posts demo: grid posts (single, carousel, video; not stories, which a
 * scan can't bring back) whose `content` holds no media URLs,
 * with each poster's account and owner name. They can be deleted in one go, which
 * queues a full scan of each poster so the posts come back with their images.
 */
import type { Express } from "express";
import { and, eq, inArray, sql } from "drizzle-orm";
import { trackingJobs } from "@shared/schema";
import { db } from "../db";
import { storage } from "../storage";
import { requireAuth } from "../auth";
import { INSTAGRAM_TYPE_ID, queueManualJob } from "../tracking";
import { kickManualTrackingJobs } from "../stories-scheduler";

type ImagelessPostRow = {
  id: string;
  instagramPk: string | null;
  socialAccountId: string;
  username: string;
  typeId: string | null;
  ownerName: string | null;
  isDeleted: boolean;
  postedAt: string | null;
};

const imagelessPosts = () =>
  db.execute<ImagelessPostRow>(sql`
    SELECT p.id, p.instagram_pk AS "instagramPk", p.social_account_id AS "socialAccountId",
           a.username, a.type_id AS "typeId",
           NULLIF(TRIM(CONCAT_WS(' ', pe.first_name, pe.last_name)), '') AS "ownerName",
           p.is_deleted AS "isDeleted", p.posted_at AS "postedAt"
    FROM social_account_posts p
    JOIN social_accounts a ON a.id = p.social_account_id
    LEFT JOIN people pe ON pe.id = a.owner_uuid
    WHERE p.post_type <> 'story'
      AND (p.content IS NULL OR TRIM(p.content) IN ('', '[]', 'null'))
    ORDER BY p.posted_at DESC NULLS LAST, p.created_at DESC
  `).then((r) => r.rows);

export function registerRoutes(app: Express) {
  // GET /api/demos/imageless-posts — posts with no images, newest first
  app.get("/api/demos/imageless-posts", requireAuth, async (_req, res) => {
    try {
      res.json(await imagelessPosts());
    } catch (error) {
      console.error("Error loading imageless posts:", error);
      res.status(500).json({ error: "Failed to load imageless posts" });
    }
  });

  // POST /api/demos/imageless-posts/delete-and-scan — delete every imageless post,
  // then queue a full scan of each Instagram account that lost one
  app.post("/api/demos/imageless-posts/delete-and-scan", requireAuth, async (_req, res) => {
    try {
      const posts = await imagelessPosts();
      for (const post of posts) await storage.deletePost(post.id);

      const accountIds = [...new Set(posts.filter((p) => p.typeId === INSTAGRAM_TYPE_ID).map((p) => p.socialAccountId))];
      const open = accountIds.length
        ? await db
            .select({ id: trackingJobs.socialAccountId })
            .from(trackingJobs)
            .where(and(inArray(trackingJobs.socialAccountId, accountIds), eq(trackingJobs.kind, "scan"), inArray(trackingJobs.status, ["queued", "running"])))
        : [];
      const alreadyQueued = new Set(open.map((j) => j.id));
      const toScan = accountIds.filter((id) => !alreadyQueued.has(id));
      for (const id of toScan) await queueManualJob(id, "scan");
      if (toScan.length) kickManualTrackingJobs();

      res.json({ deleted: posts.length, scansQueued: toScan.length, scansAlreadyQueued: alreadyQueued.size });
    } catch (error) {
      console.error("Error deleting imageless posts:", error);
      res.status(500).json({ error: "Failed to delete imageless posts" });
    }
  });
}
