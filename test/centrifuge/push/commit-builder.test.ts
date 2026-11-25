import { describe, expect, it } from "vitest";
import { validateCommitShape, type UnsignedCommit } from "@centrifuge/protocol";
import type { SocialAccount } from "@shared/schema";
import {
  accountCreateDraft,
  accountSetDraft,
  changedSentNotes,
  followBatchDraft,
  sentNotesUpsertOp,
  stubCreateDraft,
  type StoredDraft,
} from "../../../server/centrifuge/commit-builder";
import { slugToTypeId } from "../../../server/centrifuge/fields-map";

const ID = "00000000-0000-4000-8000-000000000001";
const observedAt = new Date("2026-01-02T03:04:05.000Z");

function toUnsigned(d: StoredDraft): UnsignedCommit {
  const { localEntityId: _l, expectedParentHash: _e, isCreate: _c, historyId: _h, ...rest } = d;
  return {
    ...rest,
    parentHash: null,
    authorInstance: "00000000-0000-4000-8000-0000000000aa",
    createdAt: observedAt.toISOString(),
  };
}

function row(p: Partial<SocialAccount> = {}): SocialAccount {
  return {
    id: ID,
    username: "alice",
    typeId: slugToTypeId("instagram"),
    nickname: "Alice",
    bio: null,
    location: null,
    accountUrl: "https://instagram.com/alice",
    isPrivate: false,
    joinedAt: new Date("2020-05-06T00:00:00.000Z"),
    followersCount: 10,
    followingCount: 20,
    interestLevel: "high",
    isStarred: true,
    ownerUuid: "00000000-0000-4000-8000-0000000000bb",
    aiBackendNotes: [{ text: "secret" }],
    ...p,
  } as unknown as SocialAccount;
}

const fieldsOf = (d: StoredDraft) => d.ops.map((o) => (o as { field: string }).field);

describe("commit-builder", () => {
  it("create draft has every non-null shared field and a valid shape", () => {
    const d = accountCreateDraft({ localId: ID, row: row(), source: "extension", observedAt });
    expect(d.isCreate).toBe(true);
    const fields = fieldsOf(d);
    expect(fields).toEqual(expect.arrayContaining(["username", "nickname", "account_url", "is_private", "joined_at", "type_slug"]));
    expect(fields).not.toContain("bio");
    expect(fields).not.toContain("location");
    expect(validateCommitShape(toUnsigned(d)).ok).toBe(true);
  });

  it("never includes local-only fields", () => {
    const d = accountCreateDraft({ localId: ID, row: row(), source: "extension", observedAt });
    const text = JSON.stringify(d);
    for (const local of ["interestLevel", "interest_level", "isStarred", "is_starred", "aiBackendNotes", "ownerUuid", "owner_uuid", "secret"]) {
      expect(text).not.toContain(local);
    }
  });

  it("converts joinedAt to ISO and typeId to a slug", () => {
    const d = accountCreateDraft({ localId: ID, row: row(), source: "extension", observedAt });
    const joined = d.ops.find((o) => (o as { field: string }).field === "joined_at") as { to: unknown };
    const type = d.ops.find((o) => (o as { field: string }).field === "type_slug") as { to: unknown };
    expect(joined.to).toBe("2020-05-06T00:00:00.000Z");
    expect(type.to).toBe("instagram");
  });

  it("set draft has only the changed fields with from/to", () => {
    const before = row();
    const d = accountSetDraft({
      localId: ID,
      before,
      after: { nickname: "Alice B", bio: null, followersCount: 10, interestLevel: "low" } as Partial<SocialAccount>,
      source: "extension",
      observedAt,
    });
    expect(d).not.toBeNull();
    expect(d!.ops).toEqual([{ op: "set", field: "nickname", from: "Alice", to: "Alice B" }]);
  });

  it("set draft is null when nothing changed", () => {
    const before = row();
    expect(
      accountSetDraft({ localId: ID, before, after: { nickname: "Alice", followersCount: 10 }, source: "extension", observedAt }),
    ).toBeNull();
  });

  it("stub draft has only the four stub fields", () => {
    const d = stubCreateDraft({ localId: ID, typeId: slugToTypeId("instagram")!, username: "bob", platformUserId: "123", observedAt });
    expect(fieldsOf(d).sort()).toEqual(["is_stub", "platform_user_id", "type_slug", "username"]);
    expect(validateCommitShape(toUnsigned(d)).ok).toBe(true);
  });

  it("follow batch only names directions with ids, and is null when empty", () => {
    const base = {
      localAccountId: ID,
      cfAccountId: "cf-1",
      followersRemoved: [],
      followingAdded: [],
      followingRemoved: [],
      source: "extension",
      observedAt,
      batchId: "00000000-0000-4000-8000-0000000000cc",
    };
    const d = followBatchDraft({ ...base, followersAdded: ["a", "b"] });
    expect(d!.entityId).toBe("cf-1");
    expect(d!.ops).toEqual([{ op: "add", field: "followers", ids: ["a", "b"] }]);
    expect(followBatchDraft({ ...base, followersAdded: [] })).toBeNull();
  });

  it("sent notes upsert by note id, and only changed notes are picked", () => {
    const a = { noteId: "n1", text: "hi", song: null, createdAt: "2026-01-01T00:00:00Z", seenAt: ["2026-01-01T00:00:00Z"] };
    const b = { ...a, noteId: "n2" };
    const changed = changedSentNotes([a] as never, [a, b] as never);
    expect(changed.map((n) => n.noteId)).toEqual(["n2"]);
    const op = sentNotesUpsertOp(changed) as { rows: Array<{ id: string }> };
    expect(op.rows[0].id).toBe("n2");
  });
});
