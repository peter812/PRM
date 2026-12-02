// Turns pulled Centrifuge commits into social_account_history rows, one row per batch. The live pull and
// the backfill both go through here, so every instance builds the same row from the same commits.
//
// A batch is what one capture on one instance produced: its social_account commit (checked ops, set ops,
// the picture's media op), its follow_batch commit and its post commits, all sharing a batchId. Commits from
// before batchIds existed are each their own batch, except posts (see batchKey).
import { and, eq, inArray, ne, or } from "drizzle-orm";
import type { CheckScope, StoredCommit } from "@centrifuge/protocol";
import {
  photos,
  socialAccountHistory,
  type SocialAccount,
  type SocialAccountHistory,
  type SocialAccountHistoryDelta,
} from "@shared/schema";
import type { DbExec } from "./db-exec";
import { ACCOUNT_FIELDS } from "./fields-map";

type PrevColumn = "previousUsername" | "previousNickname" | "previousBio" | "previousLocation";

/** Account fields the journal tracks, keyed by Centrifuge field, with the history field name and previous* column. */
const TRACKED: Record<string, { field: string; column?: PrevColumn }> = {
  username: { field: "username", column: "previousUsername" },
  nickname: { field: "nickname", column: "previousNickname" },
  bio: { field: "bio", column: "previousBio" },
  location: { field: "location", column: "previousLocation" },
  joined_at: { field: "joined" },
  reported_followers_count: { field: "listedFollowers" },
  reported_following_count: { field: "listedFollowing" },
};

/**
 * What PRM knows of each Centrifuge account field before a commit; a missing key means never seen, so its
 * first value is a starting point rather than a change. `image` is the picture's sha256 and `imageUrl` where
 * PRM stores that picture, when it does.
 */
export type Known = Record<string, unknown> & { imageUrl?: string | null };

export function knownFromAccount(a: SocialAccount): Known {
  const known: Known = {};
  for (const m of ACCOUNT_FIELDS) known[m.cf] = m.toCf(a[m.prm]) ?? null;
  // A picture with no hash still counts as one, so a new one reads as a change.
  known.image = a.imageSha256 ?? (a.imageUrl ? `url:${a.imageUrl}` : null);
  known.imageUrl = a.imageUrl ?? null;
  return known;
}

/** When Centrifuge accepted a commit bounds when it can have been seen; the server clamps the same way. */
export function observedTime(c: StoredCommit): Date {
  const obs = Date.parse(c.observedAt);
  const acc = Date.parse(c.acceptedAt);
  if (!Number.isFinite(obs)) return new Date(acc);
  if (!Number.isFinite(acc)) return new Date(obs);
  return new Date(Math.min(obs, acc));
}

export function batchKey(c: StoredCommit): string {
  if (c.batchId) return c.batchId;
  if (c.entityType !== "post") return c.hash;
  // DECISION: old post commits have no batch. Ones from the same instance, source and minute read as one
  // posts check instead of a row per post.
  return `posts:${c.authorInstance}:${c.source}:${observedTime(c).toISOString().slice(0, 16)}`;
}

/** One commit's (or a whole batch's) contribution to a history row. */
export interface HistoryPatch {
  key: string;
  hashes: string[];
  /** Whose hash, author and source the row carries: the batch's account commit when it has one. */
  lead: { hash: string; authorInstance: string | null; authorNickname: string | null; source: string };
  leadIsAccount: boolean;
  detectedAt: Date;
  hasCreate: boolean;
  /** Only the create commit: the oldest known state, not a capture. */
  baseline: boolean;
  scopes: Set<CheckScope>;
  fields: string[];
  previous: Partial<Record<PrevColumn, string | null>>;
  previousImageSha?: string | null;
  previousImageUrl?: string | null;
  followersAfter?: number;
  followingAfter?: number;
  reportedFollowersAfter?: number | null;
  reportedFollowingAfter?: number | null;
  delta: SocialAccountHistoryDelta;
}

const DELTA_KEYS = ["followersAdded", "followersLost", "followingAdded", "followingLost", "postsAdded", "postsDeleted"] as const;

function emptyPatch(c: StoredCommit, isAccount: boolean): HistoryPatch {
  return {
    key: batchKey(c),
    hashes: [c.hash],
    lead: { hash: c.hash, authorInstance: c.authorInstance, authorNickname: c.authorNickname ?? null, source: c.source },
    leadIsAccount: isAccount,
    detectedAt: observedTime(c),
    hasCreate: false,
    baseline: false,
    scopes: new Set(),
    fields: [],
    previous: {},
    delta: {},
  };
}

const asNumber = (v: unknown) => (typeof v === "number" ? v : undefined);

function setCounts(p: HistoryPatch, known: Known): void {
  p.followersAfter = asNumber(known.followers_count);
  p.followingAfter = asNumber(known.following_count);
  if (known.reported_followers_count !== undefined) p.reportedFollowersAfter = asNumber(known.reported_followers_count) ?? null;
  if (known.reported_following_count !== undefined) p.reportedFollowingAfter = asNumber(known.reported_following_count) ?? null;
}

function sameValue(field: string, a: unknown, b: unknown): boolean {
  if (field === "joined_at" && a && b) return Date.parse(String(a)) === Date.parse(String(b));
  return (a ?? null) === (b ?? null);
}

/**
 * A social_account commit's patch. A set op's `from` is the previous value; commits from before it was
 * filled fall back to `known`, which this advances to the commit's values. The create commit never
 * records a change: it is the first sight of everything it sets.
 */
export function accountPatch(c: StoredCommit, known: Known): HistoryPatch {
  const p = emptyPatch(c, true);
  const isCreate = c.parentHash === null;
  p.hasCreate = p.baseline = isCreate;
  for (const op of c.ops) {
    if (op.op === "checked") {
      p.scopes.add(op.scope);
    } else if (op.op === "set") {
      // Same rule as the field apply: an empty username is never a real value.
      if (op.field === "username" && !op.to) continue;
      const tracked = TRACKED[op.field];
      const prev = op.from != null ? op.from : known[op.field];
      if (tracked) {
        p.scopes.add("profile");
        if (!isCreate && prev !== undefined && !sameValue(op.field, prev, op.to) && !p.fields.includes(tracked.field)) {
          p.fields.push(tracked.field);
          if (tracked.column) p.previous[tracked.column] = prev == null ? null : String(prev);
        }
      }
      known[op.field] = op.to ?? null;
    } else if (op.op === "media" && op.field === "image") {
      p.scopes.add("profile");
      const prev = op.replaces ?? known.image;
      if (!isCreate && prev !== undefined && prev !== op.sha256 && !p.fields.includes("image")) {
        p.fields.push("image");
        p.previousImageSha = typeof prev === "string" && !prev.startsWith("url:") ? prev : null;
        if (prev === known.image && known.imageUrl) p.previousImageUrl = known.imageUrl;
      }
      known.image = op.sha256;
      known.imageUrl = undefined;
    }
  }
  if (isCreate) {
    for (const f of [...Object.keys(TRACKED), "image"]) if (!(f in known)) known[f] = null;
  }
  setCounts(p, known);
  return p;
}

/** A follow_batch commit's patch, from the local ids it added and removed and the counts after it. */
export function followPatch(
  c: StoredCommit,
  delta: Pick<SocialAccountHistoryDelta, "followersAdded" | "followersLost" | "followingAdded" | "followingLost">,
  counts: { followers: number; following: number },
): HistoryPatch {
  const p = emptyPatch(c, false);
  for (const op of c.ops) {
    if ((op.op === "add" || op.op === "remove") && (op.field === "followers" || op.field === "following")) p.scopes.add(op.field);
  }
  p.delta = { ...delta };
  p.followersAfter = counts.followers;
  p.followingAfter = counts.following;
  return p;
}

/** A post commit's patch: the local post id when it added or deleted the post. */
export function postPatch(
  c: StoredCommit,
  posts: { added: string[]; deleted: string[] },
  counts: { followers: number; following: number },
): HistoryPatch {
  const p = emptyPatch(c, false);
  p.scopes.add("posts");
  p.delta = { postsAdded: posts.added, postsDeleted: posts.deleted };
  p.followersAfter = counts.followers;
  p.followingAfter = counts.following;
  return p;
}

/** Folds `b` into `a`. Lists are unions, so folding the same commit twice changes nothing. */
export function combinePatch(a: HistoryPatch, b: HistoryPatch): HistoryPatch {
  for (const h of b.hashes) if (!a.hashes.includes(h)) a.hashes.push(h);
  if (b.leadIsAccount && !a.leadIsAccount) {
    a.lead = b.lead;
    a.leadIsAccount = true;
  }
  if (b.detectedAt < a.detectedAt) a.detectedAt = b.detectedAt;
  a.hasCreate ||= b.hasCreate;
  a.baseline &&= b.baseline;
  for (const s of b.scopes) a.scopes.add(s);
  for (const f of b.fields) {
    if (a.fields.includes(f)) continue;
    a.fields.push(f);
    const column = Object.values(TRACKED).find((t) => t.field === f)?.column;
    if (column) a.previous[column] = b.previous[column] ?? null;
    if (f === "image") {
      a.previousImageSha = b.previousImageSha;
      a.previousImageUrl = b.previousImageUrl;
    }
  }
  if (b.followersAfter !== undefined) a.followersAfter = b.followersAfter;
  if (b.followingAfter !== undefined) a.followingAfter = b.followingAfter;
  if (b.reportedFollowersAfter !== undefined) a.reportedFollowersAfter = b.reportedFollowersAfter;
  if (b.reportedFollowingAfter !== undefined) a.reportedFollowingAfter = b.reportedFollowingAfter;
  for (const k of DELTA_KEYS) {
    const ids = b.delta[k];
    if (ids?.length) a.delta[k] = [...new Set([...(a.delta[k] ?? []), ...ids])];
  }
  return a;
}

function isEmpty(p: HistoryPatch): boolean {
  return !p.hasCreate && p.scopes.size === 0 && p.fields.length === 0 && DELTA_KEYS.every((k) => !p.delta[k]?.length);
}

function captureScope(scopes: Set<CheckScope>): string {
  if (scopes.has("followers") && scopes.has("following")) return "both";
  for (const s of ["followers", "following", "profile", "posts"] as const) if (scopes.has(s)) return s;
  return "none";
}

function scopesOf(captureScope: string): CheckScope[] {
  if (captureScope === "both") return ["followers", "following"];
  return captureScope === "none" ? [] : [captureScope as CheckScope];
}

/** An existing row read back as a patch, so a new commit folds into it the same way commits fold together. */
function rowPatch(r: SocialAccountHistory): HistoryPatch {
  return {
    key: r.batchId,
    hashes: r.commitHash ? [r.commitHash] : [],
    lead: { hash: r.commitHash ?? "", authorInstance: r.authorInstance, authorNickname: r.authorNickname, source: r.changeSource },
    leadIsAccount: false,
    detectedAt: r.detectedAt,
    hasCreate: r.isInitialCapture || r.entryKind === "baseline",
    baseline: r.entryKind === "baseline",
    scopes: new Set(scopesOf(r.captureScope)),
    fields: [...r.profileFieldsChanged],
    previous: {
      previousUsername: r.previousUsername,
      previousNickname: r.previousNickname,
      previousBio: r.previousBio,
      previousLocation: r.previousLocation,
    },
    previousImageUrl: r.previousImageUrl,
    followersAfter: r.followersAfter,
    followingAfter: r.followingAfter,
    reportedFollowersAfter: r.reportedFollowersAfter,
    reportedFollowingAfter: r.reportedFollowingAfter,
    delta: { ...((r.delta ?? {}) as SocialAccountHistoryDelta) },
  };
}

/** The url PRM already stores a picture at, if it has those bytes. */
export async function storedUrlForSha(exec: DbExec, sha256: string): Promise<string | null> {
  const [row] = await exec.select({ location: photos.location }).from(photos).where(eq(photos.fileHash, sha256)).limit(1);
  return row?.location ?? null;
}

export interface MergedRow {
  id: string;
  isInitialCapture: boolean;
  entryKind: "direct" | "baseline";
  /** Profile fields this merge added to the row; the rest were already on it. */
  newFields: string[];
  /** True when rows an older pull wrote for these commits were folded in (their neighbour rows come along). */
  folded: boolean;
  /** A picture PRM lacks: the caller queues the copy once its transaction commits (queueMediaCopy). */
  imageCopy: { sha256: string; historyId: string } | null;
}

/**
 * Writes `patch` into the account's row for its batch, creating the row on the first commit of the batch.
 * Rows an older PRM wrote for the same commits (one per commit, under a random batchId), and `adoptRowId`
 * (the row applySnapshot just wrote for a follow batch), are folded away: the commits are the source of
 * truth, so their content is rebuilt from the patch, and their neighbour rows move to the batch's id.
 * Returns null for a commit that says nothing (no check, change or create).
 */
export async function mergeHistoryRow(
  tx: DbExec,
  socialAccountId: string,
  patch: HistoryPatch,
  opts: { adoptRowId?: string } = {},
): Promise<MergedRow | null> {
  const matches = await tx
    .select()
    .from(socialAccountHistory)
    .where(
      and(
        eq(socialAccountHistory.socialAccountId, socialAccountId),
        ne(socialAccountHistory.entryKind, "neighbour"),
        or(
          and(eq(socialAccountHistory.batchId, patch.key), eq(socialAccountHistory.origin, "remote")),
          inArray(socialAccountHistory.commitHash, patch.hashes),
          opts.adoptRowId ? eq(socialAccountHistory.id, opts.adoptRowId) : undefined,
        ),
      ),
    );
  const keyRow = matches.find((r) => r.origin === "remote" && r.batchId === patch.key);
  const others = matches.filter((r) => r !== keyRow);
  if (!keyRow && isEmpty(patch)) return null;

  const merged = keyRow ? combinePatch(rowPatch(keyRow), patch) : patch;
  const entryKind = merged.baseline ? "baseline" : "direct";
  const isInitialCapture = !merged.baseline && merged.hasCreate;
  const newFields = merged.fields.filter((f) => !keyRow?.profileFieldsChanged.includes(f));

  let previousImageUrl = merged.previousImageUrl ?? null;
  if (merged.fields.includes("image") && !previousImageUrl && merged.previousImageSha) {
    previousImageUrl = await storedUrlForSha(tx, merged.previousImageSha);
  }

  const delta: SocialAccountHistoryDelta = merged.delta;
  const values = {
    socialAccountId,
    batchId: merged.key,
    entryKind,
    origin: "remote",
    changeSource: merged.lead.source,
    captureScope: captureScope(merged.scopes),
    isInitialCapture,
    observedViaAccountId: null,
    pendingImportId: null,
    detectedAt: merged.detectedAt,
    followersAfter: merged.followersAfter ?? 0,
    followingAfter: merged.followingAfter ?? 0,
    followersAdded: delta.followersAdded?.length ?? 0,
    followersLost: delta.followersLost?.length ?? 0,
    followingAdded: delta.followingAdded?.length ?? 0,
    followingLost: delta.followingLost?.length ?? 0,
    reportedFollowersAfter: merged.reportedFollowersAfter ?? null,
    reportedFollowingAfter: merged.reportedFollowingAfter ?? null,
    postsAdded: delta.postsAdded?.length ?? 0,
    postsDeleted: delta.postsDeleted?.length ?? 0,
    profileFieldsChanged: merged.fields,
    previousUsername: merged.previous.previousUsername ?? null,
    previousNickname: merged.previous.previousNickname ?? null,
    previousBio: merged.previous.previousBio ?? null,
    previousLocation: merged.previous.previousLocation ?? null,
    previousImageUrl,
    delta,
    commitHash: merged.lead.hash || null,
    authorInstance: merged.lead.authorInstance,
    authorNickname: merged.lead.authorNickname,
  };

  // The adopted row keeps its id (and so whatever already points at it); other stale rows go first, so
  // the commit hash they hold is free for this row.
  const target = keyRow ?? others.find((r) => r.id === opts.adoptRowId);
  const stale = others.filter((r) => r !== target);
  if (stale.length) await tx.delete(socialAccountHistory).where(inArray(socialAccountHistory.id, stale.map((r) => r.id)));

  let id: string;
  if (target) {
    await tx.update(socialAccountHistory).set(values).where(eq(socialAccountHistory.id, target.id));
    id = target.id;
  } else {
    const [row] = await tx.insert(socialAccountHistory).values(values).returning({ id: socialAccountHistory.id });
    id = row.id;
  }

  // Neighbour rows were written under the folded rows' batchIds. A first capture has none, like a local one.
  const oldBatchIds = [...new Set([merged.key, ...others.map((r) => r.batchId)])];
  const neighbours = and(
    eq(socialAccountHistory.entryKind, "neighbour"),
    eq(socialAccountHistory.observedViaAccountId, socialAccountId),
    inArray(socialAccountHistory.batchId, oldBatchIds),
  );
  if (isInitialCapture) await tx.delete(socialAccountHistory).where(neighbours);
  else if (oldBatchIds.length > 1) await tx.update(socialAccountHistory).set({ batchId: merged.key }).where(neighbours);

  const imageCopy =
    merged.fields.includes("image") && !previousImageUrl && merged.previousImageSha
      ? { sha256: merged.previousImageSha, historyId: id }
      : null;
  return { id, isInitialCapture, entryKind, newFields, imageCopy, folded: others.length > 0 };
}
