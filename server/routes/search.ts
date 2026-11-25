import type { Express } from "express";
import { z } from "zod";
import { SEARCH_ROWS, SEARCH_SOURCES, type SearchSource } from "@shared/search";
import { fullSearch } from "../search";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();

const querySchema = z.object({
  q: z.string().trim().min(1),
  /** Comma-separated SEARCH_SOURCES; omitted means all. */
  include: z.string().optional(),
  from: date,
  to: date,
  account: z.string().optional(),
  semantic: z.enum(["true", "false"]).optional(),
  row: z.enum(SEARCH_ROWS).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export function registerRoutes(app: Express) {
  // Full search page: keyword rows, plus semantic hits when asked for.
  app.get("/api/search/full", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Not authenticated" });
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid query" });
    const { q, include, from, to, account, semantic, row, offset } = parsed.data;
    const sources = include === undefined
      ? SEARCH_SOURCES
      : include.split(",").filter((s): s is SearchSource => (SEARCH_SOURCES as readonly string[]).includes(s));
    try {
      res.json(await fullSearch({
        q,
        include: new Set(sources),
        from,
        to,
        accountId: account || undefined,
        semantic: semantic === "true",
        row,
        offset: offset ?? 0,
      }));
    } catch (error: any) {
      console.error("Full search failed:", error);
      res.status(500).json({ error: error.message ?? "Search failed" });
    }
  });
}
