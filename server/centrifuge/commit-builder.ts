// Pure functions that turn PRM rows into commit drafts. No database access.
import { KNOWN_SOURCES, type CheckScope, type Op } from "@centrifuge/protocol";
import type { SentNote, SocialAccount } from "@shared/schema";
import { ACCOUNT_FIELDS, typeIdToSlug } from "./fields-map";
import type { CommitDraft } from "./outbox";

/** Extra bookkeeping the push worker strips before signing. */
export type StoredDraft = CommitDraft & {
  /** Marks the account's create commit (parentHash will be null). */
  isCreate?: boolean;
  /** social_account_history row the commit came from; the worker fills its commit_hash. */
  historyId?: string;
};

/** PRM change sources (social_account_history.change_source) mapped onto the protocol's known sources. */
export function commitSource(source: string): string {
  switch (source) {
    case "csv-import":
      return "xml-import";
    case "image-pipeline":
      return "prm-compute";
    default:
      // Anything else PRM wrote (the migration's baseline rows say "migration") is bootstrap data.
      return (KNOWN_SOURCES as readonly string[]).includes(source) ? source : "bootstrap";
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** Every non-null shared field of the row, as set ops from null. */
export function accountCreateDraft(p: {
  localId: string;
  row: SocialAccount;
  source: string;
  observedAt: Date;
}): StoredDraft {
  const ops: Op[] = [];
  for (const f of ACCOUNT_FIELDS) {
    const to = f.toCf(p.row[f.prm]);
    if (to === null || to === undefined) continue;
    ops.push({ op: "set", field: f.cf, from: null, to });
  }
  return {
    entityType: "social_account",
    entityId: p.localId,
    localEntityId: p.localId,
    source: p.source,
    observedAt: p.observedAt.toISOString(),
    ops,
    isCreate: true,
  };
}

/** Only fields whose value changed (deep-equal on JSON). Returns null when nothing changed. */
export function accountSetDraft(p: {
  localId: string;
  before: Partial<SocialAccount>;
  after: Partial<SocialAccount>;
  source: string;
  observedAt: Date;
  batchId?: string;
}): StoredDraft | null {
  const ops: Op[] = [];
  for (const f of ACCOUNT_FIELDS) {
    if (!(f.prm in p.after)) continue;
    const from = f.toCf(p.before[f.prm] ?? null) ?? null;
    const to = f.toCf(p.after[f.prm] ?? null) ?? null;
    if (sameJson(from, to)) continue;
    ops.push({ op: "set", field: f.cf, from, to });
  }
  if (ops.length === 0) return null;
  return {
    entityType: "social_account",
    entityId: p.localId,
    localEntityId: p.localId,
    source: p.source,
    observedAt: p.observedAt.toISOString(),
    ...(p.batchId ? { batchId: p.batchId } : {}),
    ops,
  };
}

/** Stub create: only type_slug, username, platform_user_id, is_stub=true (sub-plan 8 stub rule). */
export function stubCreateDraft(p: {
  localId: string;
  typeId: string;
  username: string | null;
  platformUserId: string | null;
  observedAt: Date;
}): StoredDraft {
  const ops: Op[] = [{ op: "set", field: "type_slug", from: null, to: typeIdToSlug(p.typeId) }];
  if (p.username) ops.push({ op: "set", field: "username", from: null, to: p.username });
  if (p.platformUserId) ops.push({ op: "set", field: "platform_user_id", from: null, to: p.platformUserId });
  ops.push({ op: "set", field: "is_stub", from: null, to: true });
  return {
    entityType: "social_account",
    entityId: p.localId,
    localEntityId: p.localId,
    source: "prm-compute",
    observedAt: p.observedAt.toISOString(),
    ops,
    isCreate: true,
  };
}

/** follow_batch for one ingest run (B10: entityId = the scraped account's Centrifuge id, parentHash ignored). */
export function followBatchDraft(p: {
  localAccountId: string;
  cfAccountId: string;
  followersAdded: string[];
  followersRemoved: string[];
  followingAdded: string[];
  followingRemoved: string[];
  source: string;
  observedAt: Date;
  batchId: string;
}): StoredDraft | null {
  const ops: Op[] = [];
  if (p.followersAdded.length) ops.push({ op: "add", field: "followers", ids: p.followersAdded });
  if (p.followersRemoved.length) ops.push({ op: "remove", field: "followers", ids: p.followersRemoved });
  if (p.followingAdded.length) ops.push({ op: "add", field: "following", ids: p.followingAdded });
  if (p.followingRemoved.length) ops.push({ op: "remove", field: "following", ids: p.followingRemoved });
  if (ops.length === 0) return null;
  return {
    entityType: "follow_batch",
    entityId: p.cfAccountId,
    localEntityId: p.localAccountId,
    source: p.source,
    observedAt: p.observedAt.toISOString(),
    batchId: p.batchId,
    ops,
  };
}

export function imageMediaOp(p: {
  sha256: string;
  key: string;
  mime: string;
  width: number;
  height: number;
  quality: "lq" | "hq";
  replaces?: string;
}): Op {
  return {
    op: "media",
    field: "image",
    sha256: p.sha256,
    key: p.key,
    mime: p.mime,
    width: p.width,
    height: p.height,
    quality: p.quality,
    ...(p.replaces ? { replaces: p.replaces } : {}),
  };
}

/**
 * The `checked` ops for a history row, from its captureScope alone, so the pull side can map them straight
 * back: both -> followers + following; followers, following, profile, posts -> that scope; none -> no check.
 * A both/followers/following scrape that also changed profile fields says so with its set ops, not a profile check.
 */
export function checkedOps(captureScope: string): Op[] {
  const scopes: CheckScope[] =
    captureScope === "both"
      ? ["followers", "following"]
      : captureScope === "followers" || captureScope === "following" || captureScope === "profile" || captureScope === "posts"
        ? [captureScope]
        : [];
  return scopes.map((scope) => ({ op: "checked", scope }));
}

/** B11: upsert rows keyed by note id. */
export function sentNotesUpsertOp(notes: SentNote[]): Op {
  return {
    op: "upsert",
    field: "sent_notes",
    rows: notes.map((n) => ({
      id: n.noteId,
      text: n.text,
      song: n.song,
      createdAt: n.createdAt,
      seenAt: n.seenAt,
    })),
  };
}

/** Notes that are new or changed between two sentNotes arrays. */
export function changedSentNotes(before: SentNote[] | null | undefined, after: SentNote[]): SentNote[] {
  const prev = new Map((before ?? []).map((n) => [n.noteId, n]));
  return after.filter((n) => !sameJson(prev.get(n.noteId), n));
}

/** Field names a draft sets, for cf_field_observed_at (B9). */
export function setFieldNames(draft: CommitDraft): string[] {
  return draft.ops.filter((o) => o.op === "set").map((o) => (o as { field: string }).field);
}
