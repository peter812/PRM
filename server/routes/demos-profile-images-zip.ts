/**
 * Profile images zip demo: a random sample of public social accounts' stored
 * profile images, packed into one zip for download.
 */
import type { Express } from "express";
import AdmZip from "adm-zip";
import { sql } from "drizzle-orm";
import { db } from "../db";
import { requireAuth } from "../auth";
import { fetchImageBuffer } from "../prm-s3";

const MAX_COUNT = 500;
const FETCH_CONCURRENCY = 8;

// Public = known not private; accounts never checked (null) are left out.
const PUBLIC_WITH_IMAGE = sql`is_private = false AND image_url IS NOT NULL AND image_url <> ''`;

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

export function registerRoutes(app: Express) {
  // GET /api/demos/profile-images-zip/count — how many public accounts have a profile image
  app.get("/api/demos/profile-images-zip/count", requireAuth, async (_req, res) => {
    try {
      const r = await db.execute<{ count: number }>(sql`SELECT COUNT(*)::int AS count FROM social_accounts WHERE ${PUBLIC_WITH_IMAGE}`);
      res.json({ count: r.rows[0]?.count ?? 0, max: MAX_COUNT });
    } catch (error) {
      console.error("Error counting public profile images:", error);
      res.status(500).json({ error: "Failed to count profile images" });
    }
  });

  // GET /api/demos/profile-images-zip?count=N — zip of N random public profile images
  app.get("/api/demos/profile-images-zip", requireAuth, async (req, res) => {
    const count = Math.floor(Number(req.query.count));
    if (!Number.isFinite(count) || count < 1 || count > MAX_COUNT) {
      return res.status(400).json({ error: `count must be between 1 and ${MAX_COUNT}` });
    }
    try {
      const { rows } = await db.execute<{ username: string; imageUrl: string }>(sql`
        SELECT username, image_url AS "imageUrl" FROM social_accounts
        WHERE ${PUBLIC_WITH_IMAGE}
        ORDER BY random() LIMIT ${count}
      `);

      const zip = new AdmZip();
      const used = new Set<string>();
      let failed = 0;
      let next = 0;
      const worker = async () => {
        while (next < rows.length) {
          const row = rows[next++];
          try {
            const { buffer, mimeType } = await fetchImageBuffer(row.imageUrl);
            const base = row.username.replace(/[^\w.-]/g, "_") || "account";
            let name = `${base}.${EXT[mimeType] ?? "jpg"}`;
            for (let n = 2; used.has(name); n++) name = `${base}-${n}.${EXT[mimeType] ?? "jpg"}`;
            used.add(name);
            zip.addFile(name, buffer);
          } catch {
            failed++;
          }
        }
      };
      await Promise.all(Array.from({ length: FETCH_CONCURRENCY }, worker));

      const body = zip.toBuffer();
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="profile-images-${used.size}.zip"`);
      res.setHeader("X-Images-Added", String(used.size));
      res.setHeader("X-Images-Failed", String(failed));
      res.setHeader("Access-Control-Expose-Headers", "X-Images-Added, X-Images-Failed");
      res.send(body);
    } catch (error) {
      console.error("Error building profile images zip:", error);
      res.status(500).json({ error: "Failed to build profile images zip" });
    }
  });
}
