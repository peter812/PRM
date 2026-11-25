import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { photos, socialAccountPosts } from "@shared/schema";
import { db } from "../../../server/db";
import { attachPulledHighlightCover, attachPulledPostMedia } from "../../../server/centrifuge/posts-apply";
import { insertAccount, insertPhoto, insertPost, resetDb } from "../../helpers/db";

describe("pulled post media (sub-plan 22)", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("returns false while the post isn't here, so the job retries", async () => {
    const photo = await insertPhoto({});
    const ok = await attachPulledPostMedia({
      postId: "00000000-0000-4000-8000-0000000000aa",
      index: 0,
      sha256: "a".repeat(64),
      s3Url: "https://example.invalid/a.jpg",
      photoId: photo.id,
    });
    expect(ok).toBe(false);
  });

  it("puts the copy at its slide index and tags the photo with the slide", async () => {
    const post = await insertPost({ socialAccountId: (await insertAccount()).id, content: JSON.stringify(["x0"]) });
    const photo = await insertPhoto({});
    const ok = await attachPulledPostMedia({ postId: post.id, index: 2, sha256: "b".repeat(64), s3Url: "https://example.invalid/b.jpg", photoId: photo.id });
    expect(ok).toBe(true);
    const [row] = await db.select().from(socialAccountPosts).where(eq(socialAccountPosts.id, post.id));
    expect(JSON.parse(row.content!)).toEqual(["x0", null, "https://example.invalid/b.jpg"]);
    const [p] = await db.select().from(photos).where(eq(photos.id, photo.id));
    expect(p.prmLocation).toBe(`post:${post.id}`);
    expect((p.ogMetadata as { slide?: number }).slide).toBe(2);
  });

  it("a highlight cover is accepted only once the set exists", async () => {
    const ok = await attachPulledHighlightCover({ highlightId: "00000000-0000-4000-8000-0000000000bb", sha256: "c".repeat(64), s3Url: "u", photoId: "p" });
    expect(ok).toBe(false);
  });
});
