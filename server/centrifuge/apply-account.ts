import { and, desc, eq, isNull, or } from "drizzle-orm";
import type { z } from "zod";
import { accountSnapshotSchema, type AccountSnapshot, type StoredCommit } from "@centrifuge/protocol";
import {
  socialAccountHistory,
  socialAccounts,
  socialFollows,
  type SentNote,
  type SocialAccount,
  type SocialAccountHistory,
} from "@shared/schema";
import {
  applySnapshot as applyFollowSnapshot,
  recordAccountProfileChanges,
  type ChangeSource,
} from "../social-account-history";
import { applySnapshot } from "./apply-snapshot";
import type { DbExec } from "./db-exec";
import { ACCOUNT_FIELDS, slugToTypeId } from "./fields-map";
import { createLocalAccount, matchAccount, resolveReference, type MatchHint } from "./match";
import { queueMediaCopy } from "./media-jobs";
import { cfRequest } from "./transport";

function extractHintFromOps(c: StoredCommit): MatchHint {
  const hint: MatchHint = {};
  for (const op of c.ops) {
    if (op.op !== "set") continue;
    if (op.field === "type_slug" && typeof op.to === "string") hint.typeSlug = op.to;
    else if (op.field === "platform_user_id") hint.platformUserId = (op.to as string | null) ?? null;
    else if (op.field === "username") hint.username = (op.to as string | null) ?? null;
  }
  return hint;
}

function mergeSentNotes(existing: SentNote[] | null | undefined, rows: Array<{ id: string } & Record<string, unknown>>): SentNote[] {
  const byId = new Map<string, SentNote>();
  for (const n of existing ?? []) {
    byId.set(n.noteId, n);
  }
  for (const r of rows) {
    const noteId = typeof r.noteId === "string" ? r.noteId : r.id;
    const prev = byId.get(noteId);
    const merged: SentNote = {
      noteId,
      text: typeof r.text === "string" ? r.text : prev?.text ?? "",
      song: (r.song && typeof r.song === "object" ? (r.song as SentNote["song"]) : null) ?? prev?.song ?? null,
      createdAt: typeof r.createdAt === "string" ? r.createdAt : (prev?.createdAt ?? new Date().toISOString()),
      seenAt: Array.isArray(r.seenAt)
        ? [...new Set([...(prev?.seenAt ?? []), ...(r.seenAt as string[])])].sort()
        : prev?.seenAt ?? [],
    };
    byId.set(noteId, merged);
  }
  return [...byId.values()];
}

function toChangeSource(source: string): ChangeSource {
  switch (source) {
    case "extension":
    case "xml-import":
    case "csv-import":
    case "manual":
    case "prm-stories":
    case "image-pipeline":
    case "centrifuge":
      return source;
    default:
      return "centrifuge";
  }
}

export async function applySocialAccountCommit(
  tx: DbExec,
  c: StoredCommit,
): Promise<void> {
  const hint = extractHintFromOps(c);
  let localId = await matchAccount(tx, c.entityId, hint);

  if (!localId) {
    if (c.parentHash === null) {
      let typeId: string | undefined;
      if (hint.typeSlug) {
        try {
          typeId = slugToTypeId(hint.typeSlug as never);
        } catch {
          typeId = undefined;
        }
      }
      const initialIsStub = c.ops.find((o) => o.op === "set" && o.field === "is_stub");
      localId = await createLocalAccount(tx, c.entityId, {
        typeId,
        typeSlug: hint.typeSlug,
        instagramUserId: hint.platformUserId ?? null,
        username: hint.username ?? undefined,
        isSimple: initialIsStub && initialIsStub.op === "set" && typeof initialIsStub.to === "boolean" ? initialIsStub.to : false,
      });
    } else {
      // Missed the create commit: fetch snapshot from Centrifuge and apply it.
      const snap = await cfRequest<AccountSnapshot>(
        "GET",
        `/v1/accounts/${encodeURIComponent(c.entityId)}`,
        { schema: accountSnapshotSchema as unknown as z.ZodType<AccountSnapshot> },
      );
      await applySnapshot(tx, snap);
      return;
    }
  }

  const [existing] = await tx
    .select()
    .from(socialAccounts)
    .where(eq(socialAccounts.id, localId))
    .limit(1);
  if (!existing) return;

  const observedMap: Record<string, string> = { ...(existing.cfFieldObservedAt ?? {}) };
  const commitObsMs = Date.parse(c.observedAt);
  const updates: Partial<SocialAccount> = {
    headCommitHash: c.hash,
    lastUpdatedByInstance: c.authorInstance,
    lastUpdatedByNickname: c.authorNickname,
  };

  let sentNotesChanged = false;
  let nextSentNotes = existing.sentNotes ?? [];

  for (const op of c.ops) {
    if (op.op === "set") {
      const mapping = ACCOUNT_FIELDS.find((f) => f.cf === op.field);
      if (!mapping) continue;

      if (op.field === "is_stub" && existing.isSimple === false && op.to === true) {
        continue;
      }
      if (op.field === "username" && (op.to === null || op.to === "")) {
        continue;
      }
      // Edge counts are NOT NULL locally.
      if ((op.field === "followers_count" || op.field === "following_count") && op.to == null) {
        continue;
      }

      const prevObs = observedMap[op.field];
      const prevObsMs = prevObs ? Date.parse(prevObs) : NaN;
      if (Number.isFinite(prevObsMs) && Number.isFinite(commitObsMs) && commitObsMs < prevObsMs) {
        continue;
      }

      const converted = mapping.fromCf(op.to);
      (updates as Record<string, unknown>)[mapping.prm] = converted;
      observedMap[op.field] = c.observedAt;
    } else if (op.op === "upsert" && op.field === "sent_notes") {
      nextSentNotes = mergeSentNotes(nextSentNotes, op.rows);
      sentNotesChanged = true;
    } else if (op.op === "media" && op.field === "image") {
      const prevImgObs = observedMap.image;
      const prevImgMs = prevImgObs ? Date.parse(prevImgObs) : NaN;
      const isCurrent = !Number.isFinite(prevImgMs) || !Number.isFinite(commitObsMs) || commitObsMs >= prevImgMs;
      if (isCurrent) {
        observedMap.image = c.observedAt;
      }
      await queueMediaCopy({
        sha256: op.sha256,
        target: { kind: "account_image", accountId: localId, isCurrent },
      });
    }
  }

  if (sentNotesChanged) {
    updates.sentNotes = nextSentNotes;
  }
  updates.cfFieldObservedAt = observedMap;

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

  await recordAccountProfileChanges(localId, profileChanges, existing, toChangeSource(c.source), {
    origin: "remote",
    tx,
  });

  // Stamp commit metadata on the history row just written by recordAccountProfileChanges.
  const [latestHist] = await tx
    .select({ id: socialAccountHistory.id })
    .from(socialAccountHistory)
    .where(
      and(
        eq(socialAccountHistory.socialAccountId, localId),
        eq(socialAccountHistory.origin, "remote"),
        isNull(socialAccountHistory.commitHash),
      ),
    )
    .orderBy(desc(socialAccountHistory.detectedAt))
    .limit(1);

  if (latestHist) {
    await tx
      .update(socialAccountHistory)
      .set({
        commitHash: c.hash,
        authorInstance: c.authorInstance,
        authorNickname: c.authorNickname,
      })
      .where(eq(socialAccountHistory.id, latestHist.id));
  }

  await tx.update(socialAccounts).set(updates).where(eq(socialAccounts.id, localId));
}

/**
 * Applies a pulled follow batch inside `tx`. Returns what the caller hands to
 * applySnapshotRules once `tx` commits, or null when nothing was applied.
 */
export async function applyFollowBatchCommit(
  tx: DbExec,
  c: StoredCommit,
  createdStubs?: string[],
): Promise<{ socialAccountId: string; entry: SocialAccountHistory } | null> {
  const ownerId = await matchAccount(tx, c.entityId);
  if (!ownerId) return null;

  const addedFollowers: string[] = [];
  const removedFollowers: string[] = [];
  const addedFollowing: string[] = [];
  const removedFollowing: string[] = [];
  let touchedFollowers = false;
  let touchedFollowing = false;

  for (const op of c.ops) {
    if (op.op !== "add" && op.op !== "remove") continue;
    if (op.field === "followers") {
      touchedFollowers = true;
      for (const cfId of op.ids) {
        const local = await resolveReference(tx, cfId, undefined, createdStubs);
        if (op.op === "add") addedFollowers.push(local);
        else removedFollowers.push(local);
      }
    } else if (op.field === "following") {
      touchedFollowing = true;
      for (const cfId of op.ids) {
        const local = await resolveReference(tx, cfId, undefined, createdStubs);
        if (op.op === "add") addedFollowing.push(local);
        else removedFollowing.push(local);
      }
    }
  }

  if (!touchedFollowers && !touchedFollowing) return null;

  const scope =
    touchedFollowers && touchedFollowing
      ? "both"
      : touchedFollowers
        ? "followers"
        : "following";

  let followerIds: string[] | undefined;
  let followingIds: string[] | undefined;

  if (touchedFollowers) {
    const rows = await tx
      .select({ id: socialFollows.followerId })
      .from(socialFollows)
      .where(eq(socialFollows.followedId, ownerId));
    const set = new Set(rows.map((r) => r.id));
    for (const id of addedFollowers) set.add(id);
    for (const id of removedFollowers) set.delete(id);
    followerIds = [...set];
  }

  if (touchedFollowing) {
    const rows = await tx
      .select({ id: socialFollows.followedId })
      .from(socialFollows)
      .where(eq(socialFollows.followerId, ownerId));
    const set = new Set(rows.map((r) => r.id));
    for (const id of addedFollowing) set.add(id);
    for (const id of removedFollowing) set.delete(id);
    followingIds = [...set];
  }

  const entry = await applyFollowSnapshot({
    socialAccountId: ownerId,
    scope,
    followerIds,
    followingIds,
    source: toChangeSource(c.source),
    origin: "remote",
    tx,
  });

  if (entry.id) {
    await tx
      .update(socialAccountHistory)
      .set({
        commitHash: c.hash,
        authorInstance: c.authorInstance,
        authorNickname: c.authorNickname,
      })
      .where(eq(socialAccountHistory.id, entry.id));
  }
  return { socialAccountId: ownerId, entry };
}
