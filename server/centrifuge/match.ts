import { and, eq, isNull, sql } from "drizzle-orm";
import type { AccountTypeSlug } from "@centrifuge/protocol";
import { socialAccounts, type InsertSocialAccount } from "@shared/schema";
import { isBannedCentrifugeId, isBannedImport } from "./bans-guard";
import type { DbExec } from "./db-exec";
import { slugToTypeId } from "./fields-map";
import { localAccountId } from "./ids";

export interface MatchHint {
  typeSlug?: string;
  platformUserId?: string | null;
  username?: string | null;
}

function trySlugToTypeId(slug?: string): string | null {
  if (!slug) return null;
  try {
    return slugToTypeId(slug as AccountTypeSlug);
  } catch {
    return null;
  }
}

/**
 * Local account for a Centrifuge account id. Matches centrifuge_id, then (type, instagram_user_id),
 * then (type, lower(username)). Matching by identity only applies to rows whose centrifuge_id is null.
 * When a match is found by identity, sets centrifuge_id on it. Returns null when there is none.
 */
export async function matchAccount(
  tx: DbExec,
  cfId: string,
  hint?: MatchHint,
): Promise<string | null> {
  // 1. Match centrifuge_id (or local id when centrifuge_id is null).
  const byId = await localAccountId(cfId, tx);
  if (byId) {
    const [row] = await tx
      .select({ id: socialAccounts.id, centrifugeId: socialAccounts.centrifugeId })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, byId))
      .limit(1);
    if (row) {
      if (row.centrifugeId === cfId) return row.id;
      if (row.centrifugeId === null) {
        await tx
          .update(socialAccounts)
          .set({ centrifugeId: cfId })
          .where(eq(socialAccounts.id, row.id));
        return row.id;
      }
      // Row has a different centrifuge_id -> different account.
    }
  }

  const typeId = trySlugToTypeId(hint?.typeSlug);
  if (!typeId) return null;

  // 2. Match (type_id, instagram_user_id) where centrifuge_id is null.
  if (hint?.platformUserId) {
    const [byPk] = await tx
      .select({ id: socialAccounts.id })
      .from(socialAccounts)
      .where(
        and(
          isNull(socialAccounts.centrifugeId),
          eq(socialAccounts.typeId, typeId),
          eq(socialAccounts.instagramUserId, hint.platformUserId),
        ),
      )
      .limit(1);
    if (byPk) {
      await tx
        .update(socialAccounts)
        .set({ centrifugeId: cfId })
        .where(eq(socialAccounts.id, byPk.id));
      return byPk.id;
    }
  }

  // 3. Match (type_id, lower(username)) where centrifuge_id is null.
  if (hint?.username) {
    const [byUsername] = await tx
      .select({ id: socialAccounts.id })
      .from(socialAccounts)
      .where(
        and(
          isNull(socialAccounts.centrifugeId),
          eq(socialAccounts.typeId, typeId),
          eq(sql`lower(${socialAccounts.username})`, hint.username.toLowerCase()),
        ),
      )
      .limit(1);
    if (byUsername) {
      await tx
        .update(socialAccounts)
        .set({ centrifugeId: cfId })
        .where(eq(socialAccounts.id, byUsername.id));
      return byUsername.id;
    }
  }

  return null;
}

/**
 * Creates a local account row with id = cfId and centrifuge_id = cfId from a SharedAccount or a create commit.
 */
export async function createLocalAccount(
  tx: DbExec,
  cfId: string,
  fields: Record<string, unknown>,
): Promise<string> {
  const typeId =
    (typeof fields.typeId === "string" ? fields.typeId : null) ??
    trySlugToTypeId(typeof fields.typeSlug === "string" ? fields.typeSlug : undefined);
  const username =
    (typeof fields.username === "string" && fields.username.trim().length > 0
      ? fields.username
      : `unknown_${cfId.slice(0, 8)}`);

  const values: InsertSocialAccount & { id: string } = {
    id: cfId,
    centrifugeId: cfId,
    username,
    typeId: typeId ?? undefined,
    instagramUserId: (fields.instagramUserId as string | null | undefined) ?? undefined,
    nickname: (fields.nickname as string | null | undefined) ?? undefined,
    bio: (fields.bio as string | null | undefined) ?? undefined,
    location: (fields.location as string | null | undefined) ?? undefined,
    accountUrl: (fields.accountUrl as string | null | undefined) ?? undefined,
    isPrivate: (fields.isPrivate as boolean | null | undefined) ?? undefined,
    joinedAt: (fields.joinedAt as Date | null | undefined) ?? undefined,
    followersCount: typeof fields.followersCount === "number" ? fields.followersCount : 0,
    followingCount: typeof fields.followingCount === "number" ? fields.followingCount : 0,
    reportedFollowersCount: (fields.reportedFollowersCount as number | null | undefined) ?? undefined,
    reportedFollowingCount: (fields.reportedFollowingCount as number | null | undefined) ?? undefined,
    reportedPostsCount: (fields.reportedPostsCount as number | null | undefined) ?? undefined,
    isSimple: typeof fields.isSimple === "boolean" ? fields.isSimple : false,
  };

  await tx.insert(socialAccounts).values(values).onConflictDoNothing({ target: socialAccounts.id });
  return cfId;
}

/**
 * For references inside other accounts' data (follow edges, tags…): match, or create a stub
 * (is_simple = true). Banned → the shell (D44).
 */
export async function resolveReference(
  tx: DbExec,
  cfId: string,
  hint?: MatchHint,
  createdStubs?: string[],
): Promise<string> {
  const typeId = trySlugToTypeId(hint?.typeSlug);
  const bannedImport = await isBannedImport({
    typeId,
    platformUserId: hint?.platformUserId ?? null,
    username: hint?.username ?? null,
  });
  if (bannedImport.banned) {
    return bannedImport.shellId;
  }

  if (await isBannedCentrifugeId(cfId)) {
    const existing = await localAccountId(cfId, tx);
    if (existing) return existing;
  }

  const matched = await matchAccount(tx, cfId, hint);
  if (matched) return matched;

  const created = await createLocalAccount(tx, cfId, {
    typeId,
    typeSlug: hint?.typeSlug,
    instagramUserId: hint?.platformUserId ?? null,
    username: hint?.username ?? null,
    isSimple: true,
  });
  if (createdStubs) createdStubs.push(created);
  return created;
}
