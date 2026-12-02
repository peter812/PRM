import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Op } from "@centrifuge/protocol";
import {
  centrifugeOutbox,
  instagramHighlightMemberships,
  instagramHighlights,
  socialAccountPosts,
  socialPostComments,
} from "@shared/schema";
import { db } from "../../../server/db";
import { applyHighlightCommit, applyPostCommit } from "../../../server/centrifuge/posts-apply";
import { STATE_KEYS, setState } from "../../../server/centrifuge/state";
import { insertAccount, insertPost, resetDb } from "../../helpers/db";
import { isolateEnv } from "../../helpers/fake";

const POST_CF = "11111111-1111-4111-8111-111111111111";
const HL_CF = "22222222-2222-4222-8222-222222222222";
let seq = 0;

/** A StoredCommit as the pull loop hands it over. account_id is left out: the caller passes the local account. */
function commit(p: { entityType: "post" | "highlight"; entityId: string; ops: Op[]; observedAt: string; create: boolean }) {
  seq += 1;
  return {
    hash: `h${seq}`.padEnd(64, "0"),
    parentHash: p.create ? null : `p${seq}`.padEnd(64, "0"),
    entityType: p.entityType,
    entityId: p.entityId,
    ops: p.ops,
    observedAt: p.observedAt,
    source: "extension",
    authorInstance: "33333333-3333-4333-8333-333333333333",
    authorNickname: "peer",
    accountId: null,
    seq,
    acceptedAt: p.observedAt,
    chainPrevHash: null,
  } as never;
}

describe("pull: posts and highlights (sub-plan 22)", () => {
  isolateEnv();

  beforeEach(async () => {
    await resetDb();
    process.env.CENTRIFUGE_ENABLED = "true";
    await setState(STATE_KEYS.shareMode, "all");
  });

  it("a create makes the post under the importer's id, adopts the Centrifuge id, and queues nothing", async () => {
    const acct = await insertAccount({ isPrivate: false });
    await db.transaction((tx) =>
      applyPostCommit(
        tx,
        commit({
          entityType: "post",
          entityId: POST_CF,
          create: true,
          observedAt: "2026-01-01T00:00:00.000Z",
          ops: [
            { op: "set", field: "platform_pk", from: null, to: "555" },
            { op: "set", field: "post_type", from: null, to: "post" },
            { op: "set", field: "like_count", from: null, to: 10 },
          ],
        }),
        acct.id,
      ),
    );
    const [row] = await db.select().from(socialAccountPosts).where(eq(socialAccountPosts.centrifugeId, POST_CF));
    expect(row).toBeTruthy();
    expect(row.socialAccountId).toBe(acct.id);
    expect(row.instagramPk).toBe("555");
    expect(row.likeCount).toBe(10);
    expect(row.headCommitHash).toBeTruthy();
    expect(await db.select().from(centrifugeOutbox)).toHaveLength(0);
  });

  it("B9: an older observation does not overwrite a newer one", async () => {
    const acct = await insertAccount({ isPrivate: false });
    const post = await insertPost({ socialAccountId: acct.id, instagramPk: "1", likeCount: 50 });
    await db
      .update(socialAccountPosts)
      .set({ centrifugeId: POST_CF, cfFieldObservedAt: { like_count: "2026-02-01T00:00:00.000Z" } })
      .where(eq(socialAccountPosts.id, post.id));
    const set = (to: number, observedAt: string) =>
      db.transaction((tx) =>
        applyPostCommit(tx, commit({ entityType: "post", entityId: POST_CF, create: false, observedAt, ops: [{ op: "set", field: "like_count", from: null, to }] }), acct.id),
      );
    await set(5, "2026-01-01T00:00:00.000Z");
    let [row] = await db.select().from(socialAccountPosts).where(eq(socialAccountPosts.id, post.id));
    expect(row.likeCount).toBe(50);
    await set(70, "2026-03-01T00:00:00.000Z");
    [row] = await db.select().from(socialAccountPosts).where(eq(socialAccountPosts.id, post.id));
    expect(row.likeCount).toBe(70);
    expect(row.cfFieldObservedAt.like_count).toBe("2026-03-01T00:00:00.000Z");
  });

  it("a change to a post PRM never got the create for is dropped", async () => {
    const acct = await insertAccount({ isPrivate: false });
    await db.transaction((tx) =>
      applyPostCommit(
        tx,
        commit({ entityType: "post", entityId: POST_CF, create: false, observedAt: "2026-01-01T00:00:00.000Z", ops: [{ op: "set", field: "like_count", from: 1, to: 2 }] }),
        acct.id,
      ),
    );
    expect(await db.select().from(socialAccountPosts)).toHaveLength(0);
  });

  it("B11: comments upsert by Instagram comment id", async () => {
    const acct = await insertAccount({ isPrivate: false });
    const post = await insertPost({ socialAccountId: acct.id, instagramPk: "2" });
    await db.update(socialAccountPosts).set({ centrifugeId: POST_CF }).where(eq(socialAccountPosts.id, post.id));
    const row = (likes: number) => ({ id: "c", platform_comment_id: "9001", username: "amy", text: "nice", like_count: likes, posted_at: null });
    for (const likes of [1, 4]) {
      await db.transaction((tx) =>
        applyPostCommit(
          tx,
          commit({ entityType: "post", entityId: POST_CF, create: false, observedAt: "2026-01-01T00:00:00.000Z", ops: [{ op: "upsert", field: "comments", rows: [row(likes)] }] }),
          acct.id,
        ),
      );
    }
    const comments = await db.select().from(socialPostComments).where(eq(socialPostComments.postId, post.id));
    expect(comments).toHaveLength(1);
    expect(comments[0].likeCount).toBe(4);
  });

  it("a highlight create and a reorder map post ids to story pks", async () => {
    const acct = await insertAccount({ isPrivate: false });
    const a = await insertPost({ socialAccountId: acct.id, instagramPk: "s1", postType: "story" });
    const b = await insertPost({ socialAccountId: acct.id, instagramPk: "s2", postType: "story" });
    const items = (ids: string[]) => ({ op: "set" as const, field: "items", from: null, to: ids });
    await db.transaction((tx) =>
      applyHighlightCommit(
        tx,
        commit({
          entityType: "highlight",
          entityId: HL_CF,
          create: true,
          observedAt: "2026-01-01T00:00:00.000Z",
          ops: [{ op: "set", field: "platform_highlight_id", from: null, to: "17890" }, { op: "set", field: "title", from: null, to: "Trips" }, items([a.id, b.id])],
        }),
        acct.id,
      ),
    );
    const [set] = await db.select().from(instagramHighlights).where(eq(instagramHighlights.centrifugeId, HL_CF));
    expect(set.title).toBe("Trips");
    expect(set.instagramId).toBe("17890");
    const open = async () =>
      (
        await db
          .select()
          .from(instagramHighlightMemberships)
          .where(eq(instagramHighlightMemberships.highlightId, set.id))
          .orderBy(asc(instagramHighlightMemberships.position))
      )
        .filter((m) => !m.leftSeenAt)
        .map((m) => m.storyPk);
    expect(await open()).toEqual(["s1", "s2"]);

    await db.transaction((tx) =>
      applyHighlightCommit(tx, commit({ entityType: "highlight", entityId: HL_CF, create: false, observedAt: "2026-01-02T00:00:00.000Z", ops: [items([b.id])] }), acct.id),
    );
    expect(await open()).toEqual(["s2"]);
    expect(await db.select().from(centrifugeOutbox)).toHaveLength(0);
  });
});
