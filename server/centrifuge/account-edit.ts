// Account edits from the PATCH route (PLAN §7.2). A type change or a hand-edited nickname or
// username chains onto the head the user saw, and is pushed before anything is saved locally.
import type { PushResult, StoredCommit } from "@centrifuge/protocol";
import type { SocialAccount } from "@shared/schema";
import type { ProfileImageOutcome } from "../profile-image";
import { imageOpFor } from "../social-account-history";
import { accountSetDraft } from "./commit-builder";
import { centrifugeEnabled } from "./config";
import { isOnCentrifuge } from "./ids";
import { pushEditNow } from "./push-worker";
import { mayPushAccount } from "./share";
import { CentrifugeUnreachableError } from "./transport";

/** Body fields that make a PATCH an edit rather than an observation. */
const EDIT_FIELDS = ["typeId", "nickname", "username"] as const;

export type AccountEditOutcome =
  /** Not an edit, or Centrifuge is off, or the account isn't on Centrifuge yet: save as usual. */
  | { kind: "local" }
  /** Pushed. Save locally with skipCommit, since the commit already went. */
  | { kind: "pushed"; result: PushResult }
  | { kind: "conflict"; head: StoredCommit }
  | { kind: "unreachable"; message: string }
  | { kind: "failed"; result: PushResult };

export async function pushAccountEdit(p: {
  id: string;
  existing: SocialAccount;
  fields: Record<string, unknown>;
  image?: ProfileImageOutcome | null;
  expectedHeadHash?: string | null;
}): Promise<AccountEditOutcome> {
  if (!centrifugeEnabled()) return { kind: "local" };
  const touchesEdit = EDIT_FIELDS.some(
    (f) => f in p.fields && JSON.stringify(p.fields[f] ?? null) !== JSON.stringify(p.existing[f] ?? null),
  );
  if (!touchesEdit) return { kind: "local" };
  if (!(await isOnCentrifuge(p.id)) || !(await mayPushAccount(p.id))) return { kind: "local" };

  // The edit carries every shared field this PATCH changes, so the local save can skip its commit.
  const set = accountSetDraft({
    localId: p.id,
    before: p.existing,
    after: p.fields as Partial<SocialAccount>,
    source: "manual",
    observedAt: new Date(),
  });
  const imageOp = imageOpFor(p.image, p.existing.imageSha256);
  const ops = [...(set?.ops ?? []), ...(imageOp ? [imageOp] : [])];
  if (ops.length === 0) return { kind: "local" };

  const expected =
    typeof p.expectedHeadHash === "string" || p.expectedHeadHash === null
      ? p.expectedHeadHash
      : (p.existing.headCommitHash ?? null);

  let result: PushResult;
  try {
    result = await pushEditNow({
      entityType: "social_account",
      entityId: p.id,
      localEntityId: p.id,
      source: "manual",
      observedAt: new Date().toISOString(),
      expectedParentHash: expected,
      ops,
    });
  } catch (err) {
    if (err instanceof CentrifugeUnreachableError) return { kind: "unreachable", message: err.message };
    throw err;
  }

  if (result.status === "accepted" || result.status === "duplicate") return { kind: "pushed", result };
  if (result.status === "conflict") return { kind: "conflict", head: result.head };
  return { kind: "failed", result };
}
