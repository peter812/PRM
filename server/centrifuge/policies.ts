import type { StoredCommit } from "@centrifuge/protocol";
import { eq } from "drizzle-orm";
import { socialAccounts } from "@shared/schema";
import {
  DEFAULT_PULL_POLICY,
  DEFAULT_SEND_POLICY,
  PULL_POLICIES,
  SEND_POLICIES,
  type CentrifugePolicies,
  type PullPolicy,
  type SendPolicy,
} from "@shared/centrifuge-policies";
import { db } from "../db";
import type { DbExec } from "./db-exec";
import { matchAccount, type MatchHint } from "./match";
import { getState, setState } from "./state";

/**
 * Local policies set on /settings/centrifuge (Policies section). They sit on top of the server's share and
 * pull modes from the handshake: the server's mode is the ceiling, these can only narrow it.
 */
export {
  DEFAULT_PULL_POLICY,
  DEFAULT_SEND_POLICY,
  PULL_POLICIES,
  SEND_POLICIES,
  type CentrifugePolicies,
  type PullPolicy,
  type SendPolicy,
} from "@shared/centrifuge-policies";

export const POLICY_KEYS = {
  send: "policy_send",
  pull: "policy_pull",
} as const;

function isSendPolicy(v: string | null): v is SendPolicy {
  return v !== null && (SEND_POLICIES as readonly string[]).includes(v);
}

function isPullPolicy(v: string | null): v is PullPolicy {
  return v !== null && (PULL_POLICIES as readonly string[]).includes(v);
}

export async function getSendPolicy(exec: DbExec = db): Promise<SendPolicy> {
  const v = await getState(POLICY_KEYS.send, exec);
  return isSendPolicy(v) ? v : DEFAULT_SEND_POLICY;
}

export async function getPullPolicy(exec: DbExec = db): Promise<PullPolicy> {
  const v = await getState(POLICY_KEYS.pull, exec);
  return isPullPolicy(v) ? v : DEFAULT_PULL_POLICY;
}

export async function getPolicies(exec: DbExec = db): Promise<CentrifugePolicies> {
  const [send, pull] = await Promise.all([getSendPolicy(exec), getPullPolicy(exec)]);
  return { send, pull };
}

export async function setPolicies(p: Partial<CentrifugePolicies>): Promise<void> {
  await db.transaction(async (tx) => {
    if (p.send) await setState(POLICY_KEYS.send, p.send, tx);
    if (p.pull) await setState(POLICY_KEYS.pull, p.pull, tx);
  });
}

/**
 * Whether the send policy lets PRM push an account (its create, its updates, its posts and highlights).
 * - none: nothing.
 * - update_public: public accounts that are already on Centrifuge (centrifuge_id set). No new accounts.
 * - public: public accounts, new or existing.
 * - all: every account.
 */
export function sendPolicyAllows(
  policy: SendPolicy,
  row: { isPrivate: boolean | null; centrifugeId: string | null },
): boolean {
  switch (policy) {
    case "none":
      return false;
    case "update_public":
      return row.isPrivate === false && row.centrifugeId !== null;
    case "public":
      return row.isPrivate === false;
    case "all":
      return true;
  }
}

/**
 * Stubs (neighbour accounts named by a follow batch or post) carry only type, username and pk.
 * DECISION: they are stopped only by "none". Under "update_public" a follow batch of an account already on
 * Centrifuge still needs its new neighbours to exist there, or the server rejects the batch.
 */
export function sendPolicyAllowsStubs(policy: SendPolicy): boolean {
  return policy !== "none";
}

/** Centrifuge account a pulled commit is about, or null (merge, unmerge, analysis with no account). */
export function commitAccountId(c: StoredCommit): string | null {
  return (
    c.accountId ?? (c.entityType === "social_account" || c.entityType === "follow_batch" ? c.entityId : null)
  );
}

function hintFromOps(c: StoredCommit): MatchHint {
  const hint: MatchHint = {};
  for (const op of c.ops) {
    if (op.op !== "set") continue;
    if (op.field === "type_slug" && typeof op.to === "string") hint.typeSlug = op.to;
    else if (op.field === "platform_user_id") hint.platformUserId = (op.to as string | null) ?? null;
    else if (op.field === "username") hint.username = (op.to as string | null) ?? null;
  }
  return hint;
}

/** The value a commit sets is_private to, or undefined when it doesn't set it. */
function setsIsPrivate(c: StoredCommit): boolean | null | undefined {
  for (const op of c.ops) {
    if (op.op === "set" && op.field === "is_private") return (op.to as boolean | null) ?? null;
  }
  return undefined;
}

/**
 * Whether the pull policy accepts a pulled commit. Called inside the commit's transaction, before it is applied;
 * a refused commit is skipped and the cursor moves past it (like a blocked one).
 * - none: never reached; runCycle doesn't pull at all.
 * - public: the local account is public, or the commit makes it public. A new account must arrive public.
 * - existing: the account already exists locally (matched by Centrifuge id, pk or username). No new accounts.
 * - all: everything.
 * Commits with no account (merge, unmerge, account-less analysis) are always accepted.
 * DECISION: a follow batch of an accepted account still brings its new neighbours in as stubs; dropping them
 * would leave the follow lists wrong.
 */
export async function pullPolicyAllows(tx: DbExec, c: StoredCommit, policy: PullPolicy): Promise<boolean> {
  if (policy === "all") return true;
  if (policy === "none") return false;

  const cfId = commitAccountId(c);
  if (!cfId) return true;

  // matchAccount links a local row found by pk or username (sets its centrifuge_id). That is right
  // whether or not the commit is then applied.
  const localId = await matchAccount(tx, cfId, c.entityType === "social_account" ? hintFromOps(c) : undefined);

  if (policy === "existing") return localId !== null;

  // public
  if (c.entityType === "social_account" && setsIsPrivate(c) === false) return true;
  if (!localId) return false;
  const [row] = await tx
    .select({ isPrivate: socialAccounts.isPrivate })
    .from(socialAccounts)
    .where(eq(socialAccounts.id, localId))
    .limit(1);
  return row?.isPrivate === false;
}
