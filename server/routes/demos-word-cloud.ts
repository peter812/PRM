/**
 * Word cloud demo data: bio text from every visible social account, word counts across
 * every message, and the image
 * summary word counts (server/image-summary-word-cloud.ts), for the
 * client-side word cloud engine (client/src/lib/wordcloud) to render.
 */
import type { Express } from "express";
import { and, gt, isNotNull, sql } from "drizzle-orm";
import { messages, socialAccounts } from "@shared/schema";
import { tokenize } from "@shared/word-tokenize";
import { db } from "../db";
import { getLatestRun, startRun } from "../image-summary-word-cloud";

import { requireAuth } from "../auth";

export function registerRoutes(app: Express) {
  // GET /api/demos/word-cloud/image-summaries — latest counting run's progress plus the last finished word counts
  app.get("/api/demos/word-cloud/image-summaries", requireAuth, async (_req, res) => {
    try {
      res.json(await getLatestRun());
    } catch (error) {
      console.error("Error loading image summary word cloud:", error);
      res.status(500).json({ error: "Failed to load image summary word counts" });
    }
  });

  // POST /api/demos/word-cloud/image-summaries/run — start counting every image summary (no-op while one is running)
  app.post("/api/demos/word-cloud/image-summaries/run", requireAuth, async (_req, res) => {
    try {
      res.json({ id: await startRun() });
    } catch (error) {
      console.error("Error starting image summary word count:", error);
      res.status(500).json({ error: "Failed to start word count" });
    }
  });

  // GET /api/demos/word-cloud/messages — word counts across every message body (top 3000, filler
  // words kept so the page can toggle them without a refetch). Counted here in keyset batches so
  // the browser never receives the raw message text.
  app.get("/api/demos/word-cloud/messages", requireAuth, async (_req, res) => {
    try {
      const counts = new Map<string, number>();
      let lastId = "";
      let count = 0;
      for (;;) {
        const rows = await db
          .select({ id: messages.id, content: messages.content, contentType: messages.contentType })
          .from(messages)
          .where(and(isNotNull(messages.content), gt(messages.id, lastId)))
          .orderBy(messages.id)
          .limit(5000);
        if (!rows.length) break;
        lastId = rows[rows.length - 1].id;
        for (const { content, contentType } of rows) {
          const text = contentType === "html" ? content!.replace(/<[^>]*>/g, " ").replace(/&[a-z#0-9]+;/gi, " ") : content!;
          const clean = text.replace(/\bhttps?:\/\/\S+|\bwww\.\S+/gi, " "); // links aren't words
          if (!clean.trim()) continue;
          count++;
          for (const word of tokenize(clean)) counts.set(word, (counts.get(word) ?? 0) + 1);
        }
      }
      const words = Array.from(counts, ([text, n]) => ({ text, count: n }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 3000);
      res.json({ count, words });
    } catch (error) {
      console.error("Error loading message word cloud data:", error);
      res.status(500).json({ error: "Failed to load message word counts" });
    }
  });

  // GET /api/demos/word-cloud/bios — visible social account bios, non-empty only
  app.get("/api/demos/word-cloud/bios", requireAuth, async (req, res) => {
    try {
      const limit = req.query.limit ? Math.min(Math.max(Number(req.query.limit) || 1000, 1), 2000) : 1000;
      const rows = await db
        .select({ bio: socialAccounts.bio })
        .from(socialAccounts)
        .where(
          sql`${socialAccounts.bio} IS NOT NULL AND ${socialAccounts.bio} != ''`,
        )
        .limit(limit);

      res.json({
        count: rows.length,
        text: rows.map((r) => r.bio).join("\n"),
      });
    } catch (error) {
      console.error("Error loading bio word cloud data:", error);
      res.status(500).json({ error: "Failed to load bios" });
    }
  });
}
