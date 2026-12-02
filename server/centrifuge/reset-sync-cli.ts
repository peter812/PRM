// npm run centrifuge:reset-sync [-- --yes] [--drop-remote-history] [--force]
// Dry run by default. See reset-sync.ts for what is cleared and what is kept.
// Standalone on purpose: it never imports ./index, so no push/pull worker runs in this process.
import "dotenv/config";
import { sql } from "drizzle-orm";
import { db, pool } from "../db";
import { resetCentrifugeSyncState } from "./reset-sync";

/** Other client connections to this database: a running PRM server (its workers or a bootstrap) shows up here. */
async function otherConnections(): Promise<Array<{ pid: number; application_name: string; client_addr: string | null; state: string | null }>> {
  const res = await db.execute(sql`
    SELECT pid, application_name, client_addr::text AS client_addr, state
    FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
    ORDER BY pid
  `);
  return res.rows as Array<{ pid: number; application_name: string; client_addr: string | null; state: string | null }>;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const yes = argv.includes("--yes");
  const dropRemoteHistory = argv.includes("--drop-remote-history");
  const force = argv.includes("--force");

  console.warn(
    "[centrifuge:reset-sync] Stop the PRM server (and any bootstrap) first: its push/pull workers would write sync state back.",
  );
  const others = await otherConnections();
  if (others.length > 0) {
    console.warn(`[centrifuge:reset-sync] ${others.length} other connection(s) to this database:`);
    for (const c of others) {
      console.warn(`  pid ${c.pid} ${c.application_name || "(no name)"} from ${c.client_addr ?? "local socket"} (${c.state ?? "?"})`);
    }
    if (yes && !force) {
      console.error("[centrifuge:reset-sync] refusing to write while other connections are open. Stop the PRM server, or pass --force if they are not PRM.");
      return 1;
    }
  }

  const result = await resetCentrifugeSyncState({ dryRun: !yes, dropRemoteHistory });
  const verb = yes ? "changed" : "would change";
  for (const line of result.lines) {
    const note = line.applies ? "" : " (kept: pass --drop-remote-history to delete)";
    console.log(`${String(line.rows).padStart(8)}  ${line.label}${note}`);
    console.log(`          why: ${line.why}`);
  }
  if (result.stateKeys.length) {
    console.log(`centrifuge_sync_state keys ${yes ? "deleted" : "to delete"}: ${result.stateKeys.join(", ")}`);
  }
  console.log(
    yes
      ? `[centrifuge:reset-sync] done: rows ${verb} as listed, in one transaction. Next: npm run centrifuge:bootstrap.`
      : "[centrifuge:reset-sync] dry run: nothing written. Re-run with --yes to apply.",
  );
  return 0;
}

main()
  .then(async (code) => {
    await pool.end();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error("[centrifuge:reset-sync] failed:", err);
    await pool.end().catch(() => {});
    process.exit(1);
  });
