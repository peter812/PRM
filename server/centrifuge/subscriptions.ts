import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  accountSnapshotSchema,
  highlightsResponseSchema,
  postsPageResponseSchema,
  subscribeResponseSchema,
  type AccountSnapshot,
  type HighlightsResponse,
  type PostsPageResponse,
  type SubscribeResponse,
} from "@centrifuge/protocol";
import { centrifugeBlocklist, socialAccounts } from "@shared/schema";
import { db } from "../db";
import { applySnapshot } from "./apply-snapshot";
import { isBlocked } from "./blocklist";
import { centrifugeEnabled } from "./config";
import { cfAccountId } from "./ids";
import { applyHighlightSnapshots, applyPostSnapshots } from "./posts-apply";
import { shareModeAllows } from "./share";
import { STATE_KEYS, getState } from "./state";
import { cfRequest } from "./transport";
import { visibleAccount } from "./visible";

const SUB_BATCH = 200;

export async function subscribeAccounts(localIds: string[]): Promise<void> {
  if (!centrifugeEnabled() || localIds.length === 0) return;

  const uniqueIds = [...new Set(localIds)];
  const pullMode = await getState(STATE_KEYS.pullMode);

  if (pullMode !== "all") {
    const cfIds = await Promise.all(uniqueIds.map((id) => cfAccountId(id)));
    for (let i = 0; i < cfIds.length; i += SUB_BATCH) {
      const batch = cfIds.slice(i, i + SUB_BATCH);
      const res = await cfRequest<SubscribeResponse>("POST", "/v1/subscriptions", {
        body: { accountIds: batch },
        schema: subscribeResponseSchema as unknown as z.ZodType<SubscribeResponse>,
      });
      for (const snap of res.snapshots) {
        await db.transaction((tx) => applySnapshot(tx, snap));
      }
    }
  }

  for (let i = 0; i < uniqueIds.length; i += SUB_BATCH) {
    const batch = uniqueIds.slice(i, i + SUB_BATCH);
    await db
      .update(socialAccounts)
      .set({ centrifugeSubscribed: true })
      .where(inArray(socialAccounts.id, batch));
  }
}

export async function unsubscribeCentrifugeIds(cfIds: string[]): Promise<void> {
  if (!centrifugeEnabled() || cfIds.length === 0) return;
  const uniqueCfIds = [...new Set(cfIds)];
  const okSchema = z.object({ ok: z.boolean() }).passthrough();
  for (let i = 0; i < uniqueCfIds.length; i += SUB_BATCH) {
    const batch = uniqueCfIds.slice(i, i + SUB_BATCH);
    await cfRequest("DELETE", "/v1/subscriptions", {
      body: { accountIds: batch },
      schema: okSchema,
    });
  }
}

export async function unsubscribeAccounts(localIds: string[]): Promise<void> {
  if (!centrifugeEnabled() || localIds.length === 0) return;
  const uniqueIds = [...new Set(localIds)];
  const cfIds = await Promise.all(uniqueIds.map((id) => cfAccountId(id)));
  await unsubscribeCentrifugeIds(cfIds);

  for (let i = 0; i < uniqueIds.length; i += SUB_BATCH) {
    const batch = uniqueIds.slice(i, i + SUB_BATCH);
    await db
      .update(socialAccounts)
      .set({ centrifugeSubscribed: false })
      .where(inArray(socialAccounts.id, batch));
  }
}

/**
 * "Track locally" (PLAN §6.2): subscribe to a Centrifuge account PRM doesn't hold and copy it over.
 * Returns the local id.
 */
export async function trackLocally(centrifugeId: string): Promise<string> {
  if (!centrifugeEnabled()) return "";

  const blocked = await isBlocked(centrifugeId);
  if (blocked === "deleted") {
    await db
      .delete(centrifugeBlocklist)
      .where(
        and(
          eq(centrifugeBlocklist.centrifugeId, centrifugeId),
          eq(centrifugeBlocklist.reason, "deleted"),
        ),
      );
  }

  const subRes = await cfRequest<SubscribeResponse>("POST", "/v1/subscriptions", {
    body: { accountIds: [centrifugeId] },
    schema: subscribeResponseSchema as unknown as z.ZodType<SubscribeResponse>,
  });

  let snap = subRes.snapshots[0];
  if (!snap) {
    snap = await cfRequest<AccountSnapshot>(
      "GET",
      `/v1/accounts/${encodeURIComponent(centrifugeId)}`,
      { schema: accountSnapshotSchema as unknown as z.ZodType<AccountSnapshot> },
    );
  }

  const localId = await db.transaction((tx) => applySnapshot(tx, snap));
  await db
    .update(socialAccounts)
    .set({ centrifugeSubscribed: true })
    .where(eq(socialAccounts.id, localId));

  // Backfill posts (all pages, kind unset).
  let cursor: string | undefined;
  do {
    const page = await cfRequest<PostsPageResponse>(
      "GET",
      `/v1/accounts/${encodeURIComponent(centrifugeId)}/posts`,
      {
        query: cursor ? { cursor } : undefined,
        schema: postsPageResponseSchema as unknown as z.ZodType<PostsPageResponse>,
      },
    );
    await db.transaction((tx) => applyPostSnapshots(tx, page, localId));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);

  // Backfill highlights.
  const highlights = await cfRequest<HighlightsResponse>(
    "GET",
    `/v1/accounts/${encodeURIComponent(centrifugeId)}/highlights`,
    { schema: highlightsResponseSchema as unknown as z.ZodType<HighlightsResponse> },
  );
  await db.transaction((tx) => applyHighlightSnapshots(tx, highlights, localId));

  return localId;
}

/**
 * Every 10 minutes and once on start: subscribe local accounts with centrifuge_subscribed = false
 * that are visible and have a centrifuge_id or are pushable. Batches of 200.
 */
export async function autoSubscribeSweep(): Promise<number> {
  if (!centrifugeEnabled()) return 0;

  const shareMode = await getState(STATE_KEYS.shareMode);
  const candidates = await db
    .select({
      id: socialAccounts.id,
      centrifugeId: socialAccounts.centrifugeId,
      isPrivate: socialAccounts.isPrivate,
      shareToCentrifuge: socialAccounts.shareToCentrifuge,
    })
    .from(socialAccounts)
    .where(and(eq(socialAccounts.centrifugeSubscribed, false), visibleAccount));

  const toSubscribe = candidates
    .filter((row) => row.centrifugeId !== null || shareModeAllows(shareMode, row))
    .map((row) => row.id);

  if (toSubscribe.length === 0) return 0;

  for (let i = 0; i < toSubscribe.length; i += SUB_BATCH) {
    await subscribeAccounts(toSubscribe.slice(i, i + SUB_BATCH));
  }

  return toSubscribe.length;
}
