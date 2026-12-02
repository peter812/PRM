// The database side of building account commits. The choke point (social-account-history.ts)
// and the writers found in the audit call these. Everything is a no-op when Centrifuge is off.
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { Op } from "@centrifuge/protocol";
import { centrifugeOutbox, socialAccounts, type SocialAccount } from "@shared/schema";
import {
  accountCreateDraft,
  accountSetDraft,
  followBatchDraft,
  sentNotesUpsertOp,
  setFieldNames,
  stubCreateDraft,
  type StoredDraft,
} from "./commit-builder";
import { centrifugeEnabled } from "./config";
import type { DbExec } from "./db-exec";
import { typeIdToSlug } from "./fields-map";
import { enqueueCommit } from "./outbox";
import { getSendPolicy, sendPolicyAllowsStubs } from "./policies";
import { mayPushAccount } from "./share";

const CHUNK = 500;

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

async function loadAccount(tx: DbExec, localId: string): Promise<SocialAccount | null> {
  const [row] = await tx.select().from(socialAccounts).where(eq(socialAccounts.id, localId)).limit(1);
  return row ?? null;
}

/** Local ids (of `ids`) that already have a create commit queued (anything but failed). */
async function idsWithQueuedCreate(tx: DbExec, ids: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (const batch of chunks(ids)) {
    const rows = await tx
      .select({ id: centrifugeOutbox.localEntityId })
      .from(centrifugeOutbox)
      .where(
        and(
          inArray(centrifugeOutbox.localEntityId, batch),
          sql`${centrifugeOutbox.commit}->>'entityType' = 'social_account'`,
          sql`${centrifugeOutbox.commit}->>'isCreate' = 'true'`,
          ne(centrifugeOutbox.status, "failed"),
        ),
      );
    for (const r of rows) found.add(r.id);
  }
  return found;
}

/** B9: remember when PRM's value of each pushed field was observed. */
async function markObserved(tx: DbExec, localId: string, draft: StoredDraft): Promise<void> {
  const fields = setFieldNames(draft);
  if (fields.length === 0) return;
  const patch = Object.fromEntries(fields.map((f) => [f, draft.observedAt]));
  await tx
    .update(socialAccounts)
    .set({ cfFieldObservedAt: sql`${socialAccounts.cfFieldObservedAt} || ${JSON.stringify(patch)}::jsonb` })
    .where(eq(socialAccounts.id, localId));
}

function canCreate(row: SocialAccount): boolean {
  return typeIdToSlug(row.typeId) !== null && !!(row.username || row.instagramUserId);
}

/**
 * Like ensureAccountCreated, but says whether this call enqueued the create
 * ("created"), the account already exists or is queued ("exists"), or it may not be pushed (false).
 * `initial` overrides fields of the current row in the create (bootstrap creates from the oldest known state);
 * `batchId` puts the create in that history row's batch.
 */
export async function ensureAccountCreatedDetailed(
  tx: DbExec,
  localId: string,
  source: string,
  observedAt: Date,
  opts: { historyId?: string; initial?: Partial<SocialAccount>; batchId?: string } = {},
): Promise<"created" | "exists" | false> {
  const { historyId, initial, batchId } = opts;
  if (!centrifugeEnabled()) return false;
  if (!(await mayPushAccount(localId, tx))) return false;
  const current = await loadAccount(tx, localId);
  if (!current) return false;
  const row = initial ? { ...current, ...initial } : current;
  if (row.centrifugeId) return "exists";
  if ((await idsWithQueuedCreate(tx, [localId])).has(localId)) return "exists";
  // DECISION: an account with no protocol type or no identity can't satisfy the create rule, so it isn't pushed.
  if (!canCreate(row)) return false;
  const draft: StoredDraft = {
    ...accountCreateDraft({ localId, row, source, observedAt }),
    ...(historyId ? { historyId } : {}),
    ...(batchId ? { batchId } : {}),
  };
  await enqueueCommit(tx, draft, "observation");
  await markObserved(tx, localId, draft);
  return "created";
}

/** Ensures the account exists on Centrifuge (or is queued to). Returns false (and enqueues nothing) when it may not be pushed. */
export async function ensureAccountCreated(
  tx: DbExec,
  localId: string,
  source: string,
  observedAt: Date,
): Promise<boolean> {
  return (await ensureAccountCreatedDetailed(tx, localId, source, observedAt)) !== false;
}

/** Batched ensureStubCreated. Stubs are allowed in every share mode and every send policy but "none"; merged/banned/parked never. */
export async function ensureStubsCreated(tx: DbExec, localIds: string[], observedAt: Date): Promise<void> {
  if (!centrifugeEnabled() || localIds.length === 0) return;
  if (!sendPolicyAllowsStubs(await getSendPolicy(tx))) return;
  const unique = [...new Set(localIds)];
  const queued = await idsWithQueuedCreate(tx, unique);
  for (const batch of chunks(unique.filter((id) => !queued.has(id)))) {
    const rows = await tx.select().from(socialAccounts).where(inArray(socialAccounts.id, batch));
    for (const row of rows) {
      if (row.centrifugeId) continue;
      if (row.mergedInto || row.bannedAt || row.pendingTypeName) continue;
      if (!canCreate(row)) continue;
      await enqueueCommit(
        tx,
        stubCreateDraft({
          localId: row.id,
          typeId: row.typeId!,
          username: row.username || null,
          platformUserId: row.instagramUserId ?? null,
          observedAt,
        }),
        "observation",
      );
    }
  }
}

/** Ensures a neighbour account exists as a stub (stubCreateDraft). */
export async function ensureStubCreated(tx: DbExec, localId: string, observedAt: Date): Promise<void> {
  await ensureStubsCreated(tx, [localId], observedAt);
}

export async function enqueueAccountChanges(
  tx: DbExec,
  p: {
    localId: string;
    before: Partial<SocialAccount>;
    after: Partial<SocialAccount>;
    extraOps?: Op[];
    source: string;
    observedAt: Date;
    batchId?: string;
    historyId?: string;
  },
): Promise<void> {
  if (!centrifugeEnabled()) return;
  const created = await ensureAccountCreatedDetailed(tx, p.localId, p.source, p.observedAt, {
    historyId: p.historyId,
    batchId: p.batchId,
  });
  if (created === false) return;

  // A create just queued carries the row as it is now. Some callers write the row after the
  // journal entry, so compare `after` against that row rather than dropping the set outright.
  const row = created === "created" ? await loadAccount(tx, p.localId) : null;
  const set = accountSetDraft(row ? { ...p, before: row } : p);
  const ops: Op[] = [...(set?.ops ?? []), ...(p.extraOps ?? [])];
  if (ops.length === 0) return;

  const draft: StoredDraft = {
    entityType: "social_account",
    entityId: p.localId,
    localEntityId: p.localId,
    source: p.source,
    observedAt: p.observedAt.toISOString(),
    ...(p.batchId ? { batchId: p.batchId } : {}),
    ...(p.historyId ? { historyId: p.historyId } : {}),
    ops,
  };
  await enqueueCommit(tx, draft, "observation");
  await markObserved(tx, p.localId, draft);
}

/** Maps local account ids to Centrifuge ids in one query per chunk. */
async function cfIdsFor(tx: DbExec, localIds: string[]): Promise<string[]> {
  const map = new Map<string, string>();
  for (const batch of chunks([...new Set(localIds)])) {
    const rows = await tx
      .select({ id: socialAccounts.id, centrifugeId: socialAccounts.centrifugeId })
      .from(socialAccounts)
      .where(inArray(socialAccounts.id, batch));
    for (const r of rows) map.set(r.id, r.centrifugeId ?? r.id);
  }
  return localIds.map((id) => map.get(id) ?? id);
}

export async function enqueueFollowBatch(
  tx: DbExec,
  p: {
    localId: string;
    followerIdsAdded: string[];
    followerIdsRemoved: string[];
    followingIdsAdded: string[];
    followingIdsRemoved: string[];
    source: string;
    observedAt: Date;
    batchId: string;
  },
): Promise<void> {
  if (!centrifugeEnabled()) return;
  const total =
    p.followerIdsAdded.length + p.followerIdsRemoved.length + p.followingIdsAdded.length + p.followingIdsRemoved.length;
  if (total === 0) return;
  if (!(await ensureAccountCreated(tx, p.localId, p.source, p.observedAt))) return;

  // Stub creates go into the outbox before the batch, so they are sent first. Removed ids too: a bootstrap
  // replaying old history can remove an account no earlier batch named.
  await ensureStubsCreated(
    tx,
    [...p.followerIdsAdded, ...p.followingIdsAdded, ...p.followerIdsRemoved, ...p.followingIdsRemoved],
    p.observedAt,
  );

  const [self] = await cfIdsFor(tx, [p.localId]);
  const draft = followBatchDraft({
    localAccountId: p.localId,
    cfAccountId: self,
    followersAdded: await cfIdsFor(tx, p.followerIdsAdded),
    followersRemoved: await cfIdsFor(tx, p.followerIdsRemoved),
    followingAdded: await cfIdsFor(tx, p.followingIdsAdded),
    followingRemoved: await cfIdsFor(tx, p.followingIdsRemoved),
    source: p.source,
    observedAt: p.observedAt,
    batchId: p.batchId,
  });
  if (draft) await enqueueCommit(tx, draft, "observation");
}

/** Create commit (if needed) + one set commit with every shared field + sent notes. */
export async function enqueueFullAccount(
  tx: DbExec,
  localId: string,
  source = "prm-compute",
  observedAt: Date = new Date(),
): Promise<void> {
  if (!centrifugeEnabled()) return;
  const now = observedAt;
  const created = await ensureAccountCreatedDetailed(tx, localId, source, now);
  if (created === false) return;
  const row = await loadAccount(tx, localId);
  if (!row) return;

  const ops: Op[] = [];
  if (created !== "created") {
    // `from` is unknown here (there is no history to replay), so every field is sent from null.
    const set = accountSetDraft({ localId, before: {}, after: row, source, observedAt: now });
    if (set) ops.push(...set.ops.filter((o) => o.op !== "set" || o.to !== null));
  }
  if (row.sentNotes?.length) ops.push(sentNotesUpsertOp(row.sentNotes));
  // DECISION: the current image is not re-sent here. PRM doesn't keep the original's mime and
  // size, which the media op needs; the next image change sends it, and bootstrap (sub-plan 26)
  // uploads the old pictures.
  if (ops.length === 0) return;

  const draft: StoredDraft = {
    entityType: "social_account",
    entityId: localId,
    localEntityId: localId,
    source,
    observedAt: now.toISOString(),
    ops,
  };
  await enqueueCommit(tx, draft, "observation");
  await markObserved(tx, localId, draft);
}
