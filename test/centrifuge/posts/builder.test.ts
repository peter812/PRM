import { describe, expect, it } from "vitest";
import {
  commentCfId,
  decodeMention,
  diffPost,
  encodeMention,
  highlightOps,
  type PostState,
} from "../../../server/centrifuge/post-builder";

const base = (): PostState => ({
  fields: { account_id: "a1", platform_pk: "pk1", post_type: "post", like_count: 3, is_deleted: false },
  coauthors: [],
  tags: [],
  mentioned: [],
  seenBy: [],
  comments: [],
  media: [],
});

describe("post-builder", () => {
  it("a create sends every non-null field and every list entry", () => {
    const after = { ...base(), tags: ["t1"], mentioned: [encodeMention(0, "bob")] };
    const ops = diffPost(null, after);
    expect(ops.filter((o) => o.op === "set").map((o) => (o as { field: string }).field)).toEqual([
      "account_id",
      "platform_pk",
      "post_type",
      "like_count",
      "is_deleted",
    ]);
    expect(ops).toContainEqual({ op: "add", field: "tags", ids: ["t1"] });
    expect(ops).toContainEqual({ op: "add", field: "mentioned_accounts", ids: ["0:bob"] });
  });

  it("an unchanged post gives no ops; one changed like count gives one set", () => {
    expect(diffPost(base(), base())).toEqual([]);
    const after = base();
    after.fields.like_count = 4;
    expect(diffPost(base(), after)).toEqual([{ op: "set", field: "like_count", from: 3, to: 4 }]);
  });

  it("seen_by is add-only; other lists remove", () => {
    const before = { ...base(), seenBy: ["v1"], tags: ["t1"] };
    const after = { ...base(), seenBy: [], tags: [] };
    expect(diffPost(before, after)).toEqual([{ op: "remove", field: "tags", ids: ["t1"] }]);
  });

  it("comments upsert only when changed; media compares sha per index", () => {
    const c = { id: "c1", platform_comment_id: "1", username: "u", text: "hi", like_count: 0, posted_at: null };
    const m = { index: 0, sha256: "a".repeat(64), key: "k", mime: "image/jpeg", width: 1, height: 1, quality: "lq" as const };
    const before = { ...base(), comments: [c], media: [m] };
    const after = { ...base(), comments: [{ ...c, like_count: 2 }], media: [m, { ...m, index: 1, sha256: "b".repeat(64) }] };
    const ops = diffPost(before, after);
    expect(ops.map((o) => o.op)).toEqual(["upsert", "media"]);
    expect((ops[1] as { index: number }).index).toBe(1);
  });

  it("highlight items change is one set", () => {
    const ops = highlightOps({ fields: { items: ["p1", "p2"] } }, { fields: { items: ["p2", "p1"] } });
    expect(ops).toEqual([{ op: "set", field: "items", from: ["p1", "p2"], to: ["p2", "p1"] }]);
  });

  it("mentions round-trip and comment ids are stable", () => {
    expect(decodeMention(encodeMention(2, "x_y"))).toEqual({ imageIndex: 2, username: "x_y" });
    expect(decodeMention("nope")).toBeNull();
    expect(commentCfId("00000000-0000-4000-8000-000000000001", "9")).toBe(commentCfId("00000000-0000-4000-8000-000000000001", "9"));
  });
});
