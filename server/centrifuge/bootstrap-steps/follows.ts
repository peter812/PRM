// Bootstrap step 6: every stored follower and following list. Step 2 sends only the follower changes history
// rows record, and most edges (imports, story viewers) have none, so the lists themselves go here. Runs after
// step 2, so the accounts already exist. Centrifuge keeps edges newest-wins by observedAt, so each edge is
// dated when PRM first saw it, and an edge sent from both of its accounts is stored once.
import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, or, sql } from "drizzle-orm";
import { socialAccounts, socialFollows } from "@shared/schema";
import { db } from "../../db";
import { enqueueFollowBatch } from "../account-commits";
import { outboxSize } from "../outbox";
import { getState, setState } from "../state";
import { drainOutbox, OUTBOX_HIGH_WATER } from "./accounts";
import { BOOTSTRAP_KEYS, type StepContext, type StepResult } from "./types";

const SOURCE = "bootstrap";
const PAGE = 100;

const hasEdges = or(
  sql`EXISTS (SELECT 1 FROM ${socialFollows} WHERE ${socialFollows.followerId} = ${socialAccounts.id})`,
  sql`EXISTS (SELECT 1 FROM ${socialFollows} WHERE ${socialFollows.followedId} = ${socialAccounts.id})`,
);

/** One account's lists, one follow_batch per UTC day its edges were first seen (dated at that day's earliest). */
async function enqueueAccountFollows(localId: string): Promise<number> {
  return db.transaction(async (tx) => {
    const followers = await tx
      .select({ id: socialFollows.followerId, at: socialFollows.detectedAt })
      .from(socialFollows)
      .where(eq(socialFollows.followedId, localId));
    const following = await tx
      .select({ id: socialFollows.followedId, at: socialFollows.detectedAt })
      .from(socialFollows)
      .where(eq(socialFollows.followerId, localId));
    const days = new Map<string, { at: Date; followers: string[]; following: string[] }>();
    const add = (list: "followers" | "following", e: { id: string; at: Date }) => {
      const key = e.at.toISOString().slice(0, 10);
      const day = days.get(key) ?? { at: e.at, followers: [], following: [] };
      if (e.at < day.at) day.at = e.at;
      day[list].push(e.id);
      days.set(key, day);
    };
    for (const e of followers) add("followers", e);
    for (const e of following) add("following", e);

    for (const key of [...days.keys()].sort()) {
      const day = days.get(key)!;
      await enqueueFollowBatch(tx, {
        localId,
        followerIdsAdded: day.followers,
        followerIdsRemoved: [],
        followingIdsAdded: day.following,
        followingIdsRemoved: [],
        source: SOURCE,
        observedAt: day.at,
        batchId: randomUUID(),
      });
    }
    await setState(BOOTSTRAP_KEYS.step6Cursor, localId, tx);
    return days.size;
  });
}

export async function runFollowsStep(ctx: StepContext): Promise<StepResult> {
  const result: StepResult = { step: 6, done: 0, skipped: 0, failed: 0, notes: [] };
  const shouldStop = ctx.shouldStop ?? (() => false);
  let cursor = (await getState(BOOTSTRAP_KEYS.step6Cursor)) ?? "";
  const count = async (upTo?: string) =>
    (
      await db
        .select({ n: sql<number>`count(*)::int` })
        .from(socialAccounts)
        .where(and(hasEdges, upTo ? sql`${socialAccounts.id} <= ${upTo}` : undefined))
    )[0].n;
  const total = await count();
  let seen = cursor ? await count(cursor) : 0;
  if (cursor) result.notes.push(`resumed after ${seen} accounts`);
  await ctx.onProgress(seen, total);
  let batches = 0;

  for (;;) {
    const page = await db
      .select({ id: socialAccounts.id })
      .from(socialAccounts)
      .where(and(hasEdges, cursor ? gt(socialAccounts.id, cursor) : undefined))
      .orderBy(asc(socialAccounts.id))
      .limit(PAGE);
    if (page.length === 0) break;

    for (const { id } of page) {
      if (shouldStop()) {
        result.stopped = true;
        await ctx.onProgress(seen, total);
        ctx.log(`[bootstrap] step 6: stopped after ${seen}/${total} accounts`);
        return result;
      }
      try {
        batches += await enqueueAccountFollows(id);
        result.done += 1;
      } catch (err) {
        result.failed += 1;
        ctx.log(`[bootstrap] step 6: ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
        await setState(BOOTSTRAP_KEYS.step6Cursor, id);
      }
      cursor = id;
      seen += 1;
      if ((await outboxSize()).pending >= OUTBOX_HIGH_WATER) await drainOutbox(shouldStop);
      if (seen % 50 === 0) await ctx.onProgress(seen, total);
    }
  }

  await drainOutbox(shouldStop);
  await setState(BOOTSTRAP_KEYS.step6Done, new Date().toISOString());
  result.notes.push(`${batches} follow batches`);
  ctx.log(`[bootstrap] step 6: ${result.done} accounts, ${batches} follow batches, ${result.failed} failed`);
  return result;
}
