import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { centrifugeOutbox, instagramHighlightMemberships, instagramHighlights, socialAccountPosts } from "@shared/schema";
import { db } from "../../../server/db";
import type { StoredDraft } from "../../../server/centrifuge/commit-builder";
import {
  enqueueHighlightChanges,
  enqueuePostChanges,
  loadPostState,
  withPostChanges,
} from "../../../server/centrifuge/post-commits";
import { STATE_KEYS, setState } from "../../../server/centrifuge/state";
import { storage } from "../../../server/storage";
import { insertAccount, insertPost, resetDb } from "../../helpers/db";
import { isolateEnv } from "../../helpers/fake";

async function drafts() {
  const rows = await db.select().from(centrifugeOutbox).orderBy(asc(centrifugeOutbox.id));
  return rows.map((r) => r.commit as StoredDraft);
}

describe("push: posts and highlights (sub-plan 22)", () => {
  isolateEnv();

  beforeEach(async () => {
    await resetDb();
    process.env.CENTRIFUGE_ENABLED = "true";
    await setState(STATE_KEYS.shareMode, "all");
  });

  it("three new posts queue after the account create, in order", async () => {
    const acct = await insertAccount({ isPrivate: false });
    for (const pk of ["1", "2", "3"]) {
      await storage.createPost({ socialAccountId: acct.id, instagramPk: pk, postType: "post", likeCount: 1 } as never);
    }
    const d = await drafts();
    expect(d.map((x) => x.entityType)).toEqual(["social_account", "post", "post", "post"]);
    expect(d.slice(1).every((x) => x.isCreate)).toBe(true);
  });

  it("a changed like count is one commit with one set, stamped for B9", async () => {
    const acct = await insertAccount({ isPrivate: false });
    const post = await storage.createPost({ socialAccountId: acct.id, instagramPk: "9", postType: "post", likeCount: 1 } as never);
    await storage.updatePost(post.id, { likeCount: 5 });
    const last = (await drafts()).at(-1)!;
    expect(last.isCreate).toBeFalsy();
    expect(last.ops).toEqual([{ op: "set", field: "like_count", from: 1, to: 5 }]);
    const [row] = await db.select().from(socialAccountPosts).where(eq(socialAccountPosts.id, post.id));
    expect(row.cfFieldObservedAt.like_count).toBeTruthy();
  });

  it("a write that changes nothing queues nothing", async () => {
    const acct = await insertAccount({ isPrivate: false });
    const post = await storage.createPost({ socialAccountId: acct.id, instagramPk: "7", postType: "post" } as never);
    const n = (await drafts()).length;
    await storage.updatePost(post.id, { description: null });
    expect(await drafts()).toHaveLength(n);
  });

  it("off, share mode none, banned poster, or a pre-Centrifuge post: nothing queued", async () => {
    const pre = await insertPost({ socialAccountId: (await insertAccount({ isPrivate: false })).id });
    await db.transaction(async (tx) => {
      const before = await loadPostState(tx, pre.id);
      await tx.update(socialAccountPosts).set({ likeCount: 9 }).where(eq(socialAccountPosts.id, pre.id));
      await enqueuePostChanges(tx, { postId: pre.id, before, source: "manual", observedAt: new Date() });
    });
    const banned = await insertAccount({ isPrivate: false, bannedAt: new Date() });
    await storage.createPost({ socialAccountId: banned.id, instagramPk: "b", postType: "post" } as never);
    await setState(STATE_KEYS.shareMode, "none");
    await storage.createPost({ socialAccountId: (await insertAccount({ isPrivate: false })).id, instagramPk: "n", postType: "post" } as never);
    process.env.CENTRIFUGE_ENABLED = "false";
    await storage.createPost({ socialAccountId: (await insertAccount({ isPrivate: false })).id, instagramPk: "o", postType: "post" } as never);
    expect(await drafts()).toHaveLength(0);
  });

  it("a new tag link is one add on the post", async () => {
    const poster = await insertAccount({ isPrivate: false });
    const tagged = await insertAccount({ isPrivate: false });
    const post = await storage.createPost({ socialAccountId: poster.id, instagramPk: "t", postType: "post" } as never);
    await db.transaction((tx) =>
      withPostChanges(tx, [post.id], { source: "prm-stories", observedAt: new Date() }, async () => {
        const { socialAccountPostTags } = await import("@shared/schema");
        await tx.insert(socialAccountPostTags).values({ postId: post.id, socialAccountId: tagged.id });
      }),
    );
    const last = (await drafts()).filter((d) => d.entityType === "post").at(-1)!;
    expect(last.ops.map((o) => `${o.op}:${(o as { field: string }).field}`)).toEqual(["add:tags"]);
  });

  it("a new highlight queues a create whose items are the stories' post ids", async () => {
    const acct = await insertAccount({ isPrivate: false });
    const story = await storage.createPost({ socialAccountId: acct.id, instagramPk: "s1", postType: "story" } as never);
    await db.transaction(async (tx) => {
      const [set] = await tx
        .insert(instagramHighlights)
        .values({ socialAccountId: acct.id, instagramId: "h1", title: "Trips", color: "#000000" })
        .returning();
      await tx.insert(instagramHighlightMemberships).values({ highlightId: set.id, storyPk: "s1", position: 0 });
      await enqueueHighlightChanges(tx, { highlightId: set.id, before: null, source: "prm-stories", observedAt: new Date() });
    });
    const h = (await drafts()).find((d) => d.entityType === "highlight")!;
    expect(h.isCreate).toBe(true);
    expect(h.ops).toContainEqual({ op: "set", field: "items", from: null, to: [story.id] });
  });
});
