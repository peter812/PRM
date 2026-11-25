import type { Express } from "express";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { storage } from "../storage";
import {
  historicalAccountSummaries,
  people,
  socialAccountPosts,
  socialAccounts,
  summaryJobs,
  type AiBackendNote,
  type PostAiSummary,
} from "@shared/schema";
import { INTEREST_LEVELS, type InterestLevel } from "@shared/interest-level";
import {
  DEFAULT_POST_MAX_WORDS,
  SUMMARY_ACCOUNT_AUTO_ENABLED_KEY,
  SUMMARY_ACCOUNT_ENABLED_KEY,
  SUMMARY_ACCOUNT_NO_THINK_KEY,
  SUMMARY_HOST_POOL_KEY,
  SUMMARY_POST_AUTO_ENABLED_KEY,
  SUMMARY_POST_ENABLED_KEY,
  SUMMARY_POST_MAX_WORDS_KEY,
  SUMMARY_POST_NO_THINK_KEY,
  SUMMARY_SCENE_MODEL_KEY,
  SUMMARY_SCENE_NO_THINK_KEY,
  SUMMARY_SCENE_PROVIDER_KEY,
  SUMMARY_STORY_NO_THINK_KEY,
  SUMMARY_TEXT_MODEL_KEY,
  SUMMARY_TEXT_PROVIDER_KEY,
  enqueueAccountSummariesForLevel,
  enqueueAccountSummary,
  enqueueAllHistoricalPosts,
  enqueueSummaryJob,
  invalidateSummarySettingsCache,
  loadSummarySettings,
  refreshHostPool,
  wakeSummaryRunner,
} from "../summary-queue";
import { listProviders } from "../ai/provider";
import { hostPoolStatus } from "../ai/host-pool";

const modelSelectionSchema = z.object({
  providerId: z.string().default(""),
  model: z.string().default(""),
});

const settingsPatchSchema = z.object({
  postEnabled: z.boolean().optional(),
  postAutoEnabled: z.boolean().optional(),
  accountEnabled: z.boolean().optional(),
  accountAutoEnabled: z.boolean().optional(),
  sceneModel: modelSelectionSchema.optional(),
  textModel: modelSelectionSchema.optional(),
  postMaxWords: z.number().int().min(10).max(2_000).optional(),
  sceneNoThink: z.boolean().optional(),
  postNoThink: z.boolean().optional(),
  storyNoThink: z.boolean().optional(),
  accountNoThink: z.boolean().optional(),
  hostPool: z.array(z.object({ providerId: z.string().min(1), slots: z.number().int().min(1).max(16), mlx: z.boolean().optional() })).max(32).optional(),
});

// Manual runs respect the same enable toggles as auto-queueing.
async function summaryDisabled(kind: "post" | "account"): Promise<string | null> {
  const settings = await loadSummarySettings();
  const enabled = kind === "post" ? settings.postEnabled : settings.accountEnabled;
  return enabled ? null : `${kind === "post" ? "Post" : "Account"} summaries are disabled in settings`;
}

export function registerSummaryRoutes(app: Express) {
  app.get("/api/summary/settings", async (_req, res) => {
    try {
      const settings = await loadSummarySettings();
      res.json({
        ...settings,
        defaults: {
          postMaxWords: DEFAULT_POST_MAX_WORDS,
        },
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to load summary settings" });
    }
  });

  app.post("/api/summary/settings", async (req, res) => {
    try {
      const parsed = settingsPatchSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Invalid settings payload", issues: parsed.error.issues });
      const p = parsed.data;

      if (p.hostPool !== undefined) {
        const ollama = new Set((await listProviders()).filter((pr) => pr.kind === "ollama").map((pr) => pr.id));
        const ids = p.hostPool.map((h) => h.providerId);
        if (new Set(ids).size !== ids.length) return res.status(400).json({ error: "A host is listed twice in the host pool" });
        if (ids.some((id) => !ollama.has(id))) return res.status(400).json({ error: "Host pool members must be existing Ollama providers" });
      }

      const ops: Promise<unknown>[] = [];
      if (p.postEnabled !== undefined) ops.push(storage.setAppSetting(SUMMARY_POST_ENABLED_KEY, String(p.postEnabled)));
      if (p.postAutoEnabled !== undefined) ops.push(storage.setAppSetting(SUMMARY_POST_AUTO_ENABLED_KEY, String(p.postAutoEnabled)));
      if (p.accountEnabled !== undefined) ops.push(storage.setAppSetting(SUMMARY_ACCOUNT_ENABLED_KEY, String(p.accountEnabled)));
      if (p.accountAutoEnabled !== undefined) ops.push(storage.setAppSetting(SUMMARY_ACCOUNT_AUTO_ENABLED_KEY, String(p.accountAutoEnabled)));
      if (p.sceneModel !== undefined) {
        ops.push(storage.setAppSetting(SUMMARY_SCENE_PROVIDER_KEY, p.sceneModel.providerId));
        ops.push(storage.setAppSetting(SUMMARY_SCENE_MODEL_KEY, p.sceneModel.model.trim()));
      }
      if (p.textModel !== undefined) {
        ops.push(storage.setAppSetting(SUMMARY_TEXT_PROVIDER_KEY, p.textModel.providerId));
        ops.push(storage.setAppSetting(SUMMARY_TEXT_MODEL_KEY, p.textModel.model.trim()));
      }
      if (p.postMaxWords !== undefined) ops.push(storage.setAppSetting(SUMMARY_POST_MAX_WORDS_KEY, String(p.postMaxWords)));
      if (p.sceneNoThink !== undefined) ops.push(storage.setAppSetting(SUMMARY_SCENE_NO_THINK_KEY, String(p.sceneNoThink)));
      if (p.postNoThink !== undefined) ops.push(storage.setAppSetting(SUMMARY_POST_NO_THINK_KEY, String(p.postNoThink)));
      if (p.storyNoThink !== undefined) ops.push(storage.setAppSetting(SUMMARY_STORY_NO_THINK_KEY, String(p.storyNoThink)));
      if (p.accountNoThink !== undefined) ops.push(storage.setAppSetting(SUMMARY_ACCOUNT_NO_THINK_KEY, String(p.accountNoThink)));
      if (p.hostPool !== undefined) ops.push(storage.setAppSetting(SUMMARY_HOST_POOL_KEY, JSON.stringify(p.hostPool)));

      await Promise.all(ops);
      invalidateSummarySettingsCache();
      if (p.hostPool !== undefined) {
        await refreshHostPool();
        wakeSummaryRunner();
      }
      res.json(await loadSummarySettings());
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to save summary settings" });
    }
  });

  // Optional ?kind=post|account and ?status= filters; counts follow the kind filter only.
  app.get("/api/summary-queue", async (req, res) => {
    try {
      const kind = typeof req.query.kind === "string" ? req.query.kind : undefined;
      const status = typeof req.query.status === "string" && req.query.status !== "all" ? req.query.status : undefined;
      const kindWhere = kind ? eq(summaryJobs.kind, kind) : undefined;

      const countRows = await db
        .select({ status: summaryJobs.status, n: sql<number>`count(*)::int` })
        .from(summaryJobs)
        .where(kindWhere)
        .groupBy(summaryJobs.status);
      const counts = Object.fromEntries(countRows.map((r) => [r.status, r.n]));

      const livePostCounts = db
        .select({
          socialAccountId: summaryJobs.socialAccountId,
          count: sql<number>`count(*)::int`.as("live_post_count"),
        })
        .from(summaryJobs)
        .where(and(eq(summaryJobs.kind, "post"), inArray(summaryJobs.status, ["pending", "running"])))
        .groupBy(summaryJobs.socialAccountId)
        .as("live_post_counts");

      const rows = await db
        .select({
          id: summaryJobs.id,
          kind: summaryJobs.kind,
          targetId: summaryJobs.targetId,
          socialAccountId: summaryJobs.socialAccountId,
          username: socialAccounts.username,
          status: summaryJobs.status,
          attempts: summaryJobs.attempts,
          error: summaryJobs.error,
          options: summaryJobs.options,
          progress: summaryJobs.progress,
          // Post jobs an account job is still waiting on.
          livePosts: sql<number>`coalesce(${livePostCounts.count}, 0)`,
          postType: socialAccountPosts.postType,
          postedAt: socialAccountPosts.postedAt,
          postDescription: sql<string | null>`left(${socialAccountPosts.description}, 120)`,
          createdAt: summaryJobs.createdAt,
          startedAt: summaryJobs.startedAt,
          completedAt: summaryJobs.completedAt,
        })
        .from(summaryJobs)
        .leftJoin(socialAccounts, eq(summaryJobs.socialAccountId, socialAccounts.id))
        .leftJoin(livePostCounts, eq(summaryJobs.socialAccountId, livePostCounts.socialAccountId))
        .leftJoin(
          socialAccountPosts,
          and(eq(summaryJobs.kind, "post"), eq(socialAccountPosts.id, summaryJobs.targetId)),
        )
        .where(and(kindWhere, status ? eq(summaryJobs.status, status) : undefined))
        .orderBy(desc(summaryJobs.createdAt))
        .limit(200);

      res.json({ counts, rows, hosts: hostPoolStatus() });
    } catch (error) {
      res.status(500).json({ error: "Failed to load summary queue" });
    }
  });

  // Summarized vs total for posts, stories, and accounts that have at least one post or story.
  app.get("/api/summary/totals", async (_req, res) => {
    try {
      // Queued = unsummarized with a live (pending/running) job.
      const result = await db.execute(sql`
        WITH posts AS (
          SELECT p.post_type = 'story' AS is_story, p.ai_summary IS NOT NULL AS done,
            EXISTS (SELECT 1 FROM summary_jobs j WHERE j.kind = 'post' AND j.target_id = p.id
              AND j.status IN ('pending', 'running')) AS queued
          FROM social_account_posts p
        ), accounts AS (
          SELECT a.ai_summary IS NOT NULL AS done,
            EXISTS (SELECT 1 FROM summary_jobs j WHERE j.kind = 'account' AND j.target_id = a.id
              AND j.status IN ('pending', 'running')) AS queued
          FROM social_accounts a
          WHERE EXISTS (SELECT 1 FROM social_account_posts x WHERE x.social_account_id = a.id)
        )
        SELECT
          (SELECT count(*) FILTER (WHERE NOT is_story)::int FROM posts) AS "postsTotal",
          (SELECT count(*) FILTER (WHERE NOT is_story AND done)::int FROM posts) AS "postsDone",
          (SELECT count(*) FILTER (WHERE NOT is_story AND NOT done AND queued)::int FROM posts) AS "postsQueued",
          (SELECT count(*) FILTER (WHERE is_story)::int FROM posts) AS "storiesTotal",
          (SELECT count(*) FILTER (WHERE is_story AND done)::int FROM posts) AS "storiesDone",
          (SELECT count(*) FILTER (WHERE is_story AND NOT done AND queued)::int FROM posts) AS "storiesQueued",
          (SELECT count(*)::int FROM accounts) AS "accountsTotal",
          (SELECT count(*) FILTER (WHERE done)::int FROM accounts) AS "accountsDone",
          (SELECT count(*) FILTER (WHERE NOT done AND queued)::int FROM accounts) AS "accountsQueued"
      `);
      res.json(result.rows[0]);
    } catch (error) {
      res.status(500).json({ error: "Failed to load summary totals" });
    }
  });

  app.post("/api/summary-queue/retry-failed", async (_req, res) => {
    try {
      // summary_jobs_live_uniq allows one pending/running job per target: revive only the
      // newest failed job per target, and skip targets that already have a live job.
      const result = await db.execute(sql`
        UPDATE summary_jobs
        SET status = 'pending', attempts = 0, error = NULL, started_at = NULL, completed_at = NULL
        WHERE id IN (
          SELECT DISTINCT ON (f.kind, f.target_id) f.id
          FROM summary_jobs f
          WHERE f.status = 'failed'
            AND NOT EXISTS (SELECT 1 FROM summary_jobs l WHERE l.kind = f.kind
              AND l.target_id = f.target_id AND l.status IN ('pending', 'running'))
          ORDER BY f.kind, f.target_id, f.created_at DESC
        )
        RETURNING id
      `);
      const retried = result.rows.length;
      if (retried > 0) wakeSummaryRunner();
      res.json({ retried });
    } catch (error) {
      console.error("Failed to retry summary jobs:", error);
      res.status(500).json({ error: "Failed to retry summary jobs" });
    }
  });

  app.delete("/api/summary-queue/finished", async (_req, res) => {
    try {
      const deleted = await db
        .delete(summaryJobs)
        .where(inArray(summaryJobs.status, ["done", "failed", "cancelled"]))
        .returning({ id: summaryJobs.id });
      res.json({ cleared: deleted.length });
    } catch (error) {
      res.status(500).json({ error: "Failed to clear finished summary jobs" });
    }
  });

  app.delete("/api/summary-queue/queued", async (_req, res) => {
    try {
      const deleted = await db
        .delete(summaryJobs)
        .where(eq(summaryJobs.status, "pending"))
        .returning({ id: summaryJobs.id });
      res.json({ cleared: deleted.length });
    } catch (error) {
      res.status(500).json({ error: "Failed to clear queued summary jobs" });
    }
  });

  app.post("/api/summary-queue/posts/historical", async (req, res) => {
    try {
      const disabled = await summaryDisabled("post");
      if (disabled) return res.status(409).json({ error: disabled });
      const includeSummarized = Boolean(req.body?.includeSummarized);
      const only = req.body?.only === "post" || req.body?.only === "story" ? req.body.only : undefined;
      const queued = await enqueueAllHistoricalPosts(includeSummarized, only);
      res.json({ queued });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to queue historical posts" });
    }
  });

  app.post("/api/summary-queue/accounts/by-interest", async (req, res) => {
    try {
      const disabled = await summaryDisabled("account");
      if (disabled) return res.status(409).json({ error: disabled });
      const level = req.body?.level as InterestLevel;
      if (!level || !(INTEREST_LEVELS as readonly string[]).includes(level)) {
        return res.status(400).json({ error: "Valid interest level is required" });
      }
      const result = await enqueueAccountSummariesForLevel(level);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to queue account summaries" });
    }
  });

  app.get("/api/social-posts/:id/summary", async (req, res) => {
    try {
      const [post] = await db
        .select({
          id: socialAccountPosts.id,
          aiSummary: socialAccountPosts.aiSummary,
          aiSummaryAt: socialAccountPosts.aiSummaryAt,
          aiSummaryModel: socialAccountPosts.aiSummaryModel,
        })
        .from(socialAccountPosts)
        .where(eq(socialAccountPosts.id, req.params.id));
      if (!post) return res.status(404).json({ error: "Post not found" });

      // The newest job of any status, so an old failure doesn't outlive a later success.
      const [latestJob] = await db
        .select()
        .from(summaryJobs)
        .where(and(eq(summaryJobs.kind, "post"), eq(summaryJobs.targetId, post.id)))
        .orderBy(desc(summaryJobs.createdAt))
        .limit(1);

      res.json({
        aiSummary: post.aiSummary ?? null,
        aiSummaryAt: post.aiSummaryAt ?? null,
        aiSummaryModel: post.aiSummaryModel ?? null,
        job: latestJob ?? null,
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch post summary" });
    }
  });

  app.post("/api/social-posts/:id/summary", async (req, res) => {
    try {
      const [post] = await db
        .select({ id: socialAccountPosts.id, socialAccountId: socialAccountPosts.socialAccountId })
        .from(socialAccountPosts)
        .where(eq(socialAccountPosts.id, req.params.id));
      if (!post) return res.status(404).json({ error: "Post not found" });

      const disabled = await summaryDisabled("post");
      if (disabled) return res.status(409).json({ error: disabled });
      const queued = await enqueueSummaryJob("post", post.id, post.socialAccountId);
      res.json({ queued });
    } catch (error) {
      res.status(500).json({ error: "Failed to queue post summary" });
    }
  });

  // Fix: the user's correction to one image. Re-runs vision on that image with the correction, rebuilds the
  // post summary (which invalidates the account summary), then pulls durable facts into ai_backend_notes.
  app.post("/api/social-posts/:id/images/:imageIndex/append", async (req, res) => {
    try {
      const imageIndex = Number(req.params.imageIndex);
      const parsed = z.object({ text: z.string().trim().min(1).max(1_000) }).safeParse(req.body);
      if (!Number.isInteger(imageIndex) || !parsed.success) return res.status(400).json({ error: "A fix needs an image index and 1-1000 characters of text" });
      const text = parsed.data.text;

      const [post] = await db
        .select({
          id: socialAccountPosts.id,
          socialAccountId: socialAccountPosts.socialAccountId,
          postType: socialAccountPosts.postType,
          aiSummary: socialAccountPosts.aiSummary,
        })
        .from(socialAccountPosts)
        .where(eq(socialAccountPosts.id, req.params.id));
      if (!post) return res.status(404).json({ error: "Post not found" });

      const disabled = await summaryDisabled("post");
      if (disabled) return res.status(409).json({ error: disabled });
      // A second live job would be dropped by summary_jobs_live_uniq, and the fix's notes step with it.
      const [live] = await db
        .select({ id: summaryJobs.id })
        .from(summaryJobs)
        .where(and(eq(summaryJobs.kind, "post"), eq(summaryJobs.targetId, post.id), inArray(summaryJobs.status, ["pending", "running"])));
      if (live) return res.status(409).json({ error: "This post is already being summarized" });

      // Stories are summarized in one run with no per-image descriptions, so their fixes sit on the summary itself.
      const summary = post.aiSummary as PostAiSummary | null;
      let path = "{appended}";
      if (post.postType === "story") {
        if (!summary) return res.status(409).json({ error: "This story has no summary to fix yet" });
      } else {
        const position = (summary?.images ?? []).findIndex((img) => img.imageIndex === imageIndex);
        if (position < 0) return res.status(409).json({ error: "This image has no description to fix yet" });
        path = `{images,${position},appended}`;
      }
      await db
        .update(socialAccountPosts)
        .set({
          aiSummary: sql`jsonb_set(${socialAccountPosts.aiSummary}, ${path}::text[],
            coalesce(${socialAccountPosts.aiSummary} #> ${path}::text[], '[]'::jsonb) || to_jsonb(${text}::text))`,
        })
        .where(eq(socialAccountPosts.id, post.id));

      const queued = await enqueueSummaryJob("post", post.id, post.socialAccountId, { append: { imageIndex, text } });
      res.json({ queued });
    } catch (error) {
      res.status(500).json({ error: "Failed to queue image fix" });
    }
  });

  // ai_backend_notes: durable facts from fixes, shown on person and account pages. Deleting one marks the
  // account summaries it fed as out of date.
  const notesTables = {
    people: { table: people, accountFilter: (id: string) => eq(socialAccounts.ownerUuid, id) },
    "social-accounts": { table: socialAccounts, accountFilter: (id: string) => eq(socialAccounts.id, id) },
  } as const;
  for (const [route, { table, accountFilter }] of Object.entries(notesTables)) {
    app.get(`/api/${route}/:id/ai-backend-notes`, async (req, res) => {
      try {
        const [row] = await db.select({ notes: table.aiBackendNotes }).from(table).where(eq(table.id, req.params.id));
        if (!row) return res.status(404).json({ error: "Not found" });
        res.json(row.notes as AiBackendNote[]);
      } catch (error) {
        res.status(500).json({ error: "Failed to fetch notes" });
      }
    });

    app.delete(`/api/${route}/:id/ai-backend-notes/:index`, async (req, res) => {
      try {
        const index = Number(req.params.index);
        if (!Number.isInteger(index) || index < 0) return res.status(400).json({ error: "Invalid note index" });
        const [row] = await db
          .update(table)
          .set({ aiBackendNotes: sql`${table.aiBackendNotes} - ${index}::int` })
          .where(eq(table.id, req.params.id))
          .returning({ notes: table.aiBackendNotes });
        if (!row) return res.status(404).json({ error: "Not found" });
        await db
          .update(socialAccounts)
          .set({
            aiSummaryInvalidated: true,
            aiSummaryInvalidatedAt: sql`COALESCE(${socialAccounts.aiSummaryInvalidatedAt}, now())`,
          })
          .where(and(accountFilter(req.params.id), isNotNull(socialAccounts.aiSummary)));
        res.json(row.notes as AiBackendNote[]);
      } catch (error) {
        res.status(500).json({ error: "Failed to delete note" });
      }
    });
  }

  // History content is only sent with ?history=1 (the Summary tab); the overview card just shows the count.
  app.get("/api/social-accounts/:id/summary", async (req, res) => {
    try {
      const [account] = await db
        .select({
          id: socialAccounts.id,
          aiSummary: socialAccounts.aiSummary,
          aiSummaryGeneratedAt: socialAccounts.aiSummaryGeneratedAt,
          aiSummaryInvalidated: socialAccounts.aiSummaryInvalidated,
          aiSummaryInvalidatedAt: socialAccounts.aiSummaryInvalidatedAt,
          aiSummaryModel: socialAccounts.aiSummaryModel,
        })
        .from(socialAccounts)
        .where(eq(socialAccounts.id, req.params.id));
      if (!account) return res.status(404).json({ error: "Social account not found" });

      const historyWhere = eq(historicalAccountSummaries.socialAccountId, account.id);
      const [history, [{ historyCount }], activeJobs, [latestFailedAccountJob]] = await Promise.all([
        req.query.history === "1"
          ? db.select().from(historicalAccountSummaries).where(historyWhere).orderBy(desc(historicalAccountSummaries.replacedAt))
          : Promise.resolve([]),
        db.select({ historyCount: sql<number>`count(*)::int` }).from(historicalAccountSummaries).where(historyWhere),
        db
          .select()
          .from(summaryJobs)
          .where(and(eq(summaryJobs.socialAccountId, account.id), inArray(summaryJobs.status, ["pending", "running"])))
          .orderBy(desc(summaryJobs.createdAt)),
        db
          .select()
          .from(summaryJobs)
          .where(and(eq(summaryJobs.kind, "account"), eq(summaryJobs.targetId, account.id), eq(summaryJobs.status, "failed")))
          .orderBy(desc(summaryJobs.completedAt))
          .limit(1),
      ]);

      const failedSinceLastSummary =
        latestFailedAccountJob &&
        (!account.aiSummaryGeneratedAt ||
          (latestFailedAccountJob.completedAt && latestFailedAccountJob.completedAt > account.aiSummaryGeneratedAt));

      res.json({
        current: account.aiSummary
          ? { content: account.aiSummary, generatedAt: account.aiSummaryGeneratedAt, model: account.aiSummaryModel }
          : null,
        invalidated: account.aiSummaryInvalidated,
        invalidatedAt: account.aiSummaryInvalidatedAt,
        history,
        historyCount,
        activeJobs,
        lastError: activeJobs.length === 0 && failedSinceLastSummary ? latestFailedAccountJob.error : null,
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch account summary" });
    }
  });

  app.post("/api/social-accounts/:id/summary", async (req, res) => {
    try {
      const [account] = await db.select({ id: socialAccounts.id }).from(socialAccounts).where(eq(socialAccounts.id, req.params.id));
      if (!account) return res.status(404).json({ error: "Social account not found" });

      const disabled = await summaryDisabled("account");
      if (disabled) return res.status(409).json({ error: disabled });
      const result = await enqueueAccountSummary(account.id);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: "Failed to queue account summary" });
    }
  });
}
