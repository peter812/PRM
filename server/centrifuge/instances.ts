// Nicknames of the other PRMs, for the history "blame" chip. History rows keep the author's
// instance uuid for good; the nickname lives here and follows renames in Centrifuge, learned from
// pulled commits (Centrifuge fills authorNickname live), the `instance` SSE event, and a lookup
// of every known uuid when the pull worker starts (renames made while this PRM was offline).
import type { z } from "zod";
import { instanceLookupResponseSchema, uuidSchema, type InstanceLookupResponse, type InstanceNickname } from "@centrifuge/protocol";
import { sql } from "drizzle-orm";
import { centrifugeInstances } from "@shared/schema";
import { db } from "../db";
import type { DbExec } from "./db-exec";
import { cfRequest } from "./transport";

const LOOKUP_BATCH = 500;

/** Saves uuid → nickname pairs; skips server-signed authors ("centrifuge") and rows that already match. */
export async function rememberNicknames(
  pairs: Iterable<{ uuid: string | null | undefined; nickname: string | null | undefined }>,
  exec: DbExec = db,
): Promise<void> {
  const byUuid = new Map<string, string>();
  for (const p of Array.from(pairs)) {
    if (p.uuid && p.nickname && uuidSchema.safeParse(p.uuid).success) byUuid.set(p.uuid, p.nickname);
  }
  if (byUuid.size === 0) return;
  await exec
    .insert(centrifugeInstances)
    .values(Array.from(byUuid, ([uuid, nickname]) => ({ uuid, nickname, updatedAt: new Date() })))
    .onConflictDoUpdate({
      target: centrifugeInstances.uuid,
      set: { nickname: sql`excluded.nickname`, updatedAt: sql`excluded.updated_at` },
      setWhere: sql`${centrifugeInstances.nickname} IS DISTINCT FROM excluded.nickname`,
    });
}

/** The `instance` SSE event payload: an instance was added or renamed. */
export async function onInstanceEvent(data: string): Promise<void> {
  let parsed: Partial<InstanceNickname>;
  try {
    parsed = JSON.parse(data);
  } catch {
    return;
  }
  await rememberNicknames([{ uuid: parsed.uuid, nickname: parsed.nickname }]);
}

/**
 * Refreshes every known nickname from Centrifuge. The first run also seeds the table from the
 * authors already in history, so entries pulled before this table existed get a live name too.
 */
export async function refreshInstanceNicknames(): Promise<void> {
  await db.execute(sql`
    INSERT INTO centrifuge_instances (uuid, nickname)
    SELECT DISTINCT ON (author_instance) author_instance, author_nickname
    FROM social_account_history
    WHERE author_instance IS NOT NULL AND author_nickname IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM centrifuge_instances)
    ORDER BY author_instance, detected_at DESC
    ON CONFLICT DO NOTHING
  `);
  const known = await db.select({ uuid: centrifugeInstances.uuid }).from(centrifugeInstances);
  const uuids = known.map((r) => r.uuid).filter((u) => uuidSchema.safeParse(u).success);
  for (let i = 0; i < uuids.length; i += LOOKUP_BATCH) {
    const res = await cfRequest<InstanceLookupResponse>("POST", "/v1/instances/lookup", {
      body: { uuids: uuids.slice(i, i + LOOKUP_BATCH) },
      schema: instanceLookupResponseSchema as unknown as z.ZodType<InstanceLookupResponse>,
    });
    await rememberNicknames(res.instances);
  }
}
