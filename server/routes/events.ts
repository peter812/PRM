// Events route module - events.ts
//
// Read access plus seen/acknowledged marking for the events table. There is
// deliberately no delete: events are history. Producers live in ../events.ts;
// the AI-agent side is future work.
import type { Express } from "express";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { EVENT_CATEGORIES, EVENT_SEVERITIES, events, socialAccountPosts, socialAccounts, type Event } from "@shared/schema";
import { db } from "../db";
import { requireAuth } from "../auth";
import { logEntry } from "../events";
import { ackAlert } from "../centrifuge/alerts";
import { CF_EVENT_TYPES } from "../centrifuge/cf-events";

const MARKS = { seen: "seenAt", acknowledged: "acknowledgedAt" } as const;

export function registerRoutes(app: Express) {
  // GET /api/events?category=social&severity=warning,critical&limit=&offset=
  // Newest top-level events matching the filters (paged), followed by their
  // sub-events; the client nests those under parentEventId. X-Total-Count and
  // X-Unseen-Count give the filtered top-level totals for paging.
  app.get("/api/events", requireAuth, async (req, res) => {
    try {
      const rawLimit = typeof req.query.limit === "string" ? parseInt(req.query.limit, 10) : NaN;
      const rawOffset = typeof req.query.offset === "string" ? parseInt(req.query.offset, 10) : NaN;
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 5000) : 200;
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
      const categories = listParam(req.query.category, EVENT_CATEGORIES);
      const severities = listParam(req.query.severity, EVENT_SEVERITIES);

      const where = and(
        isNull(events.parentEventId),
        categories ? inArray(events.category, categories) : undefined,
        severities ? inArray(events.severity, severities) : undefined,
      );
      const [parents, [counts]] = await Promise.all([
        db.select().from(events).where(where).orderBy(desc(events.createdAt)).limit(limit).offset(offset),
        db
          .select({
            total: sql<number>`count(*)::int`,
            unseen: sql<number>`count(*) filter (where ${events.seenAt} is null)::int`,
          })
          .from(events)
          .where(where),
      ]);
      const children = parents.length
        ? await db
            .select()
            .from(events)
            .where(inArray(events.parentEventId, parents.map((e) => e.id)))
            .orderBy(desc(events.createdAt))
        : [];
      // Totals for the whole filtered set (top-level only) ride in headers so the body stays an array.
      res.set({ "X-Total-Count": String(counts.total), "X-Unseen-Count": String(counts.unseen) });
      res.json([...parents, ...children]);
    } catch (error) {
      console.error("Error fetching events:", error);
      res.status(500).json({ error: "Failed to fetch events" });
    }
  });

  // GET /api/events/:id — one event for the details panel, with its sub-events,
  // parent, the usernames of the accounts it names and the posts it refers to.
  app.get("/api/events/:id", requireAuth, async (req, res) => {
    try {
      const [event] = await db.select().from(events).where(eq(events.id, req.params.id));
      if (!event) return res.status(404).json({ error: "Event not found" });
      const subEvents = await db
        .select()
        .from(events)
        .where(eq(events.parentEventId, event.id))
        .orderBy(desc(events.createdAt));
      const [parent] = event.parentEventId
        ? await db.select().from(events).where(eq(events.id, event.parentEventId))
        : [];

      const accounts = event.socialAccountIds.length
        ? await db
            .select({ id: socialAccounts.id, username: socialAccounts.username })
            .from(socialAccounts)
            .where(inArray(socialAccounts.id, event.socialAccountIds))
        : [];

      const postIds = [...new Set([event, ...subEvents].flatMap(referencedPostIds))];
      const postRows = postIds.length
        ? await db
            .select({
              id: socialAccountPosts.id,
              socialAccountId: socialAccountPosts.socialAccountId,
              postType: socialAccountPosts.postType,
              content: socialAccountPosts.content,
              isDeleted: socialAccountPosts.isDeleted,
            })
            .from(socialAccountPosts)
            .where(inArray(socialAccountPosts.id, postIds))
        : [];
      const posts = postRows.map(({ content, ...p }) => ({ ...p, image: firstImage(content) }));

      res.json({ event, subEvents, parent: parent ?? null, accounts, posts });
    } catch (error) {
      console.error("Error fetching event:", error);
      res.status(500).json({ error: "Failed to fetch event" });
    }
  });

  // PATCH /api/events/:id/seen | /acknowledged — first mark wins; later calls are no-ops
  app.patch("/api/events/:id/:mark", requireAuth, async (req, res) => {
    const field = MARKS[req.params.mark as keyof typeof MARKS];
    if (!field) return res.status(404).json({ error: "Unknown mark" });
    try {
      const entry = JSON.stringify([logEntry(req.params.mark)]);
      const [row] = await db
        .update(events)
        .set({
          [field]: sql`now()`,
          updatedAt: sql`now()`,
          log: sql`${events.log} || ${entry}::jsonb`,
        })
        .where(sql`${events.id} = ${req.params.id} AND ${events[field]} IS NULL`)
        .returning();
      if (row) {
        if (req.params.mark === "acknowledged" && row.type === CF_EVENT_TYPES.alert) {
          const first = row.log?.[0] as { alertId?: string; data?: { alertId?: string } } | undefined;
          const alertId = first?.alertId ?? first?.data?.alertId;
          if (alertId) {
            void ackAlert(alertId).catch((err) => {
              console.error(`[Centrifuge] Failed to ack alert ${alertId}:`, err);
            });
          }
        }
        return res.json(row);
      }
      const [existing] = await db.select().from(events).where(eq(events.id, req.params.id));
      if (!existing) return res.status(404).json({ error: "Event not found" });
      res.json(existing);
    } catch (error) {
      console.error("Error marking event:", error);
      res.status(500).json({ error: "Failed to mark event" });
    }
  });
}

/** A comma list query param narrowed to the allowed values; undefined means no filter. */
function listParam<T extends string>(raw: unknown, allowed: readonly T[]): T[] | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  const picked = raw.split(",").filter((v): v is T => (allowed as readonly string[]).includes(v));
  return picked.length ? picked : undefined;
}

/** Post ids an event's creation data names: `postId` for one post, `postIds` for a parent. */
function referencedPostIds(e: Event): string[] {
  const data = e.log[0]?.data as { postId?: unknown; postIds?: unknown } | undefined;
  const ids = [data?.postId, ...(Array.isArray(data?.postIds) ? data.postIds : [])];
  return ids.filter((id): id is string => typeof id === "string");
}

/** A post's `content` is a JSON array of image URLs; the first is its thumbnail. */
function firstImage(content: string | null): string | null {
  if (!content) return null;
  try {
    const urls = JSON.parse(content);
    return Array.isArray(urls) && typeof urls[0] === "string" ? urls[0] : null;
  } catch {
    return null;
  }
}
