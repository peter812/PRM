// The commits behind one social_account_history entry, summarised for the history tab.
// An entry's commits are the outbox rows tagged with its id (account create/set) or with its
// ingest run's batchId (follow batch, posts). Ops are summarised here so the client never
// receives a follow batch's id arrays.
import { inArray, or, sql, asc } from "drizzle-orm";
import { db } from "../db";
import { centrifugeOutbox, socialAccountPosts, type SocialAccountHistory, type SocialAccountHistoryDelta } from "@shared/schema";

export type HistoryCommit = {
  /** Commit hash once Centrifuge accepted it; null while queued or after a failure. */
  hash: string | null;
  outboxId: number;
  status: string;
  title: string;
  summary: string | null;
  link: string | null;
};

// A `checked` op has a scope and no field.
type AnyOp = { op: string; field?: string; scope?: string; to?: unknown; ids?: unknown[]; rows?: unknown[] };

const n = (v: number) => v.toLocaleString();

function followSummary(ops: AnyOp[]): { title: string; summary: string } {
  const titles: string[] = [];
  const parts: string[] = [];
  for (const o of ops) {
    const count = o.ids?.length ?? 0;
    const added = o.op === "add";
    titles.push(`${o.field === "followers" ? "Followers" : "Following"} ${added ? "added" : "removed"}`);
    parts.push(`${added ? "+" : "−"}${n(count)} ${o.field}`);
  }
  return { title: titles.join(", "), summary: parts.join(", ") };
}

function fieldList(ops: AnyOp[]): string | null {
  const fields = [...new Set(ops.flatMap((o) => (o.field ? [o.field.replace(/_/g, " ")] : [])))];
  return fields.length ? fields.join(", ") : null;
}

function describe(
  draft: { entityType: string; localEntityId: string; isCreate?: boolean; ops: AnyOp[] },
  postAccount: Map<string, string>,
): Pick<HistoryCommit, "title" | "summary" | "link"> {
  const { ops } = draft;
  switch (draft.entityType) {
    case "follow_batch":
      return { ...followSummary(ops), link: null };
    case "post": {
      const accountId = postAccount.get(draft.localEntityId);
      const link = accountId ? `/social-accounts/${accountId}?postId=${draft.localEntityId}` : null;
      if (draft.isCreate) return { title: "Post added", summary: null, link };
      const del = ops.find((o) => o.op === "set" && o.field === "is_deleted");
      if (del) return { title: del.to ? "Post deleted" : "Post restored", summary: null, link };
      return { title: "Post updated", summary: fieldList(ops), link };
    }
    case "highlight":
      return { title: draft.isCreate ? "Highlight added" : "Highlight updated", summary: draft.isCreate ? null : fieldList(ops), link: null };
    case "analysis":
      return { title: "Analysis", summary: fieldList(ops), link: null };
    case "social_account": {
      if (draft.isCreate) {
        const stub = ops.some((o) => o.field === "is_stub" && o.to === true);
        return { title: stub ? "Stub account created" : "Account created", summary: null, link: null };
      }
      const changes = ops.filter((o) => o.op !== "checked");
      if (changes.length === 0) {
        return { title: "Checked, nothing new", summary: ops.map((o) => o.scope).join(", ") || null, link: null };
      }
      if (changes.every((o) => o.op === "media")) return { title: "Profile image changed", summary: null, link: null };
      if (changes.every((o) => o.field === "sent_notes")) {
        return { title: "Notes updated", summary: `${n(changes[0].rows?.length ?? 0)} notes`, link: null };
      }
      return { title: "Profile updated", summary: fieldList(ops), link: null };
    }
    default:
      return { title: draft.entityType.replace(/_/g, " "), summary: fieldList(ops), link: null };
  }
}

export async function getHistoryCommits(
  entry: Pick<SocialAccountHistory, "id" | "batchId" | "commitHash" | "origin" | "delta">,
): Promise<HistoryCommit[]> {
  // Posts are written (and their commits queued) one request at a time, before the posts
  // entry exists, so they carry no batchId. They're matched through the entry's delta instead:
  // the create commit of each post it added, the is_deleted commit of each post it deleted.
  const delta = (entry.delta ?? {}) as SocialAccountHistoryDelta;
  const postsAdded = delta.postsAdded ?? [];
  const postsDeleted = delta.postsDeleted ?? [];
  const postMatch = [];
  if (postsAdded.length) {
    postMatch.push(sql`(${centrifugeOutbox.commit}->>'entityType' = 'post' AND ${centrifugeOutbox.commit}->>'isCreate' = 'true' AND ${inArray(centrifugeOutbox.localEntityId, postsAdded)})`);
  }
  if (postsDeleted.length) {
    postMatch.push(sql`(${centrifugeOutbox.commit}->>'entityType' = 'post' AND ${inArray(centrifugeOutbox.localEntityId, postsDeleted)} AND ${centrifugeOutbox.commit}->'ops' @> '[{"op":"set","field":"is_deleted","to":true}]'::jsonb)`);
  }

  const rows = await db
    .select({
      id: centrifugeOutbox.id,
      status: centrifugeOutbox.status,
      commit: centrifugeOutbox.commit,
      result: centrifugeOutbox.result,
    })
    .from(centrifugeOutbox)
    .where(
      or(
        sql`${centrifugeOutbox.commit}->>'historyId' = ${entry.id}`,
        sql`${centrifugeOutbox.commit}->>'batchId' = ${entry.batchId}`,
        ...postMatch,
      ),
    )
    .orderBy(asc(centrifugeOutbox.id));

  const drafts = rows.map((r) => r.commit as { entityType: string; localEntityId: string; isCreate?: boolean; ops: AnyOp[] });
  const postIds = [...new Set(drafts.filter((d) => d.entityType === "post").map((d) => d.localEntityId))];
  const postAccount = new Map<string, string>();
  if (postIds.length) {
    const posts = await db
      .select({ id: socialAccountPosts.id, accountId: socialAccountPosts.socialAccountId })
      .from(socialAccountPosts)
      .where(inArray(socialAccountPosts.id, postIds));
    for (const p of posts) postAccount.set(p.id, p.accountId);
  }

  const commits = rows.map((r, i): HistoryCommit => ({
    hash: (r.result as { hash?: string } | null)?.hash ?? null,
    outboxId: r.id,
    status: r.status,
    ...describe(drafts[i], postAccount),
  }));

  // A pulled entry was written by another instance: its one commit never passed through our outbox.
  if (commits.length === 0 && entry.commitHash) {
    commits.push({
      hash: entry.commitHash,
      outboxId: 0,
      status: entry.origin === "remote" ? "pulled" : "sent",
      title: "Account change",
      summary: null,
      link: null,
    });
  }
  return commits;
}
