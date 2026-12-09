// Clears this instance's Centrifuge sync state, for when the Centrifuge server is wiped and the bootstrap
// is run again from here (`npm run centrifuge:reset-sync -- --yes`, then `npm run centrifuge:bootstrap`).
// Only sync bookkeeping goes: accounts, people, posts, photos, faces and local history rows stay, and so does
// the endpoint (url, instance uuid, private key), so the instance stays registered on the server.
import { sql } from "drizzle-orm";
import { db } from "../db";
import { POLICY_KEYS } from "./policies";
import { CONFIG_KEYS } from "./settings";
import { STATE_KEYS } from "./state";

/** centrifuge_sync_state keys that survive the reset. Every other key is sync state of the old server. */
export const KEPT_STATE_KEYS: readonly string[] = [
  // The endpoint and the instance's identity and signing key: the instance stays registered.
  ...Object.entries(CONFIG_KEYS)
    .filter(([name]) => name !== "syncedEndpoint")
    .map(([, key]) => key),
  // The user's own policies and display choice, not facts about the server.
  ...Object.values(POLICY_KEYS),
  STATE_KEYS.hideBannedResults,
  // Points at an open "sync is failing" Event; kept so the next successful sync marks that Event recovered.
  STATE_KEYS.syncFailingEventId,
];

const keptKeysSql = sql.join(
  KEPT_STATE_KEYS.map((k) => sql`${k}`),
  sql`, `,
);

/** Rows pulled from Centrifuge rather than written here. */
const REMOTE_HISTORY = sql`(origin = 'remote' OR change_source = 'centrifuge-backfill')`;

interface ResetItem {
  label: string;
  /** Why it is cleared. */
  why: string;
  table: string;
  where: ReturnType<typeof sql>;
  /** SET clause; a delete when absent. */
  set?: ReturnType<typeof sql>;
  /** Only with --drop-remote-history. */
  remoteOnly?: true;
}

const ITEMS: ResetItem[] = [
  {
    label: "centrifuge_sync_state: every key except the endpoint, identity, policies and hide-banned",
    why:
      "pull/alert cursors, bootstrap step cursors and progress, phash/slide backfill cursors, " +
      "handshake facts (nickname, share/pull mode, server public key), push/pull errors and times, apply_error:* rows " +
      "and config_synced_endpoint all describe the old server",
    table: "centrifuge_sync_state",
    where: sql`key NOT IN (${keptKeysSql})`,
  },
  {
    label: "centrifuge_outbox: all rows",
    why: "queued commits chain onto parent hashes the wiped server no longer has; the bootstrap re-sends current state",
    table: "centrifuge_outbox",
    where: sql`true`,
  },
  {
    label: "centrifuge_media_jobs: all rows",
    why: "downloads of media from the old server's store (pending ones can never finish, done ones are just bookkeeping)",
    table: "centrifuge_media_jobs",
    where: sql`true`,
  },
  {
    label: "social_accounts: centrifuge_id, head_commit_hash, last_updated_by_*, centrifuge_subscribed, cf_field_observed_at",
    why: "ids, head commits, subscriptions and per-field observation times on the old server; with centrifuge_id set the bootstrap would send observations against accounts the new server lacks",
    table: "social_accounts",
    where: sql`centrifuge_id IS NOT NULL OR head_commit_hash IS NOT NULL OR last_updated_by_instance IS NOT NULL
      OR last_updated_by_nickname IS NOT NULL OR centrifuge_subscribed OR cf_field_observed_at <> '{}'::jsonb`,
    set: sql`centrifuge_id = NULL, head_commit_hash = NULL, last_updated_by_instance = NULL,
      last_updated_by_nickname = NULL, centrifuge_subscribed = false, cf_field_observed_at = '{}'::jsonb`,
  },
  {
    label: "social_account_posts: centrifuge_id, head_commit_hash, cf_field_observed_at",
    why: "post ids, heads and observation times on the old server",
    table: "social_account_posts",
    where: sql`centrifuge_id IS NOT NULL OR head_commit_hash IS NOT NULL OR cf_field_observed_at <> '{}'::jsonb`,
    set: sql`centrifuge_id = NULL, head_commit_hash = NULL, cf_field_observed_at = '{}'::jsonb`,
  },
  {
    label: "instagram_highlights: centrifuge_id, head_commit_hash",
    why: "highlight ids and heads on the old server",
    table: "instagram_highlights",
    where: sql`centrifuge_id IS NOT NULL OR head_commit_hash IS NOT NULL`,
    set: sql`centrifuge_id = NULL, head_commit_hash = NULL`,
  },
  {
    label: "account_merges: merge_commit_hash",
    why: "the merge commit is gone with the server; the merge itself (moved rows, snapshot, origin) is local data and stays",
    table: "account_merges",
    where: sql`merge_commit_hash IS NOT NULL`,
    set: sql`merge_commit_hash = NULL`,
  },
  {
    label: "social_account_history (local rows): commit_hash, author_instance, author_nickname",
    why: "the commits these rows were pushed as are gone; cleared, the rows read as not yet sent",
    table: "social_account_history",
    where: sql`NOT ${REMOTE_HISTORY} AND (commit_hash IS NOT NULL OR author_instance IS NOT NULL OR author_nickname IS NOT NULL)`,
    set: sql`commit_hash = NULL, author_instance = NULL, author_nickname = NULL`,
  },
  {
    label: "social_account_history (rows pulled from Centrifuge): delete",
    why: "written by other instances and pulled from the server being wiped (origin 'remote' or change_source 'centrifuge-backfill')",
    table: "social_account_history",
    where: REMOTE_HISTORY,
    remoteOnly: true,
  },
];

// Kept, not touched here:
// - social_accounts.share_to_centrifuge: the user's choice per account.
// - social_accounts.image_sha256 / image_quality, social_account_posts.media_sha256s: content hashes and tier of the
//   local files, computed at ingest; they are not relative to Centrifuge (the bootstrap re-uploads by sha).
// - social_accounts.merged_into / merged_at / banned_at / pending_type_name: local account state.
// - *_model columns (photos, posts, faces): which model produced local analysis.
// - centrifuge_blocklist: local delete tombstones ('deleted'); matched by type + platform id + username as well,
//   and an old Centrifuge id can't collide with a new uuid.
// - centrifuge_instances: nickname cache for other instances; kept history rows still name them by uuid.
// - events (Centrifuge alerts, ban/merge notices): Events the user has already been shown.
// - Remote history rows keep their commit_hash and author: they are those other instances' commits.

export interface ResetLine {
  label: string;
  why: string;
  rows: number;
  /** False for a remote-only item when --drop-remote-history is off: counted, left alone. */
  applies: boolean;
}

export interface ResetResult {
  dryRun: boolean;
  lines: ResetLine[];
  /** centrifuge_sync_state keys that are (or would be) deleted. */
  stateKeys: string[];
}

async function countRows(exec: Pick<typeof db, "execute">, item: ResetItem): Promise<number> {
  const res = await exec.execute(sql`SELECT count(*)::int AS n FROM ${sql.identifier(item.table)} WHERE ${item.where}`);
  return Number((res.rows[0] as { n: number }).n);
}

/**
 * Counts (dryRun) or clears every piece of Centrifuge sync state. Writes happen in one transaction.
 * The caller makes sure no push/pull worker or bootstrap is running against this database.
 */
export async function resetCentrifugeSyncState(opts: {
  dryRun: boolean;
  dropRemoteHistory?: boolean;
}): Promise<ResetResult> {
  const run = async (exec: Pick<typeof db, "execute">): Promise<ResetResult> => {
    const keyRows = await exec.execute(
      sql`SELECT key FROM centrifuge_sync_state WHERE key NOT IN (${keptKeysSql}) ORDER BY key`,
    );
    const stateKeys = (keyRows.rows as Array<{ key: string }>).map((r) => r.key);
    const lines: ResetLine[] = [];
    for (const item of ITEMS) {
      const applies = !item.remoteOnly || !!opts.dropRemoteHistory;
      let rows: number;
      if (opts.dryRun || !applies) {
        rows = await countRows(exec, item);
      } else {
        const table = sql.identifier(item.table);
        const res = await exec.execute(
          item.set ? sql`UPDATE ${table} SET ${item.set} WHERE ${item.where}` : sql`DELETE FROM ${table} WHERE ${item.where}`,
        );
        rows = res.rowCount ?? 0;
      }
      lines.push({ label: item.label, why: item.why, rows, applies });
    }
    return { dryRun: opts.dryRun, lines, stateKeys };
  };
  return opts.dryRun ? run(db) : db.transaction((tx) => run(tx));
}

export interface CommitOwnershipResult {
  historyRows: number;
}

/**
 * Makes every pulled commit this instance's own: remote history rows become local rows not yet sent (no hash,
 * no author). Only while Centrifuge is off; the caller checks.
 */
export async function claimAllCommits(): Promise<CommitOwnershipResult> {
  // DECISION: backfill rows lose the 'centrifuge-backfill' source (it marks them remote); 'migration' pushes as
  // "bootstrap", the same source commitSource gives 'centrifuge-backfill'.
  const res = await db.execute(sql`UPDATE social_account_history
    SET origin = 'local', commit_hash = NULL, author_instance = NULL, author_nickname = NULL,
      change_source = CASE WHEN change_source = 'centrifuge-backfill' THEN 'migration' ELSE change_source END
    WHERE ${REMOTE_HISTORY}`);
  return { historyRows: res.rowCount ?? 0 };
}

/** Deletes every commit pulled from other instances: the same rows as reset-sync's --drop-remote-history. */
export async function deleteOthersCommits(): Promise<CommitOwnershipResult> {
  const res = await db.execute(sql`DELETE FROM social_account_history WHERE ${REMOTE_HISTORY}`);
  return { historyRows: res.rowCount ?? 0 };
}
