import { eq, sql } from "drizzle-orm";
import type { UnsignedCommit } from "@centrifuge/protocol";
import { centrifugeOutbox } from "@shared/schema";
import { db } from "../db";
import { centrifugeEnabled } from "./config";
import type { DbExec } from "./db-exec";

export type OutboxKind = "observation" | "analysis" | "edit";

export type CommitDraft = Omit<UnsignedCommit, "parentHash" | "authorInstance" | "createdAt"> & {
  /** Local PRM id of the entity. The worker maps it to the Centrifuge id at send time. */
  localEntityId: string;
  /** For edits only: the parent the user saw. */
  expectedParentHash?: string | null;
};

/**
 * Inserts one outbox row inside the caller's transaction. `commit` has no parentHash, authorInstance or createdAt yet:
 * sub-plan 19's push worker fills those and signs at send time. No-op (returns null) when Centrifuge is disabled.
 */
export async function enqueueCommit(
  tx: DbExec,
  draft: CommitDraft,
  kind: OutboxKind,
): Promise<string | null> {
  if (!centrifugeEnabled()) return null;

  const [row] = await tx
    .insert(centrifugeOutbox)
    .values({
      kind,
      localEntityId: draft.localEntityId,
      commit: draft,
      status: "pending",
    })
    .returning({ id: centrifugeOutbox.id });

  return row ? String(row.id) : null;
}

export async function outboxSize(): Promise<{ pending: number; failed: number }> {
  const rows = await db
    .select({
      status: centrifugeOutbox.status,
      count: sql<number>`count(*)::int`,
    })
    .from(centrifugeOutbox)
    .where(sql`${centrifugeOutbox.status} IN ('pending', 'failed')`)
    .groupBy(centrifugeOutbox.status);

  let pending = 0;
  let failed = 0;
  for (const r of rows) {
    if (r.status === "pending") pending = r.count;
    else if (r.status === "failed") failed = r.count;
  }
  return { pending, failed };
}
