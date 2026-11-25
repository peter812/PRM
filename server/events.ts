// Event producers: write rows to the events table when something changes that
// the user and external agents should know about. One deleted post is one
// event; several from the same check are a parent with one sub-event per post.
import { eq, inArray } from "drizzle-orm";
import {
  events,
  socialAccountPosts,
  socialAccounts,
  type EventLogEntry,
  type InsertEvent,
  type IssueKind,
  type ProfileImageChange,
  type SocialAccount,
} from "@shared/schema";
import { db } from "./db";
import { notifySms } from "./sms";
import type { DbExec } from "./centrifuge/db-exec";

export function logEntry(action: string, extra: Partial<EventLogEntry> = {}): EventLogEntry {
  return { at: new Date().toISOString(), action, ...extra };
}

export function nextStepsXml(...steps: string[]) {
  return `<nextSteps>\n${steps.map((s) => `  <step>${s}</step>`).join("\n")}\n</nextSteps>`;
}

const POST_EVENTS = {
  deleted: {
    one: "instagram_post_deleted",
    many: "instagram_posts_deleted",
    title: "Instagram post deleted",
    verb: "removed",
    sms: "deleted",
    severity: "warning",
    nextSteps: nextStepsXml("Check whether the post was archived or deleted", "Keep the saved copy in post history"),
  },
  undeleted: {
    one: "instagram_post_undeleted",
    many: "instagram_posts_undeleted",
    title: "Instagram post back",
    verb: "has back",
    sms: "restored",
    severity: "info",
    nextSteps: nextStepsXml("Check whether the post was unarchived or an earlier scan missed it"),
  },
} as const;

/** A posts check marked these posts deleted: raise the instagram_post_deleted event(s). */
export const recordPostsDeletedEvents = (account: EventAccount, postIds: string[]) => recordPostEvents(account, postIds, "deleted");

/** A posts check saw these deleted-marked posts again and cleared the flag: raise the instagram_post_undeleted event(s). */
export const recordPostsUndeletedEvents = (account: EventAccount, postIds: string[]) => recordPostEvents(account, postIds, "undeleted");

type EventAccount = Pick<SocialAccount, "id" | "username" | "ownerUuid">;

async function recordPostEvents(account: EventAccount, postIds: string[], kind: keyof typeof POST_EVENTS): Promise<void> {
  if (postIds.length === 0) return;
  const k = POST_EVENTS[kind];
  const posts = await db
    .select({
      postId: socialAccountPosts.id,
      postType: socialAccountPosts.postType,
      instagramPk: socialAccountPosts.instagramPk,
      caption: socialAccountPosts.description,
      postedAt: socialAccountPosts.postedAt,
    })
    .from(socialAccountPosts)
    .where(inArray(socialAccountPosts.id, postIds));

  const links = {
    category: "social" as const,
    severity: k.severity,
    socialAccountIds: [account.id],
    personIds: account.ownerUuid ? [account.ownerUuid] : [],
  };
  const postEvent = (p: (typeof posts)[number]): InsertEvent => ({
    type: k.one,
    title: k.title,
    subTitle: `@${account.username} ${k.verb} a ${p.postType}${p.postedAt ? ` from ${p.postedAt.toISOString().slice(0, 10)}` : ""}`,
    log: [logEntry("created", { data: p })],
    ...links,
  });

  notifySms(k.severity, `instagram: ${account.username}`, posts.length === 1 ? `${k.sms} a post` : `${k.sms} ${posts.length} posts`);
  if (posts.length === 1) {
    await db.insert(events).values({ ...postEvent(posts[0]), nextSteps: k.nextSteps });
    return;
  }
  await db.transaction(async (tx) => {
    const [parent] = await tx
      .insert(events)
      .values({
        type: k.many,
        title: `${posts.length} ${k.title.replace("post", "posts")}`,
        subTitle: `@${account.username} ${k.verb} ${posts.length} posts`,
        nextSteps: k.nextSteps,
        log: [logEntry("created", { data: { postIds: posts.map((p) => p.postId) } })],
        ...links,
      })
      .returning({ id: events.id });
    await tx.insert(events).values(posts.map((p) => ({ ...postEvent(p), parentEventId: parent.id })));
  });
}

// ── Social account events ──────────────────────────────────────────────────

export const SOCIAL_EVENT_TYPES = {
  bioChanged: "social_bio_changed",
  imageChanged: "social_profile_image_changed",
  accountIssue: "social_account_issue",
} as const;

/** Image changes that are a different picture; "added" (none before) and "improved" (same picture, bigger) are not. */
const NEW_PICTURE: ReadonlySet<ProfileImageChange> = new Set(["updated_lq", "updated_lq_to_hq", "updated_hq_to_lq", "updated_hq"]);

async function accountLinks(exec: DbExec, accountId: string) {
  const [a] = await exec
    .select({ username: socialAccounts.username, ownerUuid: socialAccounts.ownerUuid })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, accountId));
  if (!a) return null;
  return { username: a.username, socialAccountIds: [accountId], personIds: a.ownerUuid ? [a.ownerUuid] : [] };
}

/**
 * A profile check found a new bio and/or a new picture: raise one Change event
 * for each. Callers skip first captures and hand edits. A bio we never knew
 * before (previous null) is first sight, not a change, so it raises nothing.
 */
export async function recordProfileChangeEvents(
  exec: DbExec,
  accountId: string,
  change: {
    historyId?: string;
    bio?: { previous: string | null; next: string | null };
    image?: { previousUrl: string | null; nextUrl: string | null; imageChange: ProfileImageChange | null | undefined };
  },
): Promise<void> {
  const bio = change.bio && change.bio.previous ? change.bio : undefined;
  const image = change.image?.imageChange && NEW_PICTURE.has(change.image.imageChange) ? change.image : undefined;
  if (!bio && !image) return;

  const links = await accountLinks(exec, accountId);
  if (!links) return;
  const { username, ...ids } = links;
  const rows: InsertEvent[] = [];
  if (bio) {
    rows.push({
      type: SOCIAL_EVENT_TYPES.bioChanged,
      category: "social",
      severity: "change",
      title: "Bio changed",
      subTitle: `@${username} changed their bio`,
      log: [logEntry("created", { data: { historyId: change.historyId, previousBio: bio.previous, newBio: bio.next } })],
      ...ids,
    });
  }
  if (image) {
    rows.push({
      type: SOCIAL_EVENT_TYPES.imageChanged,
      category: "social",
      severity: "change",
      title: "Profile picture changed",
      subTitle: `@${username} changed their profile picture`,
      log: [
        logEntry("created", {
          data: {
            historyId: change.historyId,
            previousImageUrl: image.previousUrl,
            newImageUrl: image.nextUrl,
            imageChange: image.imageChange,
          },
        }),
      ],
      ...ids,
    });
  }
  await exec.insert(events).values(rows);
  if (bio) notifySms("change", `instagram: ${username}`, "changed bio");
  if (image) notifySms("change", `instagram: ${username}`, "changed profile picture");
}

const ISSUE_EVENTS: Record<IssueKind, { title: string; verb: string; nextSteps: string }> = {
  not_found: {
    title: "Account not found",
    verb: "could not be found",
    nextSteps: nextStepsXml(
      "Check whether the account was renamed, deactivated or banned",
      "Rename, dismiss or delete it on /social-accounts/issues",
    ),
  },
  private: {
    title: "Account went private",
    verb: "is private",
    nextSteps: nextStepsXml("Follow the account and re-check, or dismiss it on /social-accounts/issues"),
  },
};

/** A tracking job hit a wall that opened a new issue (not a repeat of an open one): raise a Warning. */
export async function recordAccountIssueEvent(accountId: string, kind: IssueKind, job: { id: string; kind: string }): Promise<void> {
  const links = await accountLinks(db, accountId);
  if (!links) return;
  const { username, ...ids } = links;
  const k = ISSUE_EVENTS[kind];
  await db.insert(events).values({
    type: SOCIAL_EVENT_TYPES.accountIssue,
    category: "social",
    severity: "warning",
    title: k.title,
    subTitle: `@${username} ${k.verb}`,
    nextSteps: k.nextSteps,
    log: [logEntry("created", { data: { issueKind: kind, jobId: job.id, jobKind: job.kind } })],
    ...ids,
  });
  notifySms("warning", `instagram: ${username}`, k.verb);
}
