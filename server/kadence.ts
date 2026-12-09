// Kadence (shared/kadence.ts): worked out on demand, kept on the account for
// KADENCE_MAX_AGE_DAYS, and redone as soon as a newer post or story lands.
import { and, eq, gt, or, sql } from "drizzle-orm";
import { db } from "./db";
import { socialAccountPosts, socialAccounts } from "@shared/schema";
import { buildKadence, KADENCE_MAX_AGE_DAYS, type Kadence } from "@shared/kadence";

// Primary author or co-author: both count as posting it.
const byAccount = (id: string) =>
  or(eq(socialAccountPosts.socialAccountId, id), sql`${socialAccountPosts.coauthorAccountIds} @> ${JSON.stringify([id])}::jsonb`);

export interface KadenceResult {
  kadence: Kadence;
  generatedAt: Date;
}

export async function computeKadence(id: string): Promise<KadenceResult | null> {
  const [account] = await db
    .select({ sentNotes: socialAccounts.sentNotes, firstImport: socialAccounts.internalAccountCreationDate })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, id));
  if (!account) return null;

  const rows = await db
    .select({ postType: socialAccountPosts.postType, postedAt: socialAccountPosts.postedAt })
    .from(socialAccountPosts)
    .where(and(byAccount(id), sql`${socialAccountPosts.postedAt} IS NOT NULL`));

  const posts: Date[] = [];
  const stories: Date[] = [];
  for (const r of rows) (r.postType === "story" ? stories : posts).push(r.postedAt!);
  const notes = account.sentNotes.map((n) => new Date(n.createdAt)).filter((d) => !isNaN(d.getTime()));

  const now = new Date();
  // Posts are scraped back through history; stories and notes only from the first import on.
  const kadence = buildKadence(
    {
      posts: { dates: posts, trackedFrom: null },
      stories: { dates: stories, trackedFrom: account.firstImport },
      notes: { dates: notes, trackedFrom: account.firstImport },
    },
    now,
  );
  await db.update(socialAccounts).set({ kadence, kadenceGeneratedAt: now }).where(eq(socialAccounts.id, id));
  return { kadence, generatedAt: now };
}

/** The stored Kadence while it is fresh; otherwise a new one. */
export async function getKadence(id: string): Promise<KadenceResult | null> {
  const [account] = await db
    .select({ kadence: socialAccounts.kadence, generatedAt: socialAccounts.kadenceGeneratedAt })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, id));
  if (!account) return null;
  const { kadence, generatedAt } = account;
  if (kadence && generatedAt && Date.now() - generatedAt.getTime() < KADENCE_MAX_AGE_DAYS * 86_400_000) {
    // A post or story imported since it was made means it is out of date.
    const [newer] = await db
      .select({ one: sql`1` })
      .from(socialAccountPosts)
      .where(and(byAccount(id), gt(socialAccountPosts.createdAt, generatedAt)))
      .limit(1);
    if (!newer) return { kadence, generatedAt };
  }
  return computeKadence(id);
}
