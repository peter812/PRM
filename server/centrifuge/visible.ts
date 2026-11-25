import { sql, type SQL } from "drizzle-orm";
import { socialAccounts } from "@shared/schema";

/** SQL condition for "shown in lists and search": not parked, not merged away, not a banned shell. */
export const visibleAccount: SQL = sql`${socialAccounts.pendingTypeName} IS NULL AND ${socialAccounts.mergedInto} IS NULL AND ${socialAccounts.bannedAt} IS NULL`;
