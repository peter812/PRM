// Pure op builders for post and highlight commits (sub-plan 22). No database access here:
// post-commits.ts reads the rows into PostState / HighlightState and hands them over.
import { createHash } from "node:crypto";
import { ADD_REMOVE_FIELDS, ANALYSIS_NAMESPACE, HIGHLIGHT_SET_FIELDS, POST_SET_FIELDS, type Op } from "@centrifuge/protocol";

export type PostSetField = (typeof POST_SET_FIELDS)[number];
export type HighlightSetField = (typeof HIGHLIGHT_SET_FIELDS)[number];

export interface PostComment {
  id: string;
  platform_comment_id: string;
  username: string;
  text: string;
  like_count: number;
  posted_at: string | null;
}

export interface PostMedia {
  index: number;
  sha256: string;
  key: string;
  mime: string;
  width: number;
  height: number;
  quality: "lq" | "hq";
  replaces?: string;
}

export interface PostState {
  /** Already converted with POST_FIELDS.toCf; account_id is the Centrifuge account id. */
  fields: Partial<Record<PostSetField, unknown>>;
  /** Centrifuge account ids. */
  coauthors: string[];
  /** Centrifuge account ids of the accounts whose Tagged tab shows the post (open links only). */
  tags: string[];
  /** encodeMention strings. */
  mentioned: string[];
  /** Centrifuge account ids of story viewers. */
  seenBy: string[];
  comments: PostComment[];
  /** Compared by sha256 at each index only. */
  media: PostMedia[];
}

export interface HighlightState {
  /** account_id is the Centrifuge account id; items are Centrifuge post ids in order. */
  fields: Partial<Record<HighlightSetField, unknown>>;
  cover?: Omit<PostMedia, "index"> | null;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function isEmpty(v: unknown): boolean {
  return v === null || v === undefined;
}

function setOps<F extends string>(fields: readonly F[], before: Partial<Record<F, unknown>> | null, after: Partial<Record<F, unknown>>): Op[] {
  const ops: Op[] = [];
  for (const field of fields) {
    const to = after[field] ?? null;
    if (before === null) {
      // A create sends every non-null field from null.
      if (isEmpty(to)) continue;
      ops.push({ op: "set", field, from: null, to });
      continue;
    }
    if (!(field in after)) continue;
    const from = before[field] ?? null;
    if (sameJson(from, to)) continue;
    ops.push({ op: "set", field, from, to });
  }
  return ops;
}

/** Order-preserving, de-duplicated difference a \ b. */
function minus(a: string[], b: string[]): string[] {
  const drop = new Set(b);
  return [...new Set(a)].filter((x) => !drop.has(x));
}

function mediaOp(field: "post_media" | "highlight_cover", m: Omit<PostMedia, "index"> & { index?: number }): Op {
  return {
    op: "media",
    field,
    sha256: m.sha256,
    key: m.key,
    mime: m.mime,
    width: m.width,
    height: m.height,
    quality: m.quality,
    ...(m.replaces ? { replaces: m.replaces } : {}),
    ...(m.index !== undefined ? { index: m.index } : {}),
  };
}

const LIST_FIELDS: Record<(typeof ADD_REMOVE_FIELDS.post)[number], keyof PostState> = {
  coauthors: "coauthors",
  tags: "tags",
  seen_by: "seenBy",
  mentioned_accounts: "mentioned",
};

/**
 * Ops that take a post from `before` to `after`. `before` null = create: every non-null field as
 * `set` from null, every list entry as `add`. Order: set (POST_SET_FIELDS order), add, remove,
 * upsert, media (by index). Returns [] when nothing changed.
 */
export function diffPost(before: PostState | null, after: PostState): Op[] {
  const ops: Op[] = setOps(POST_SET_FIELDS, before ? before.fields : null, after.fields);

  const adds: Op[] = [];
  const removes: Op[] = [];
  for (const field of ADD_REMOVE_FIELDS.post) {
    const key = LIST_FIELDS[field];
    const was = (before?.[key] as string[] | undefined) ?? [];
    const now = after[key] as string[];
    const added = minus(now, was);
    if (added.length) adds.push({ op: "add", field, ids: added });
    // Viewers never leave a story's "Seen by": seen_by is add-only.
    if (field === "seen_by") continue;
    const removed = minus(was, now);
    if (removed.length) removes.push({ op: "remove", field, ids: removed });
  }
  ops.push(...adds, ...removes);

  const oldComments = new Map((before?.comments ?? []).map((c) => [c.id, c]));
  const changedComments = after.comments.filter((c) => !sameJson(oldComments.get(c.id), c));
  if (changedComments.length) {
    ops.push({ op: "upsert", field: "comments", rows: changedComments.map((c) => ({ ...c })) });
  }

  const oldMedia = new Map((before?.media ?? []).map((m) => [m.index, m.sha256]));
  const changedMedia = after.media.filter((m) => oldMedia.get(m.index) !== m.sha256).sort((a, b) => a.index - b.index);
  for (const m of changedMedia) ops.push(mediaOp("post_media", m));

  return ops;
}

/** Ops that take a highlight from `before` to `after` (set fields, then the cover). [] when unchanged. */
export function highlightOps(before: HighlightState | null, after: HighlightState): Op[] {
  const ops = setOps(HIGHLIGHT_SET_FIELDS, before ? before.fields : null, after.fields);
  // `items` is a list: an empty list on a create still says "no items", but sending it adds nothing.
  if (after.cover && after.cover.sha256 !== before?.cover?.sha256) ops.push(mediaOp("highlight_cover", after.cover));
  return ops;
}

/**
 * DECISION: Centrifuge stores mentioned_accounts as the strings PRM sends (sub-plan 3). Each entry is
 * "<imageIndex>:<username>" so the slide a mention was on survives the round trip.
 */
export function encodeMention(imageIndex: number, username: string): string {
  return `${imageIndex}:${username}`;
}

export function decodeMention(s: string): { imageIndex: number; username: string } | null {
  const m = /^(\d+):(.+)$/.exec(s);
  if (!m) return null;
  const username = m[2].trim();
  if (!username) return null;
  return { imageIndex: Number(m[1]), username };
}

function parseUuidBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ""), "hex");
}

/** RFC 4122 v5 (SHA-1), the same construction the protocol uses for analysisEntityId. */
function uuidv5(name: string, namespace: string): string {
  const hash = createHash("sha1").update(parseUuidBytes(namespace)).update(Buffer.from(name, "utf8")).digest().subarray(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** B11: the Centrifuge id of a comment, stable for the same post and Instagram comment id. */
export function commentCfId(postCfId: string, instagramCommentId: string): string {
  return uuidv5(`${postCfId}:${instagramCommentId}`, ANALYSIS_NAMESPACE);
}
