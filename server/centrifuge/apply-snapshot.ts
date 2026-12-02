import { and, eq, isNull } from "drizzle-orm";
import type { AccountSnapshot } from "@centrifuge/protocol";
import { socialAccountHistory, socialAccounts, type SocialAccount } from "@shared/schema";
import { recordAccountProfileChanges } from "../social-account-history";
import { sanitizeHttpUrl } from "../url-validation";
import { applyAnalysisCurrent } from "./analysis/apply";
import type { DbExec } from "./db-exec";
import { ACCOUNT_FIELDS, slugToTypeId } from "./fields-map";
import { createLocalAccount, matchAccount } from "./match";
import { queueMediaCopy } from "./media-jobs";

type SnapshotAccount = AccountSnapshot["account"];

function snapshotFieldValue(a: SnapshotAccount, cfField: string): unknown {
  switch (cfField) {
    case "username":
      return a.username;
    case "nickname":
      return a.nickname;
    case "bio":
      return a.bio;
    case "location":
      return a.location;
    case "account_url":
      return a.accountUrl;
    case "is_private":
      return a.isPrivate;
    case "joined_at":
      return a.joinedAt;
    case "followers_count":
      return a.followersCount;
    case "following_count":
      return a.followingCount;
    case "reported_followers_count":
      return a.reportedFollowersCount;
    case "reported_following_count":
      return a.reportedFollowingCount;
    case "reported_posts_count":
      return a.reportedPostsCount;
    case "type_slug":
      return a.typeSlug;
    case "platform_user_id":
      return a.platformUserId;
    case "is_stub":
      return a.isStub;
    default:
      return undefined;
  }
}

/**
 * Writes a snapshot onto the local account (creating it if needed).
 * Used by subscribe, trackLocally, B7 adoption and unmerge.
 */
export async function applySnapshot(
  tx: DbExec,
  s: AccountSnapshot,
  opts?: { force?: boolean },
): Promise<string> {
  const force = opts?.force ?? false;
  const a = s.account;

  let localId = await matchAccount(tx, a.id, {
    typeSlug: a.typeSlug,
    platformUserId: a.platformUserId,
    username: a.username,
  });

  if (!localId) {
    localId = await createLocalAccount(tx, a.id, {
      typeId: slugToTypeId(a.typeSlug),
      typeSlug: a.typeSlug,
      username: a.username ?? `unknown_${a.id.slice(0, 8)}`,
      nickname: a.nickname,
      bio: a.bio,
      location: a.location,
      accountUrl: sanitizeHttpUrl(a.accountUrl),
      isPrivate: a.isPrivate,
      joinedAt: a.joinedAt ? new Date(a.joinedAt) : null,
      followersCount: a.followersCount ?? 0,
      followingCount: a.followingCount ?? 0,
      reportedFollowersCount: a.reportedFollowersCount,
      reportedFollowingCount: a.reportedFollowingCount,
      reportedPostsCount: a.reportedPostsCount,
      instagramUserId: a.platformUserId,
      isSimple: a.isStub,
    });
  }

  const [existing] = await tx
    .select()
    .from(socialAccounts)
    .where(eq(socialAccounts.id, localId))
    .limit(1);
  if (!existing) return localId;

  const observedMap: Record<string, string> = { ...(existing.cfFieldObservedAt ?? {}) };
  const snapshotTimeMs = Date.parse(a.updatedAt);
  const updates: Partial<SocialAccount> = {
    headCommitHash: s.headHash,
    centrifugeId: a.id,
  };

  for (const mapping of ACCOUNT_FIELDS) {
    const raw = snapshotFieldValue(a, mapping.cf);
    if (raw === undefined) continue;

    // is_stub only goes true -> false unless force
    if (mapping.cf === "is_stub" && !force && existing.isSimple === false && raw === true) {
      continue;
    }
    // username is NOT NULL locally
    if (mapping.cf === "username" && (raw === null || raw === "")) {
      continue;
    }
    // Edge counts are NOT NULL locally; a stub's snapshot leaves them null.
    if ((mapping.cf === "followers_count" || mapping.cf === "following_count") && raw === null) {
      continue;
    }

    const prevObs = observedMap[mapping.cf];
    const prevObsMs = prevObs ? Date.parse(prevObs) : NaN;
    if (!force && Number.isFinite(prevObsMs) && Number.isFinite(snapshotTimeMs) && prevObsMs > snapshotTimeMs) {
      continue;
    }

    const converted = mapping.fromCf(raw);
    (updates as Record<string, unknown>)[mapping.prm] = converted;
    observedMap[mapping.cf] = a.updatedAt;
  }

  updates.cfFieldObservedAt = observedMap;

  // Record profile changes via the choke point before updating the account row so `existing` has prior values.
  const profileChanges: {
    username?: string;
    nickname?: string | null;
    bio?: string | null;
    location?: string | null;
  } = {};
  if (updates.username !== undefined) profileChanges.username = updates.username;
  if (updates.nickname !== undefined) profileChanges.nickname = updates.nickname;
  if (updates.bio !== undefined) profileChanges.bio = updates.bio;
  if (updates.location !== undefined) profileChanges.location = updates.location;

  await recordAccountProfileChanges(localId, profileChanges, existing, "centrifuge", {
    origin: "remote",
    tx,
  });

  if (s.headHash) {
    await tx
      .update(socialAccountHistory)
      .set({ commitHash: s.headHash })
      .where(
        and(
          eq(socialAccountHistory.socialAccountId, localId),
          eq(socialAccountHistory.origin, "remote"),
          isNull(socialAccountHistory.commitHash),
        ),
      );
  }

  await tx.update(socialAccounts).set(updates).where(eq(socialAccounts.id, localId));

  if (a.imageSha256 && a.imageSha256 !== existing.imageSha256) {
    await queueMediaCopy({
      sha256: a.imageSha256,
      target: { kind: "account_image", accountId: localId, isCurrent: true },
    });
  }
  for (const img of s.images) {
    if (!img.isCurrent) {
      await queueMediaCopy({
        sha256: img.sha256,
        target: { kind: "account_image", accountId: localId, isCurrent: false },
      });
    }
  }

  await applyAnalysisCurrent(tx, s.analysis);

  return localId;
}
