import { sql } from "drizzle-orm";
import { pgTable, text, varchar, timestamp, date, integer, serial, bigserial, boolean, jsonb, real, unique, uniqueIndex, AnyPgColumn, index, primaryKey } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

// Career and Education interfaces for database JSONB columns
export interface JobExperience {
  company: string;
  position: string;
  startDate?: string | null;
  endDate?: string | null;
}

export interface CollegeExperience {
  name: string;
  degree: string;
  startDate?: string | null;
  endDate?: string | null;
}

export interface AdditionalSchoolingExperience {
  name: string;
  course?: string | null;
  startDate?: string | null;
  endDate?: string | null;
}

// TruePeopleSearch (TPS) scraped-record shapes for JSONB columns on true_person_search
export interface TpsAddress {
  address: string;
  propertyUrl?: string | null;
  startDate?: string | null; // partial date (shared/partial-date.ts); absent on records scraped before address history
  endDate?: string | null;
}

export interface TpsRelation {
  name: string;
  age?: string | null;
  tpsId?: string | null; // their /find/person/{id} slug, when linked on the page
}

export interface TpsBusiness {
  name: string;
  address?: string | null;
  startDate?: string | null; // partial date, from TPS's "Since Mon YYYY"
}

// Users table for authentication
export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  name: text("name"),
  nickname: text("nickname"),
  username: text("username").notNull().unique(),
  password: text("password").notNull(),
  ssoEmail: text("sso_email"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// API Keys table for external API access (NEVER EXPORT THIS TABLE)
export const apiKeys = pgTable("api_keys", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(), // User-friendly name for the key
  key: text("key").notNull().unique(), // The actual API key (hashed)
  keyType: text("key_type").notNull().default("full"), // 'full' = full access
  createdAt: timestamp("created_at").notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at"),
});

// SSO Configuration table for OAuth2/OIDC settings
export const ssoConfig = pgTable("sso_config", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: integer("user_id").notNull().unique().references(() => users.id, { onDelete: "cascade" }),
  enabled: integer("enabled").notNull().default(0), // 0 = disabled, 1 = enabled (SQLite compatibility)
  autoSso: integer("auto_sso").notNull().default(0), // 0 = disabled, 1 = auto-redirect to SSO when not signed in
  clientId: text("client_id").notNull(),
  clientSecret: text("client_secret").notNull(), // Stored encrypted
  authUrl: text("auth_url").notNull(),
  tokenUrl: text("token_url").notNull(),
  userInfoUrl: text("user_info_url").notNull(),
  redirectUrl: text("redirect_url").notNull(),
  logoutUrl: text("logout_url"),
  userIdentifier: text("user_identifier").notNull().default('email'), // Field to match user (e.g., 'email', 'sub')
  scopes: text("scopes").notNull().default('openid'), // Space-separated OAuth scopes
  authStyle: text("auth_style").notNull().default('auto'), // auto, in_params, in_header
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// People table
export const people = pgTable("people", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  firstName: text("first_name").notNull(),
  lastName: text("last_name").notNull(),
  email: text("email"),
  phone: text("phone"),
  company: text("company"),
  title: text("title"),
  tags: text("tags").array().default(sql`ARRAY[]::text[]`),
  imageUrl: text("image_url"),
  socialAccountUuids: text("social_account_uuids").array().default(sql`ARRAY[]::text[]`),
  isStarred: integer("is_starred").notNull().default(0), // 0 = not starred, 1 = starred (SQLite compatibility)
  eloScore: integer("elo_score").notNull().default(1200),
  eloRankable: integer("elo_rankable").notNull().default(1), // 1 = rankable, 0 = not rankable
  noSocialMedia: integer("no_social_media").notNull().default(0),
  sex: text("sex").notNull().default("unknown"), // 'male', 'female', or 'unknown'
  vectorId: text("vector_id"), // Qdrant point ID for universal vector search
  vectorSyncedAt: timestamp("vector_synced_at"), // Last successful vector sync
  personfaceUuid: varchar("personface_uuid"), // links this person to a face group (faces.personface_uuid); written by PRM's face-resolution code
  maidenName: text("maiden_name"),
  nickname: text("nickname"), // shown as "Nick (First) Last" — see shared/person-name.ts
  jobs: jsonb("jobs").$type<JobExperience[]>().default(sql`'[]'::jsonb`),
  tpsId: text("tps_id"), // TruePeopleSearch person id (/find/person/{id} slug) this contact was created from, if any
  birthday: text("birthday"),
  additionalEmails: jsonb("additional_emails").$type<string[]>().default(sql`'[]'::jsonb`),
  additionalPhones: jsonb("additional_phones").$type<string[]>().default(sql`'[]'::jsonb`),
  // Targets the user chose to OSINT-scan for this person; results live in osint_scans.
  osintRuns: jsonb("osint_runs").$type<OsintRuns>().notNull().default(sql`'{"emails":[],"phones":[],"usernames":[]}'::jsonb`),
  deniedRecommendations: jsonb("denied_recommendations").$type<string[]>().default(sql`'[]'::jsonb`),
  lastDescribedAt: timestamp("last_described_at"), // last time the Describe Me game saved a note for this person (90-day cooldown)
  politicalLeftRight: real("political_left_right"), // Left (-10) to Right (+10)
  politicalLibAuth: real("political_lib_auth"), // Libertarian (-10) to Authoritarian (+10)
  politicalUpdatedAt: timestamp("political_updated_at"), // Timestamp of political leaning last update
  isLowValue: integer("is_low_value").notNull().default(0), // 1 = bulk-imported (yearbook/playbill); hidden from people lists/search unless nothing else matches
  // Durable facts the summary LLM pulled from the user's image fixes; fed into later summaries (image-append-plan.md).
  aiBackendNotes: jsonb("ai_backend_notes").$type<AiBackendNote[]>().notNull().default(sql`'[]'::jsonb`),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("people_last_name_idx").on(t.lastName),
  index("people_is_low_value_idx").on(t.isLowValue),
  index("people_elo_score_idx").on(t.eloScore),
  index("people_created_at_idx").on(t.createdAt),
  index("people_is_starred_idx").on(t.isStarred),
  index("people_personface_uuid_idx").on(t.personfaceUuid),
  index("idx_people_social_account_uuids").using("gin", t.socialAccountUuids),
]);

// Address history (address-history-plan.md §2). end_date NULL = current;
// at most one primary per person, which stays primary (shown "Outdated") if it ends.
export const personAddresses = pgTable("person_addresses", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  personId: varchar("person_id").notNull().references(() => people.id, { onDelete: "cascade" }),
  address: text("address").notNull(),
  label: text("label"), // optional: "Home", "Dorm"…
  startDate: text("start_date"), // partial date: YYYY | YYYY-MM | YYYY-MM-DD
  endDate: text("end_date"), // same format; NULL = current, '0000' = ended on an unknown date
  isPrimary: integer("is_primary").notNull().default(0),
  source: text("source").notNull().default("manual"), // 'manual' | 'tps' | 'legacy'
  propertyUrl: text("property_url"), // TPS /find/address/... link
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  index("person_addresses_person_id_idx").on(t.personId),
  uniqueIndex("person_addresses_one_primary").on(t.personId).where(sql`is_primary = 1`),
  // same expression as normAddress() in server/map-geocoder.ts
  uniqueIndex("person_addresses_person_query").on(t.personId, sql`lower(regexp_replace(trim(address), '[[:space:]]+', ' ', 'g'))`),
]);

// Notes table
export const notes = pgTable("notes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  personId: varchar("person_id").notNull().references(() => people.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  imageUrl: text("image_url"),
  imageUuid: varchar("image_uuid").references(() => photos.id, { onDelete: "set null" }),
  vectorId: text("vector_id"),
  vectorSyncedAt: timestamp("vector_synced_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("notes_person_id_idx").on(t.personId),
  index("notes_image_uuid_idx").on(t.imageUuid),
]);

// Interaction types table
export const interactionTypes = pgTable("interaction_types", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  color: text("color").notNull(), // hex color code
  description: text("description"),
  value: integer("value").notNull().default(50), // 1-255
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Interactions table
export const interactions = pgTable("interactions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  peopleIds: text("people_ids").array().notNull().default(sql`ARRAY[]::text[]`), // Array of person UUIDs (2 or more)
  groupIds: text("group_ids").array().default(sql`ARRAY[]::text[]`), // Optional array of group UUIDs
  typeId: varchar("type_id").references(() => interactionTypes.id, { onDelete: "set null" }),
  title: text("title"),
  date: timestamp("date").notNull(),
  description: text("description"),
  imageUrl: text("image_url"),
  imageUuid: varchar("image_uuid").references(() => photos.id, { onDelete: "set null" }),
  vectorId: text("vector_id"),
  vectorSyncedAt: timestamp("vector_synced_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("interactions_type_id_idx").on(t.typeId),
  index("interactions_image_uuid_idx").on(t.imageUuid),
  index("interactions_people_ids_gin_idx").using("gin", t.peopleIds),
]);

// Relationship types table
export const relationshipTypes = pgTable("relationship_types", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  color: text("color").notNull(), // hex color code
  value: integer("value").notNull().default(50), // 1-255
  notes: text("notes"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Relationships table
export const relationships = pgTable("relationships", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  fromPersonId: varchar("from_person_id").notNull().references(() => people.id, { onDelete: "cascade" }),
  toPersonId: varchar("to_person_id").notNull().references(() => people.id, { onDelete: "cascade" }),
  typeId: varchar("type_id").references(() => relationshipTypes.id, { onDelete: "set null" }),
  notes: text("notes"),
  familyRelationshipType: varchar("family_relationship_type", { length: 50 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("relationships_from_person_id_idx").on(t.fromPersonId),
  index("relationships_to_person_id_idx").on(t.toPersonId),
  index("relationships_type_id_idx").on(t.typeId),
]);

// Lineage table
export const lineage = pgTable("lineage", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  childId: varchar("child_id").notNull().references(() => people.id, { onDelete: "cascade" }),
  parentId: varchar("parent_id").notNull().references(() => people.id, { onDelete: "cascade" }),
  lineageType: text("lineage_type").notNull().default("biological"), // 'biological' | 'adoptive' | 'step'
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  unique().on(t.childId, t.parentId),
  index("lineage_child_id_idx").on(t.childId),
  index("lineage_parent_id_idx").on(t.parentId),
]);

// Partnerships table
export const partnerships = pgTable("partnerships", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  person1Id: varchar("person1_id").notNull().references(() => people.id, { onDelete: "cascade" }),
  person2Id: varchar("person2_id").notNull().references(() => people.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("partner"), // 'married' | 'partner' | 'divorced' | 'ex_partner'
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  unique().on(t.person1Id, t.person2Id),
  index("partnerships_person1_id_idx").on(t.person1Id),
  index("partnerships_person2_id_idx").on(t.person2Id),
]);

// Schooling table
export const schooling = pgTable("schooling", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  personId: varchar("person_id").notNull().references(() => people.id, { onDelete: "cascade" }),
  highSchool: text("high_school"),
  colleges: jsonb("colleges").$type<CollegeExperience[]>().default(sql`'[]'::jsonb`), // array of { name: string, degree: string, startDate?: string, endDate?: string }
  additionalSchooling: jsonb("additional_schooling").$type<AdditionalSchoolingExperience[]>().default(sql`'[]'::jsonb`), // array of { name: string, course?: string, startDate?: string, endDate?: string }
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("schooling_person_id_idx").on(t.personId),
]);

// Groups table
export const groups = pgTable("groups", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  color: text("color").notNull(), // hex color code
  type: text("type").array().default(sql`ARRAY[]::text[]`), // list of group types
  members: text("members").array().default(sql`ARRAY[]::text[]`), // list of person UUIDs
  imageUrl: text("image_url"),
  centerAccountId: varchar("center_account_id").references((): AnyPgColumn => socialAccounts.id, { onDelete: "set null" }),
  crowdMembers: text("crowd_members").array().default(sql`ARRAY[]::text[]`), // list of UUIDs in the crowd (social account or person profile IDs based on crowdMode)
  crowdLastCalculatedAt: timestamp("crowd_last_calculated_at"),
  crowdMode: text("crowd_mode").default("social_accounts"), // "social_accounts" (new feature) | "person_profiles" (legacy)
  crowdFollowThreshold: integer("crowd_follow_threshold").default(5), // min center account followers to qualify (1-6, default 5)
  vectorId: text("vector_id"),
  vectorSyncedAt: timestamp("vector_synced_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("groups_center_account_id_idx").on(t.centerAccountId),
  index("groups_members_gin_idx").using("gin", t.members),
  index("groups_crowd_members_gin_idx").using("gin", t.crowdMembers),
]);

// Group notes table
export const groupNotes = pgTable("group_notes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  groupId: varchar("group_id").notNull().references(() => groups.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("group_notes_group_id_idx").on(t.groupId),
]);

// Sub groups table
export const subGroups = pgTable("sub_groups", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  groupId: varchar("group_id").notNull().references(() => groups.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  color: text("color").notNull(), // hex color code
  members: text("members").array().default(sql`ARRAY[]::text[]`), // list of person UUIDs
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("sub_groups_group_id_idx").on(t.groupId),
  index("sub_groups_members_gin_idx").using("gin", t.members),
]);

export { INSTAGRAM_TYPE_ID } from "./constants";

// Social account types table
export const socialAccountTypes = pgTable("social_account_types", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  color: text("color").notNull(), // hex color code
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Social accounts table (Registry - lightweight stable identity)
export const socialAccounts = pgTable("social_accounts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  username: text("username").notNull(),
  // Instagram's numeric user id (`pk`): the one handle on an account that survives a rename.
  instagramUserId: text("instagram_user_id"),
  ownerUuid: varchar("owner_uuid").references(() => people.id, { onDelete: "cascade" }),
  groupId: varchar("group_id").references((): AnyPgColumn => groups.id, { onDelete: "cascade" }),
  typeId: varchar("type_id").references(() => socialAccountTypes.id, { onDelete: "set null" }),
  internalAccountCreationDate: timestamp("internal_account_creation_date").notNull().defaultNow(),
  internalAccountCreationType: text("internal_account_creation_type").notNull().default("User"),
  lastScrapedAt: timestamp("last_scraped_at"),
  // ── Current profile, flattened from the retired social_profile_versions ──
  // This row is the truth. What a field used to be lives in social_account_history.
  nickname: text("nickname"),
  bio: text("bio"),
  accountUrl: text("account_url"),
  imageUrl: text("image_url"),                        // PRM/S3 url of the profile image
  isHqImage: boolean("is_hq_image").notNull().default(false),
  externalImageUrl: text("external_image_url"),       // last signed Instagram url: a lead for the
                                                      // image worker to follow, never a display source
  location: text("location"),
  // Edge counts, denormalized off social_follows. applySnapshot() is the only
  // writer of both these columns and the edges themselves, so they cannot drift.
  followersCount: integer("followers_count").notNull().default(0),
  followingCount: integer("following_count").notNull().default(0),
  // What the profile page itself claims. Diverges from the counts above whenever a
  // scrape captured less than the whole list, and that gap is the completeness signal.
  reportedFollowersCount: integer("reported_followers_count"),
  reportedFollowingCount: integer("reported_following_count"),
  currentPosts: text("current_posts"), // JSON array of post UUIDs currently visible on the account, e.g. '["uuid1","uuid2"]'
  deletedPosts: text("deleted_posts"), // JSON array of post UUIDs that were previously seen but are now deleted, e.g. '["uuid3"]'
  isSimple: boolean("is_simple").notNull().default(true),
  vectorId: text("vector_id"),
  vectorSyncedAt: timestamp("vector_synced_at"),
  // ── Tracking (account-tracking-plan.md §1–2) ──
  // How much we care, and so how often prm-stories re-checks this account.
  interestLevel: text("interest_level").notNull().default("none"),
  // Set when a person picked the level, so the "me" rule never overrides a choice.
  interestLevelManual: boolean("interest_level_manual").notNull().default(false),
  // Days between scans; null inherits the level's default (account-scan-plan.md §1).
  scanEveryDays: integer("scan_every_days"),
  // scan_due_at is the scheduler's only per-account state; null when the level is none.
  scanCheckedAt: timestamp("scan_checked_at"),
  scanDueAt: timestamp("scan_due_at"),
  // When each section last ran, by a scan or a job of its own.
  infoCheckedAt: timestamp("info_checked_at"),
  followsCheckedAt: timestamp("follows_checked_at"),
  postsCheckedAt: timestamp("posts_checked_at"),
  highlightsCheckedAt: timestamp("highlights_checked_at"),
  taggedCheckedAt: timestamp("tagged_checked_at"), // manual only: no due date
  joinedAt: timestamp("joined_at"), // first of the month Instagram's About dialog reports
  reportedPostsCount: integer("reported_posts_count"),
  isPrivate: boolean("is_private"),
  // The face this account's own profile picture shows (faces.personface_uuid),
  // so a face seen elsewhere can be named "@username" before anyone attaches a
  // person. Set by recognition.ts when a profile picture has exactly one face.
  personfaceUuid: varchar("personface_uuid"),
  // An organisation/brand account with no single owner: face review and the
  // profile auto-link never try to match a face to it.
  noFace: boolean("no_face").notNull().default(false),
  // Processing this account's content is never queued automatically or in bulk
  // (see shared/banned-actions.ts); manual runs still work.
  bannedActions: text("banned_actions").array().notNull().default(sql`'{}'::text[]`),
  // Unimportant account: PRM Stories never collects its stories (already-stored ones stay).
  skipStories: boolean("skip_stories").notNull().default(false),
  // Inbox notes this account posted, one entry per Instagram note id (inbox-notes-plan.md).
  sentNotes: jsonb("sent_notes").$type<SentNote[]>().notNull().default(sql`'[]'::jsonb`),
  isStarred: boolean("is_starred").notNull().default(false),
  // ── Account Summary & Invalidation Tracking ──
  aiSummary: jsonb("ai_summary"),
  aiSummaryGeneratedAt: timestamp("ai_summary_generated_at"),
  aiSummaryInvalidated: boolean("ai_summary_invalidated").notNull().default(false),
  aiSummaryInvalidatedAt: timestamp("ai_summary_invalidated_at"),
  aiSummaryModel: text("ai_summary_model"),
  // Durable facts the summary LLM pulled from the user's image fixes (image-append-plan.md).
  aiBackendNotes: jsonb("ai_backend_notes").$type<AiBackendNote[]>().notNull().default(sql`'[]'::jsonb`),
  // ── Centrifuge integration ──
  centrifugeId: varchar("centrifuge_id"),
  headCommitHash: text("head_commit_hash"),
  lastUpdatedByInstance: text("last_updated_by_instance"),
  lastUpdatedByNickname: text("last_updated_by_nickname"),
  shareToCentrifuge: boolean("share_to_centrifuge").notNull().default(false),
  centrifugeSubscribed: boolean("centrifuge_subscribed").notNull().default(false),
  imageSha256: text("image_sha256"),
  imageQuality: text("image_quality"), // 'lq' | 'hq'
  mergedInto: varchar("merged_into").references((): AnyPgColumn => socialAccounts.id, { onDelete: "set null" }),
  mergedAt: timestamp("merged_at"),
  pendingTypeName: text("pending_type_name"),
  bannedAt: timestamp("banned_at"),
  // DECISION: cf_field_observed_at is not in PLAN §15.2; PRM needs it to apply "newest observedAt wins per field" (B9) when pulling.
  cfFieldObservedAt: jsonb("cf_field_observed_at").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("social_accounts_username_idx").on(t.username),
  index("social_accounts_lower_username_idx").on(sql`lower(${t.username})`),
  index("social_accounts_personface_uuid_idx").on(t.personfaceUuid),
  index("social_accounts_owner_uuid_idx").on(t.ownerUuid),
  index("social_accounts_group_id_idx").on(t.groupId),
  index("social_accounts_type_id_idx").on(t.typeId),
  index("social_accounts_interest_level_idx").on(t.interestLevel),
  index("social_accounts_scan_due_idx").on(t.scanDueAt).where(sql`scan_due_at IS NOT NULL`),
  uniqueIndex("social_accounts_instagram_user_id_idx").on(t.instagramUserId).where(sql`instagram_user_id IS NOT NULL`),
  uniqueIndex("social_accounts_centrifuge_id_idx").on(t.centrifugeId).where(sql`centrifuge_id IS NOT NULL`),
  index("social_accounts_merged_into_idx").on(t.mergedInto).where(sql`merged_into IS NOT NULL`),
]);

// One row per day of social_accounts totals, written by the daily stats scheduler.
// Checked counts only exist from the first snapshot on; totals were backfilled from created_at.
export const socialAccountDailyStats = pgTable("social_account_daily_stats", {
  day: date("day").primaryKey(),
  totalAccounts: integer("total_accounts").notNull(),
  checkedAccounts: integer("checked_accounts"),       // scan or info check ever ran; null on backfilled days
  postsCheckedAccounts: integer("posts_checked_accounts"), // posts section ever checked, even with 0 posts
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// GET /api/social-accounts/daily-stats row; `day` is "YYYY-MM-DD".
export type SocialAccountDailyStat = { day: string; total: number; checked: number | null; postsChecked: number | null };

export interface PostImageSummary {
  imageIndex: number;
  description: string;
  appended?: string[]; // the user's fixes, oldest first; every scene run for this image is told them
}

export interface AiBackendNote {
  text: string;
  source: { kind: "post_append"; postId: string; imageIndex: number } | { kind: "manual" };
  createdAt: string; // ISO
}

// Per-image progress of a post summary job; 'final' covers the combining run.
export type SummaryStepStatus = "queued" | "running" | "done" | "failed";

export interface SummaryJobImageResult {
  imageIndex: number;
  url: string;
  status: SummaryStepStatus;
  description?: string;
  error?: string;
}

export interface SummaryJobProgress {
  images: SummaryJobImageResult[];
  final: SummaryStepStatus;
  notes?: SummaryStepStatus; // fix jobs only: pulling durable facts out of the fix
}

export interface PostAiSummary {
  overview: string;
  images: PostImageSummary[];
  tags?: string[];
  appended?: string[]; // stories only: user corrections to the single story summary
}

export interface AccountAiSummary {
  profile: string;
  postCount?: number;
  storyCount?: number;
  connectionCount?: number;
}

// Historical account summaries — archived versions when an account summary is replaced.
export const historicalAccountSummaries = pgTable("historical_account_summaries", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  socialAccountId: varchar("social_account_id").notNull().references(() => socialAccounts.id, { onDelete: "cascade" }),
  content: jsonb("content").$type<AccountAiSummary>().notNull(),
  model: text("model"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  invalidatedAt: timestamp("invalidated_at"),
  replacedAt: timestamp("replaced_at").notNull().defaultNow(),
}, (t) => [
  index("historical_account_summaries_account_idx").on(t.socialAccountId, t.replacedAt),
]);

// Queue table for post and account summary jobs
export const summaryJobs = pgTable("summary_jobs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  kind: text("kind").notNull(), // 'post' | 'account'
  targetId: varchar("target_id").notNull(), // social_account_posts.id or social_accounts.id
  socialAccountId: varchar("social_account_id").references(() => socialAccounts.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("pending"), // 'pending' | 'running' | 'done' | 'failed' | 'cancelled'
  attempts: integer("attempts").notNull().default(0),
  error: text("error"),
  options: jsonb("options").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  progress: jsonb("progress").$type<SummaryJobProgress>(), // post jobs only
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
}, (t) => [
  index("summary_jobs_status_created_idx").on(t.status, t.createdAt),
  index("summary_jobs_account_idx").on(t.socialAccountId, t.status),
  uniqueIndex("summary_jobs_live_uniq")
    .on(t.kind, t.targetId)
    .where(sql`status IN ('pending', 'running')`),
]);

// Social profile versions table (Visual Identity History)
export const socialProfileVersions = pgTable("social_profile_versions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  socialAccountId: varchar("social_account_id").notNull().references(() => socialAccounts.id, { onDelete: "cascade" }),
  nickname: text("nickname"),
  bio: text("bio"),
  accountUrl: text("account_url"),
  imageUrl: text("image_url"),
  externalImageUrl: text("external_image_url"),
  detectedAt: timestamp("detected_at").notNull().defaultNow(),
  isCurrent: boolean("is_current").notNull().default(true),
}, (t) => [
  index("social_profile_versions_social_account_id_idx").on(t.socialAccountId),
  index("social_profile_versions_is_current_idx").on(t.isCurrent),
]);

// Social account history — a reverse-delta journal of every ingest.
//
// social_accounts holds the current truth; a row here records only what changed to
// get there, so entries stay small even for accounts with large networks.
//
// Reading a past value: value_at(T) is the previous<Field> of the OLDEST entry after
// T whose profileFieldsChanged names that field. If no entry after T touched it, the
// value is the one on social_accounts today. profileFieldsChanged is what resolves a
// NULL previous value, which is otherwise ambiguous between "unchanged" and "changed
// to empty".
export const socialAccountHistory = pgTable("social_account_history", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  socialAccountId: varchar("social_account_id").notNull().references(() => socialAccounts.id, { onDelete: "cascade" }),

  // One id per ingest run, shared by the scraped account's entry and every neighbour
  // entry that same run produced.
  batchId: varchar("batch_id").notNull(),
  // 'direct'    — this account is the one that was scraped
  // 'neighbour' — this account turned up inside another account's scrape
  // 'baseline'  — synthetic, written by the migration for state predating the journal
  entryKind: text("entry_kind").notNull(),
  changeSource: text("change_source").notNull(),   // 'extension' | 'xml-import' | 'manual' | 'migration'
  // Which directions the scrape actually captured, and so which ones are authoritative
  // enough to delete edges from. A profile-only refresh must never read as an unfollow
  // of everyone.
  captureScope: text("capture_scope").notNull().default("none"), // 'both'|'followers'|'following'|'profile'|'posts'|'none'
  // First real capture of this account. The delta lists are still written — you want to
  // know who the first five thousand were — but the UI reads them as "5,000 captured"
  // rather than "+5,000 gained", so growth never opens with a fabricated spike.
  isInitialCapture: boolean("is_initial_capture").notNull().default(false),
  // Soft link, deliberately not a foreign key: pending import rows are user-deletable
  // through the existing bulk-delete, and the journal has to outlive what produced it.
  pendingImportId: varchar("pending_import_id"),
  // For entryKind 'neighbour': whose scrape revealed this change.
  observedViaAccountId: varchar("observed_via_account_id").references((): AnyPgColumn => socialAccounts.id, { onDelete: "set null" }),
  detectedAt: timestamp("detected_at").notNull().defaultNow(),

  // Counts as of this entry, plus the size of the move. A "before" column is
  // deliberately absent — it is after - added + lost. These are plain columns so the
  // list query never has to touch `delta`.
  followersAfter: integer("followers_after").notNull().default(0),
  followersAdded: integer("followers_added").notNull().default(0),
  followersLost: integer("followers_lost").notNull().default(0),
  followingAfter: integer("following_after").notNull().default(0),
  followingAdded: integer("following_added").notNull().default(0),
  followingLost: integer("following_lost").notNull().default(0),
  reportedFollowersAfter: integer("reported_followers_after"),
  reportedFollowingAfter: integer("reported_following_after"),
  // A posts check: how many posts it imported and how many it marked deleted.
  // No "after" — the grid is scanned newest-first to a limit, so no run knows
  // the whole count.
  postsAdded: integer("posts_added").notNull().default(0),
  postsDeleted: integer("posts_deleted").notNull().default(0),

  // Which profile fields changed here. The UI reads this, not the nullness of the
  // previous* columns below.
  profileFieldsChanged: text("profile_fields_changed").array().notNull().default(sql`ARRAY[]::text[]`),
  previousUsername: text("previous_username"),
  previousNickname: text("previous_nickname"),
  previousBio: text("previous_bio"),
  previousLocation: text("previous_location"),
  previousImageUrl: text("previous_image_url"),   // a stable PRM/S3 url, so the modal renders it directly
  // How the picture moved between tiers — one of ProfileImageChange. Null on rows
  // written before tiers existed; "image" in profileFieldsChanged still marks them.
  imageChange: text("image_change"),

  // The account ids behind the counts above, as
  // { followersAdded, followersLost, followingAdded, followingLost }.
  // Null on neighbour entries, whose whole story is already told by
  // observedViaAccountId plus the count columns — which is what keeps a
  // 10k-follower import to roughly 2 MB of journal instead of 20 MB.
  delta: jsonb("delta"),
  // ── Centrifuge integration ──
  commitHash: text("commit_hash").unique(),
  authorInstance: text("author_instance"),
  authorNickname: text("author_nickname"),
  origin: text("origin").notNull().default("local"),
  isAnalysis: boolean("is_analysis").notNull().default(false),
  analysisKind: text("analysis_kind"),
  analysisModel: text("analysis_model"),
}, (t) => [
  index("social_account_history_account_idx").on(t.socialAccountId, t.detectedAt),
  // Partial on 'direct' — see db-init.ts. Neighbour rows are the bulk of this table
  // and nothing lists them by kind, so keeping them out of this index takes an index
  // write off the hot insert path.
  index("social_account_history_direct_idx")
    .on(t.socialAccountId, t.detectedAt)
    .where(sql`entry_kind = 'direct'`),
  index("idx_social_account_history_observed_via").on(t.observedViaAccountId),
  // One pulled row per Centrifuge batch (server/centrifuge/history-rows.ts). Neighbour rows share their
  // owner's batchId, so they stay out.
  uniqueIndex("social_account_history_remote_batch_uniq")
    .on(t.socialAccountId, t.batchId)
    .where(sql`origin = 'remote' AND entry_kind <> 'neighbour'`),
]);

export const socialFollows = pgTable("social_follows", {
  followerId: varchar("follower_id").notNull().references(() => socialAccounts.id, { onDelete: "cascade" }),
  followedId: varchar("followed_id").notNull().references(() => socialAccounts.id, { onDelete: "cascade" }),
  detectedAt: timestamp("detected_at").notNull().defaultNow(),
  source: text("source"), // 'manual', 'csv-import', 'xml-import', 'migration', etc.
}, (t) => [
  primaryKey({ columns: [t.followerId, t.followedId] }),
  index("social_follows_followed_id_idx").on(t.followedId),
  index("social_follows_follower_id_idx").on(t.followerId),
]);

// Social network changes table (Git-like change log)
export const socialNetworkChanges = pgTable("social_network_changes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  socialAccountId: varchar("social_account_id").notNull().references(() => socialAccounts.id, { onDelete: "cascade" }),
  changeType: text("change_type").notNull(), // 'follow' or 'unfollow'
  direction: text("direction").notNull(), // 'follower' (they follow you) or 'following' (you follow them)
  targetAccountId: text("target_account_id").notNull(), // the account that followed/unfollowed
  detectedAt: timestamp("detected_at").notNull().defaultNow(),
  batchId: varchar("batch_id"), // groups changes detected at the same time
}, (t) => [
  index("social_network_changes_social_account_id_idx").on(t.socialAccountId),
]);

/** An inbox note as the stories scraper read it (inbox-notes-plan.md). A repeat sighting only appends to seenAt. */
export interface SentNote {
  noteId: string; // the inbox tray item id
  text: string; // "" for a song-only note
  song: { title: string; artist: string } | null;
  createdAt: string;
  seenAt: string[]; // one per run that saw it, oldest first
}

/** An own story's viewer list as the stories scraper read it from the archive (story-seen-by-plan.md). */
export interface StorySeenBy {
  capturedAt: string;
  viewerCount: number; // Instagram's count; viewers.length may be lower if the sheet didn't page out
  viewers: SeenByViewer[];
}
export interface SeenByViewer {
  pk: string;
  username: string;
  fullName: string | null;
  liked: boolean;
  reply: string | null; // text or emoji sent from the story
}

/** How PRM first got a story: live from the daily tray, or from a highlight set. Set once, at ingest. */
export const STORY_CAPTURE_TYPES = ["daily", "highlight"] as const;
export type StoryCaptureType = typeof STORY_CAPTURE_TYPES[number];

// Social account posts table
export const socialAccountPosts = pgTable("social_account_posts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  socialAccountId: varchar("social_account_id").notNull().references(() => socialAccounts.id, { onDelete: "cascade" }), // the primary poster: Instagram's listed author
  coauthorAccountIds: jsonb("coauthor_account_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`), // secondary posters on a collab post, social account ids
  postType: text("post_type").notNull().default("post"), // 'post', 'story', 'reel', etc.
  instagramPk: text("instagram_pk"), // Instagram's media id (posts and stories) scraped by prm-stories; null for older rows
  content: text("content"), // JSON-stringified array of CDN image URLs, e.g. '["https://cdn.example.com/img1.jpg"]', or null
  description: text("description"),
  likeCount: integer("like_count").notNull().default(0), // 0 while likesHidden
  likesHidden: boolean("likes_hidden").notNull().default(false), // the poster turned off the like count; likeCount is 0 then
  commentCount: integer("comment_count").notNull().default(0),
  mentionedAccounts: text("mentioned_accounts"), // JSON array of {imageIndex: number, accounts: string[]} objects, e.g. '[{"imageIndex":0,"accounts":["user1"]}]'
  faceIds: text("face_ids"), // JSON array of arrays of face UUIDs, one entry per image, e.g. '[["uuid1","uuid2"],["uuid3"]]'
  isDeleted: boolean("is_deleted").notNull().default(false),
  postedAt: timestamp("posted_at"),
  metadata: jsonb("metadata"), // stories: expiresAt, links, hashtags, locations, resharedPost, music, stickers, isAd, videoUrl
  videoTranscript: jsonb("video_transcript"), // PRM-Compute Whisper result for metadata.videoUrl: { text, language, segments: [{ start, end, text }] }
  videoTranscriptAt: timestamp("video_transcript_at", { withTimezone: true }),
  scrapedFrom: text("scraped_from"), // stories: the Instagram @username the scraper was logged in as when it saw this
  aiSummary: jsonb("ai_summary"),
  aiSummaryAt: timestamp("ai_summary_at"),
  aiSummaryModel: text("ai_summary_model"),
  seenBy: jsonb("seen_by").$type<StorySeenBy>(), // own stories only: who viewed / liked / replied, kept past Instagram's 48 h
  captureType: text("capture_type").$type<StoryCaptureType>(), // stories only; null on posts and reels
  vectorId: text("vector_id"),
  vectorSyncedAt: timestamp("vector_synced_at"),
  // ── Centrifuge integration ──
  centrifugeId: varchar("centrifuge_id"),
  headCommitHash: text("head_commit_hash"),
  mediaSha256s: jsonb("media_sha256s").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  videoTranscriptModel: text("video_transcript_model"),
  // DECISION: cf_field_observed_at is not in PLAN §15.2; PRM needs it to apply "newest observedAt wins per field" (B9) when pulling.
  cfFieldObservedAt: jsonb("cf_field_observed_at").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  index("social_account_posts_social_account_id_idx").on(t.socialAccountId),
  index("social_account_posts_posted_at_idx").on(t.postedAt),
  index("social_account_posts_scraped_from_idx").on(t.scrapedFrom),
  index("social_account_posts_instagram_pk_idx").on(t.instagramPk),
  index("social_account_posts_coauthor_account_ids_idx").using("gin", t.coauthorAccountIds),
  index("idx_social_account_posts_account_active_type_posted").on(t.socialAccountId, t.isDeleted, t.postType, t.postedAt),
  uniqueIndex("social_account_posts_centrifuge_id_idx").on(t.centrifugeId).where(sql`centrifuge_id IS NOT NULL`),
]);

// Who a post tags, as a tagged tracking job saw it on that account's Tagged tab
// (tagged-posts-plan.md). The post itself stays under its poster.
export const socialAccountPostTags = pgTable("social_account_post_tags", {
  postId: varchar("post_id").notNull().references(() => socialAccountPosts.id, { onDelete: "cascade" }),
  socialAccountId: varchar("social_account_id").notNull().references(() => socialAccounts.id, { onDelete: "cascade" }), // the tagged account
  firstSeenAt: timestamp("first_seen_at").notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at").notNull().defaultNow(),
  removedSeenAt: timestamp("removed_seen_at"), // a complete run no longer saw it on the Tagged tab
}, (t) => [
  primaryKey({ columns: [t.postId, t.socialAccountId] }),
  index("social_account_post_tags_account_idx").on(t.socialAccountId),
]);

// Instagram highlights (pinned story sets) a highlights tracking job read
// (pinned-stories-plan.md). Every timestamp is when PRM learned the fact, not
// when it happened on Instagram.
/** Colors a new highlight set is given, in order; the user can pick any other. */
export { HIGHLIGHT_PALETTE, nextHighlightColor } from "./constants";

export const instagramHighlights = pgTable("instagram_highlights", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  socialAccountId: varchar("social_account_id").notNull().references(() => socialAccounts.id, { onDelete: "cascade" }),
  instagramId: text("instagram_id").notNull(),
  title: text("title"),
  color: text("color").notNull(), // hex; auto-assigned, the user can change it
  firstSeenAt: timestamp("first_seen_at").notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at").notNull().defaultNow(),
  deletedSeenAt: timestamp("deleted_seen_at"), // null while the set is live
  // DECISION: PLAN §15.2 doesn't list these, but sub-plan 22 syncs highlights as their own entity and needs them.
  centrifugeId: varchar("centrifuge_id"),
  headCommitHash: text("head_commit_hash"),
}, (t) => [
  uniqueIndex("instagram_highlights_account_ig_idx").on(t.socialAccountId, t.instagramId),
  uniqueIndex("instagram_highlights_centrifuge_id_idx").on(t.centrifugeId).where(sql`centrifuge_id IS NOT NULL`),
]);

// One stint of a story in a highlight. A story taken out and put back gets a
// second row; open stints (left_seen_at null) are the current membership.
export const instagramHighlightMemberships = pgTable("instagram_highlight_memberships", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  highlightId: varchar("highlight_id").notNull().references(() => instagramHighlights.id, { onDelete: "cascade" }),
  storyPk: text("story_pk").notNull(), // a pk, not a post id: an item whose upload failed is still listed
  position: integer("position").notNull(),
  placedSeenAt: timestamp("placed_seen_at").notNull().defaultNow(),
  lastConfirmedAt: timestamp("last_confirmed_at").notNull().defaultNow(),
  leftSeenAt: timestamp("left_seen_at"),
  leftReason: text("left_reason"), // 'removed' | 'set_deleted'
}, (t) => [
  uniqueIndex("instagram_highlight_memberships_open_idx").on(t.highlightId, t.storyPk).where(sql`left_seen_at IS NULL`),
]);

// Comments under a social account post. Text-only (a gif or sticker arrives as
// whatever text form the scraper gives it). `id` is the PRM UUID; the
// Instagram id is kept separately so re-scrapes upsert instead of duplicating.
export const socialPostComments = pgTable("social_post_comments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  postId: varchar("post_id").notNull().references(() => socialAccountPosts.id, { onDelete: "cascade" }),
  instagramCommentId: text("instagram_comment_id").notNull().unique(),
  username: text("username").notNull(),
  text: text("text").notNull(),
  likeCount: integer("like_count").notNull().default(0),
  postedAt: timestamp("posted_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  index("social_post_comments_post_id_idx").on(t.postId),
  index("social_post_comments_username_idx").on(t.username),
]);

// Extension sessions table - holds authenticated Chrome extension sessions
export const extensionSessions = pgTable("extension_sessions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sessionToken: text("session_token").notNull().unique(), // Hashed session token
  name: text("name").notNull().default("Chrome Extension"), // Display name for the session
  lastAccessedAt: timestamp("last_accessed_at").notNull().defaultNow(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("extension_sessions_user_id_idx").on(t.userId),
]);

// Extension auth codes table - temporary 4-digit codes for pairing
export const extensionAuthCodes = pgTable("extension_auth_codes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: integer("user_id").notNull().unique().references(() => users.id, { onDelete: "cascade" }),
  code: text("code").notNull(), // 4-digit code
  expiresAt: timestamp("expires_at").notNull(), // Code expires after 60 seconds
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("extension_auth_codes_user_id_idx").on(t.userId),
]);

// App settings table - key-value store for application configuration
export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// AI providers - Ollama or OpenAI-compatible endpoints that model settings point at
export const aiProviders = pgTable("ai_providers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  kind: text("kind").notNull(), // 'ollama' | 'openai'
  baseUrl: text("base_url").notNull(),
  authType: text("auth_type").notNull().default("none"), // 'none' | 'basic' | 'bearer'
  username: text("username").notNull().default(""),
  secret: text("secret").notNull().default(""), // password or API key; never returned by the API
  isDefault: boolean("is_default").notNull().default(false),
  isExternal: boolean("is_external").notNull().default(false), // data leaves the local network
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type AiProvider = typeof aiProviders.$inferSelect;

// Photos table - central registry for every image in the system
export const photos = pgTable("photos", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  location: text("location").notNull(), // current CDN or local URL/path
  uploadedAt: timestamp("uploaded_at").notNull().defaultNow(),
  isSubImage: boolean("is_sub_image").notNull().default(false),
  processedAt: timestamp("processed_at"),
  imageDescriptionAt: timestamp("image_description_at"),
  imageDescription: text("image_description"),
  faceIdAt: timestamp("face_id_at", { withTimezone: true }),
  faceUuids: jsonb("face_uuids"), // Array of { faceUuid: string, subImagePhotoId: string }
  facialIds: jsonb("facial_ids").default(sql`'[]'::jsonb`),
  ocrAt: timestamp("ocr_at", { withTimezone: true }),
  ocrData: jsonb("ocr_data"), // PRM-Compute OCR result: { text, lines: [{ text, score, box }], width, height }
  prmLocation: text("prm_location").notNull(), // e.g. "post:UUID", "interaction:UUID", "profile_image:UUID"
  metadata: jsonb("metadata"), // EXIF / image metadata extracted by analyze_img_metadata
  ogMetadata: jsonb("og_metadata"), // OpenGraph-style metadata captured when the file is added to storage (source URL, content-type, content-length, last-modified, etag, etc.)
  s3Key: varchar("s3_key", { length: 512 }), // Read/written by PRM-Compute (database.py Photo)
  fileHash: text("file_hash"), // SHA-256 hash of the file contents for deduplication
  widthPx: integer("width_px"), // Image width in pixels
  heightPx: integer("height_px"), // Image height in pixels
  perceptualHash: text("perceptual_hash"), // 64-bit dHash as hex; same picture at any size hashes alike
  vectorId: text("vector_id"),
  vectorSyncedAt: timestamp("vector_synced_at"),
  // ── Centrifuge integration ──
  centrifugeAnalysis: jsonb("centrifuge_analysis").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
  imageDescriptionModel: text("image_description_model"),
  ocrModel: text("ocr_model"),
  metadataModel: text("metadata_model"),
}, (table) => ({
  faceUuidsGinIdx: index("photos_face_uuids_gin_idx").using("gin", table.faceUuids),
  facialIdsGinIdx: index("photos_facial_ids_gin_idx").using("gin", table.facialIds),
  prmLocationIdx: index("photos_prm_location_idx").on(table.prmLocation), // account-faces.ts looks photos up by owner
  uploadedAtIdx: index("photos_uploaded_at_idx").on(table.uploadedAt, table.id),
  fileHashIdx: index("photos_file_hash_idx").on(table.fileHash),
  locationIdx: index("photos_location_idx").on(table.location),
}));

// Daily notes tables
export const dailyNotes = pgTable("daily_notes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  date: text("date").notNull(), // YYYY-MM-DD format
  userTitle: text("user_title").notNull().default(""),
  body: text("body").notNull().default(""),
  status: text("status").notNull().default("finished"), // 'finished' | 'unfinished' — autosaved drafts are 'unfinished' until the user clicks Save
  vectorId: text("vector_id"), // Qdrant point ID (set on first vectorization, reused on edit)
  vectorSyncedAt: timestamp("vector_synced_at"), // Timestamp of last successful vector sync; null = needs sync
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at"), // Timestamp of last edit; null = never edited
}, (t) => [
  index("daily_notes_date_idx").on(t.date),
]);

export const dailyNoteEvents = pgTable("daily_note_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  dailyNoteId: varchar("daily_note_id").notNull().references(() => dailyNotes.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  position: integer("position").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("daily_note_events_daily_note_id_idx").on(t.dailyNoteId),
]);

export const dailyNoteInvolvedParties = pgTable("daily_note_involved_parties", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  dailyNoteId: varchar("daily_note_id").notNull().references(() => dailyNotes.id, { onDelete: "cascade" }),
  partyType: text("party_type").notNull(), // 'person' | 'social_account' | 'group'
  refId: varchar("ref_id").notNull(),
}, (t) => [
  index("daily_note_involved_parties_daily_note_id_idx").on(t.dailyNoteId),
  index("daily_note_involved_parties_ref_id_idx").on(t.refId),
]);

// Audit log for daily notes - tracks creation and edit timestamps
export const dailyNoteAuditLogs = pgTable("daily_note_audit_logs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  dailyNoteId: varchar("daily_note_id").notNull().references(() => dailyNotes.id, { onDelete: "cascade" }),
  action: text("action").notNull(), // 'created' | 'edited'
  timestamp: timestamp("timestamp").notNull().defaultNow(),
  pinUsed: boolean("pin_used").notNull().default(false), // whether PIN authorization was required for this edit
}, (t) => [
  index("daily_note_audit_logs_daily_note_id_idx").on(t.dailyNoteId),
]);

// Map demo geocode cache (map-page-plan.md §2). Keyed by the normalized address
// string, so editing an address just misses the cache — nothing to invalidate.
export const geocodes = pgTable("geocodes", {
  query: text("query").primaryKey(), // lower(regexp_replace(trim(address), '\s+', ' ', 'g'))
  status: text("status").notNull(), // 'ok' | 'not_found' | 'manual'
  latitude: real("latitude"), // null when not_found
  longitude: real("longitude"),
  displayName: text("display_name"), // what the geocoder matched
  geocodedAt: timestamp("geocoded_at").notNull().defaultNow(),
});

// Background tasks table - for long-running operations like image downloads
export const tasks = pgTable("tasks", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  type: text("type").notNull(), // e.g. 'get_img'
  status: text("status").notNull().default("pending"), // 'pending', 'in_progress', 'completed', 'failed'
  title: text("title"), // Name/username of the entity targeted by the task
  payload: text("payload").notNull(), // JSON string with task-specific data
  result: text("result"), // JSON string with task result or error message
  progress: integer("progress").notNull().default(0), // 0-100 percent complete
  progressMessage: text("progress_message"), // human-readable progress description
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
}, (t) => [
  index("tasks_status_idx").on(t.status),
  index("tasks_type_created_at_idx").on(t.type, t.createdAt),
]);

// Image task groups table - overarching groups for batch/pipeline image operations
export const imageTaskGroups = pgTable("image_task_groups", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  title: text("title").notNull(),
  kind: text("kind").notNull().default("general"), // 'social_import' | 'story_run' | 'tracking_job' | 'message_import' | 'recognition_batch' | 'manual'
  status: text("status").notNull().default("pending"), // 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
  parentTaskId: varchar("parent_task_id").references(() => tasks.id, { onDelete: "set null" }),
  socialRunId: varchar("social_run_id").references((): AnyPgColumn => storyScrapeRuns.id, { onDelete: "set null" }),
  socialAccountId: varchar("social_account_id").references((): AnyPgColumn => socialAccounts.id, { onDelete: "set null" }),
  metadata: jsonb("metadata").$type<Record<string, any>>().default(sql`'{}'::jsonb`),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
}, (t) => [
  index("image_task_groups_status_idx").on(t.status),
  index("image_task_groups_parent_task_id_idx").on(t.parentTaskId),
  index("image_task_groups_social_run_id_idx").on(t.socialRunId),
  index("image_task_groups_created_at_idx").on(t.createdAt),
]);

// Image tasks table - specialized operations performed on images
export const imageTasks = pgTable("image_tasks", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  imageTaskGroupId: varchar("image_task_group_id").references((): AnyPgColumn => imageTaskGroups.id, { onDelete: "cascade" }),
  type: text("type").notNull(), // 'download_img_instagram' | 'analyze_img_full' | 'analyze_img_face' | 'analyze_img_ocr' | 'transcribe_video' | 'analyze_img_metadata' | 'analyze_img_llm' | 'convert_img'
  status: text("status").notNull().default("pending"), // 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
  payload: text("payload").notNull().default("{}"),
  result: text("result"),
  logs: text("logs"), // PRM-Compute worker.py writes per-task log text here
  progress: integer("progress").notNull().default(0),
  progressMessage: text("progress_message"),
  parentTaskId: varchar("parent_task_id").references(() => tasks.id, { onDelete: "set null" }),
  photoId: varchar("photo_id").references(() => photos.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
}, (t) => [
  index("image_tasks_group_id_idx").on(t.imageTaskGroupId),
  index("image_tasks_parent_task_id_idx").on(t.parentTaskId),
  index("image_tasks_photo_id_idx").on(t.photoId),
  index("image_tasks_status_idx").on(t.status),
  index("image_tasks_pending_idx").on(t.type, t.createdAt).where(sql`status = 'pending'`),
]);

// Image questions table - tracks unrecognized face assignments needed from the user
export const imageQuestions = pgTable("image_questions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  photoId: varchar("photo_id").notNull().references(() => photos.id, { onDelete: "cascade" }),
  faceUuid: varchar("face_uuid").notNull(),
  subImageUrl: text("sub_image_url").notNull(),
  coordinates: jsonb("coordinates").notNull(),
  status: text("status").notNull().default("pending"), // 'pending' | 'resolved' | 'ignored'
  resolvedAs: text("resolved_as"), // 'known_person' | 'create_person' | 'unknown'
  resolvedPersonId: varchar("resolved_person_id").references(() => people.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
}, (t) => [
  index("image_questions_photo_id_idx").on(t.photoId),
  index("image_questions_resolved_person_id_idx").on(t.resolvedPersonId),
]);

// Faces table - owned by PRM-face. One row per detected/cropped face: holds the
// embedding used for similarity search, the S3 URL of the crop, and an optional
// "personface" grouping UUID (faces sharing a personface_uuid are the same identity).
export const faces = pgTable("faces", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`), // FaceUUID
  photoId: varchar("photo_id").references(() => photos.id, { onDelete: "cascade" }), // source image; null for sync uploads
  s3Url: text("s3_url").notNull(), // S3 URL of the cropped face
  embedding: jsonb("embedding").notNull(), // JSON array of floats (embedding vector)
  personfaceUuid: varchar("personface_uuid"), // optional grouping identity
  detectionConfidence: text("detection_confidence"),
  coordinates: jsonb("coordinates"), // { x, y, w, h } bbox in the source image
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  dismissedAt: timestamp("dismissed_at", { withTimezone: true }), // "not someone I track": Face review stops asking about this face
  pitch: real("pitch"), // head pitch (+ = up, rough) from landmarks; null = not measured
  roll: real("roll"), // head roll (+ = clockwise tilt) from landmarks; null = not measured
  sharpness: real("sharpness"), // Laplacian variance of the aligned crop, set by compute at detect time; null = not measured
  yaw: real("yaw"), // signed head yaw in degrees estimated from landmarks by PRM-compute; null = not measured yet
  autoMatchScore: real("auto_match_score"), // set = PRM auto-assigned this face to its group at this look-alike score, unconfirmed; null = set by a person (or by compute's grouping)
  clusterId: varchar("cluster_id"), // face_clusters.id from the last clustering run, a suggestion only; null = not clustered
  noiseReason: text("noise_reason"), // 'small' | 'low_conf' | 'blurry' (machine quality judgements) | 'singleton' (in no cluster); null = not noise
  verifyPersonfaceUuid: varchar("verify_personface_uuid"), // auto-assign's verify tier: the named group this face probably is, not moved until confirmed; null = none
  verifyScore: real("verify_score"), // look-alike score for verifyPersonfaceUuid
  honeypot: text("honeypot"), // 'manual' (sent by a person) | 'auto' (matched a manual one) | 'released' (taken back out); null = never in it. In the honey pot = also dismissed_at (honey-pot-plan.md)
  honeypotAt: timestamp("honeypot_at", { withTimezone: true }), // when it entered the honey pot
  honeypotScore: real("honeypot_score"), // 'auto' only: best similarity to a manual honey pot face
  // ── Centrifuge integration ──
  centrifugeAnalysisId: text("centrifuge_analysis_id"),
  faceIndex: integer("face_index"),
  model: text("model"),
}, (t) => [
  index("faces_photo_id_idx").on(t.photoId),
  index("faces_personface_uuid_idx").on(t.personfaceUuid),
  index("faces_cluster_id_idx").on(t.clusterId).where(sql`${t.clusterId} IS NOT NULL`),
  index("faces_verify_personface_uuid_idx").on(t.verifyPersonfaceUuid).where(sql`${t.verifyPersonfaceUuid} IS NOT NULL`),
  index("faces_honeypot_idx").on(t.honeypotAt).where(sql`${t.honeypot} IN ('manual', 'auto')`),
  index("faces_review_queue_idx").on(t.createdAt).where(sql`${t.personfaceUuid} IS NULL AND ${t.dismissedAt} IS NULL`),
]);

// References: a face crop plus what was printed next to it (yearbook / playbill import).
// Separate from the standard face DB; the embedding lives in compute's reference_vectors (same id).
export type ReferenceLocation = {
  type: string; // "Yearbook" | "Playbill" | other
  layout?: string; subtype?: string; // roster import page layout it was read with
  year?: string; month?: string; quarter?: string;
  schoolName?: string; schoolLocation?: string; grade?: string;
  organization?: string; production?: string;
  [key: string]: string | undefined;
};

export const referenceRecords = pgTable("reference_records", {
  id: varchar("id").primaryKey(), // reference UUID
  cropUrl: text("crop_url").notNull(), // references/{id}.jpg in PRM-s3
  name: text("name"),
  role: text("role"), // playbill role(s), as printed
  bio: text("bio"),
  location: jsonb("location").$type<ReferenceLocation>().notNull(),
  collectedAt: timestamp("collected_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("reference_records_collected_at_idx").on(t.collectedAt),
]);

// Compute-owned: one embedding per reference (PRM provisions it, like faces).
export const referenceVectors = pgTable("reference_vectors", {
  id: varchar("id").primaryKey(),
  embedding: jsonb("embedding").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ReferenceRecord = typeof referenceRecords.$inferSelect;

// One row per cluster from the last face-clustering run (server/face-clusters.ts); rebuilt every run.
export const faceClusters = pgTable("face_clusters", {
  id: varchar("id").primaryKey(), // "<run>-c_<n>", unique per run so a stale id never matches a new cluster
  size: integer("size").notNull(),
  medoidFaceId: varchar("medoid_face_id").notNull(), // the member closest to the cluster's centre
  montageFaceIds: jsonb("montage_face_ids").notNull(), // up to 16 frontal, sharpest members
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// "No, this face isn't @x": stored per face, not per cluster, so it survives reclustering.
export const faceClusterRejections = pgTable("face_cluster_rejections", {
  faceId: varchar("face_id").notNull(),
  identityId: varchar("identity_id").notNull(), // the rejected social account's or person's id
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.faceId, t.identityId] })]);

// Face pair dismissals table - stores pairs of face identities that the user confirmed are NOT the same
export const facePairDismissals = pgTable("face_pair_dismissals", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  groupAUuid: varchar("group_a_uuid").notNull(),
  groupBUuid: varchar("group_b_uuid").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("face_pair_dismissals_pair_idx").on(t.groupAUuid, t.groupBUuid),
  index("face_pair_dismissals_group_a_idx").on(t.groupAUuid),
  index("face_pair_dismissals_group_b_idx").on(t.groupBUuid),
]);

export type FacePairDismissal = typeof facePairDismissals.$inferSelect;
export type InsertFacePairDismissal = typeof facePairDismissals.$inferInsert;

// AI chats table - stores historical AI chat conversations so they can be recalled and continued
export const aiChats = pgTable("ai_chats", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  title: text("title").notNull().default("New chat"),
  systemMessage: text("system_message").notNull().default(""),
  model: text("model").notNull().default(""),
  providerId: text("provider_id").notNull().default(""), // ai_providers.id; '' = default provider
  messages: jsonb("messages").notNull().default(sql`'[]'::jsonb`), // Array of { role: 'user' | 'assistant', content: string, attachments?: AiChatAttachment[] }
  vectorId: text("vector_id"),
  vectorSyncedAt: timestamp("vector_synced_at"),
  agentMode: boolean("agent_mode").notNull().default(false),
  contextEntities: jsonb("context_entities").$type<AiChatContextEntity[]>().notNull().default(sql`'[]'::jsonb`), // People / social accounts the chat is about; locked after the first message
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// App knowledge table - stores chunked app documentation for internal AI tool usage
export const appKnowledge = pgTable("app_knowledge", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  content: text("content").notNull(),
  vectorId: text("vector_id"), // Qdrant point ID for app knowledge semantic search
  vectorSyncedAt: timestamp("vector_synced_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});


// TruePeopleSearch scraped records - full person data extracted from
// truepeoplesearch.com person pages via the Chrome extension. One row per
// extracted TPS person, keyed by the unique tps_id (/find/person/{id} slug).
export const truePersonSearch = pgTable("true_person_search", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tpsId: text("tps_id").notNull(), // /find/person/{id} slug — idempotency key
  personId: varchar("person_id").references(() => people.id, { onDelete: "set null" }), // the Found PRM contact this was extracted for
  importDate: timestamp("import_date").notNull().defaultNow(),
  fullName: text("full_name"),
  akas: jsonb("akas").$type<string[]>().default(sql`'[]'::jsonb`), // "also seen as"
  birthday: text("birthday"),
  currentAddress: text("current_address"),
  currentAddressPropertyDetails: text("current_address_property_details"),
  currentAddressPropertyUrl: text("current_address_property_url"),
  addresses: jsonb("addresses").$type<TpsAddress[]>().default(sql`'[]'::jsonb`), // additional/previous addresses
  phoneNumbers: jsonb("phone_numbers").$type<string[]>().default(sql`'[]'::jsonb`),
  emails: jsonb("emails").$type<string[]>().default(sql`'[]'::jsonb`),
  relatives: jsonb("relatives").$type<TpsRelation[]>().default(sql`'[]'::jsonb`),
  associates: jsonb("associates").$type<TpsRelation[]>().default(sql`'[]'::jsonb`),
  businessConnections: jsonb("business_connections").$type<TpsBusiness[]>().default(sql`'[]'::jsonb`),
  jobs: jsonb("jobs").$type<JobExperience[]>().default(sql`'[]'::jsonb`), // TPS "Education and Employment" — also merged into people.jobs
  colleges: jsonb("colleges").$type<CollegeExperience[]>().default(sql`'[]'::jsonb`), // ...and into schooling.colleges
  backgroundProfile: text("background_profile"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  index("true_person_search_person_id_idx").on(t.personId),
]);

// Sex guess queue - LLM-generated guesses for people with unknown sex
export const sexGuessQueue = pgTable("sex_guess_queue", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  personId: varchar("person_id").notNull().references(() => people.id, { onDelete: "cascade" }),
  guessedSex: text("guessed_sex").notNull(), // 'male' or 'female'
  reasoning: text("reasoning").notNull(),
  dateAdded: timestamp("date_added").notNull().defaultNow(),
  answered: integer("answered").notNull().default(0), // 0 = pending, 1 = answered
  snoozedUntil: timestamp("snooze_until"), // null = not snoozed, otherwise hide until this time
}, (t) => [
  index("sex_guess_queue_person_id_idx").on(t.personId),
]);

// Pending social account imports table - scraped Chrome extension payloads awaiting review / ingestion
export const pendingSocialAccountImports = pgTable("pending_social_account_imports", {
  id: varchar("id", { length: 36 }).primaryKey().default(sql`gen_random_uuid()`),
  timestampAdded: timestamp("timestamp_added", { withTimezone: true }).notNull(),
  timestampImported: timestamp("timestamp_imported", { withTimezone: true }),
  alreadyAdded: boolean("already_added").notNull().default(false),
  accountUsername: varchar("account_username", { length: 255 }).notNull(),
  accountDisplayName: varchar("account_display_name", { length: 255 }),
  accountBio: text("account_bio"),
  accountWebsite: varchar("account_website", { length: 500 }),
  accountEmail: varchar("account_email", { length: 255 }),
  accountPhone: varchar("account_phone", { length: 100 }),
  accountLocationArea: varchar("account_location_area", { length: 255 }),
  accountFollowers: text("account_followers"), // Raw CSV string
  accountFollowing: text("account_following"), // Raw CSV string
  // Instagram CDN URL for the profile picture. Signed and short-lived, so it is
  // only a lead for the image worker to follow at ingest, never a display source.
  accountImageUrl: text("account_image_url"),
  // Reported totals from the profile itself. A profile-only ("account") import
  // has no follower/following CSV to count rows from, so the scraped counts are
  // kept here instead of being thrown away.
  accountFollowersCount: integer("account_followers_count"),
  accountFollowingCount: integer("account_following_count"),
  importType: text("import_type").notNull().default("full"),
  // What the extension reports it finished collecting: 'both' | 'followers' |
  // 'following' | 'profile'. Because a scrape is authoritative — an edge missing from
  // the list is deleted — the server must know the difference between "this list is
  // complete and short" and "this list was cut off". Only the extension can tell
  // those apart, so it says so here. Null on older extension builds, and the server
  // then falls back to inferring scope from which CSVs arrived non-empty.
  captureScope: text("capture_scope"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
}, (t) => [
  index("idx_pending_imports_username").on(t.accountUsername),
  index("idx_pending_imports_already_added").on(t.alreadyAdded),
]);

// Insights: a single piece of information gleaned from a non-human source (an
// OSINT tool today; other automated sources later), attached to whichever
// people and social accounts it is about. Rows only ever accumulate — a
// re-scan appends a new row rather than replacing the old one.
export const insights = pgTable("insights", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  type: text("type").notNull(),      // e.g. 'osint'
  source: text("source"),            // finer than type, e.g. the OSINT tool name
  collectedAt: timestamp("collected_at").notNull().defaultNow(),
  rawText: text("raw_text"),         // what the Insights tab shows
  data: jsonb("data").notNull().default(sql`'[]'::jsonb`), // the full structured result
  applicablePeopleIds: text("applicable_people_ids").array().notNull().default(sql`ARRAY[]::text[]`),
  applicableSocialAccountIds: text("applicable_social_account_ids").array().notNull().default(sql`ARRAY[]::text[]`),
}, (t) => [
  index("insights_collected_at_idx").on(t.collectedAt),
  index("insights_people_gin").using("gin", t.applicablePeopleIds),
  index("insights_social_accounts_gin").using("gin", t.applicableSocialAccountIds),
]);

// Events: things that changed (a post deleted, an unfollow, ...) that the user
// and external agents should know about. `log` is an append-only array of
// EventLogEntry; it also carries any event-specific data (e.g. the deleted post).
// A sub-event points at its parent; a parent's sub-events are found by query.
export interface EventLogEntry {
  at: string;           // ISO timestamp
  action: string;       // e.g. 'created', 'seen', 'acknowledged'
  note?: string;
  data?: unknown;
}

// Category groups events on the Events page; severity is the coloured dot.
// osint is reserved for future producers.
export const EVENT_CATEGORIES = ["application", "osint", "social"] as const;
export type EventCategory = (typeof EVENT_CATEGORIES)[number];
export const EVENT_SEVERITIES = ["info", "change", "warning", "critical"] as const;
export type EventSeverity = (typeof EVENT_SEVERITIES)[number];

export const events = pgTable("events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  type: text("type").notNull(),
  category: text("category").$type<EventCategory>().notNull().default("application"),
  severity: text("severity").$type<EventSeverity>().notNull().default("info"),
  title: text("title").notNull(),
  subTitle: text("sub_title"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  log: jsonb("log").$type<EventLogEntry[]>().notNull().default(sql`'[]'::jsonb`),
  seenAt: timestamp("seen_at"),
  acknowledgedAt: timestamp("acknowledged_at"),
  aiSeenAt: timestamp("ai_seen_at"),
  parentEventId: varchar("parent_event_id").references((): AnyPgColumn => events.id, { onDelete: "cascade" }),
  personIds: text("person_ids").array().notNull().default(sql`ARRAY[]::text[]`),
  socialAccountIds: text("social_account_ids").array().notNull().default(sql`ARRAY[]::text[]`),
  nextSteps: text("next_steps"),     // XML document describing what to do about the event
}, (t) => [
  index("events_created_at_idx").on(t.createdAt),
  index("events_category_created_idx").on(t.category, t.createdAt),
  index("events_parent_idx").on(t.parentEventId),
  index("events_people_gin").using("gin", t.personIds),
  index("events_social_accounts_gin").using("gin", t.socialAccountIds),
]);

// OSINT scans: every scan PRM sends to PRM-compute, queued here first. The
// runner keeps a few in flight on PRM-compute and submits the next pending row
// as each one finishes, so a burst of hundreds is fed through without flooding
// it. Finished rows keep their result as history.
export const osintScans = pgTable("osint_scans", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tool: text("tool").notNull(),
  target: text("target").notNull(),
  targetType: text("target_type").notNull().default("username"),
  options: jsonb("options").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  // Set for scans of a known account or of a person's OSINT Runs target; their results also become an Insight.
  socialAccountId: varchar("social_account_id").references(() => socialAccounts.id, { onDelete: "cascade" }),
  personId: varchar("person_id").references(() => people.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("pending"), // pending | running | done | failed | cancelled
  attempts: integer("attempts").notNull().default(0),
  computeJobId: text("compute_job_id"), // PRM-compute's job id while running
  error: text("error"),
  result: jsonb("result"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
}, (t) => [
  index("osint_scans_status_created_idx").on(t.status, t.createdAt),
  index("osint_scans_social_tool_status_idx").on(t.socialAccountId, t.tool, t.status, t.completedAt),
  index("osint_scans_person_tool_status_idx").on(t.personId, t.tool, t.status, t.completedAt),
  // At most one live row per owner+tool+target; finished rows stay as history.
  uniqueIndex("osint_scans_live_owner_uniq")
    .on(sql`coalesce(${t.socialAccountId}, ${t.personId})`, t.tool, t.target)
    .where(sql`status IN ('pending','running')`),
  uniqueIndex("osint_scans_live_demo_uniq")
    .on(t.tool, t.target)
    .where(sql`${t.socialAccountId} IS NULL AND ${t.personId} IS NULL AND status IN ('pending','running')`),
]);

// One row per prm-stories run. PRM mints the row and a short-lived token when it triggers the
// scraper; the scraper authenticates its callbacks with that token. `items` is
// the scraper's per-story log with PRM's verdict merged in — including the
// stories that were seen but dropped because no social account exists for the
// poster (outcome "no_account").
// One prm-stories install (= one Chrome profile = one Instagram login) and its schedule.
export const storyImporters = pgTable("story_importers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  label: text("label").notNull(),
  serviceUrl: text("service_url").notNull().default(""),
  serviceSecret: text("service_secret").notNull().default(""), // sent as x-stories-secret; the service checks it when it has one configured
  enabled: boolean("enabled").notNull().default(false),
  runEveryDays: integer("run_every_days").notNull().default(1),
  runWindow: text("run_window").notNull().default("19:30-22:30"), // "HH:MM-HH:MM", PRM server local time
  skipDayProbability: real("skip_day_probability").notNull().default(0.08),
  downloadVideos: boolean("download_videos").notNull().default(true),
  unseenOnly: boolean("unseen_only").notNull().default(false), // auto runs skip stories this login already viewed
  runNowUnseenOnly: boolean("run_now_unseen_only").notNull().default(false), // the same for "Run now"; the page's checkbox, kept here
  nextRunAt: timestamp("next_run_at"), // the scheduler's only state per importer
  lastUsername: text("last_username"), // the @username the service reported on its last run
  // Hourly tracking checks (account-tracking-plan.md §2.3), scheduled apart from stories.
  trackingEnabled: boolean("tracking_enabled").notNull().default(false),
  trackingWindow: text("tracking_window").notNull().default("07:00-10:00"), // unused since hourly checks; kept so old backups load
  trackingQuietHours: text("tracking_quiet_hours").notNull().default("01:00-09:00"), // "HH:MM-HH:MM", may wrap midnight; no checks start inside it
  trackingMaxJobs: integer("tracking_max_jobs").notNull().default(30), // per hourly run
  trackingMinBatch: integer("tracking_min_batch").notNull().default(10), // due accounts needed before a check starts a run
  nextTrackingRunAt: timestamp("next_tracking_run_at"), // the next hourly check
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const storyScrapeRuns = pgTable("story_scrape_runs", {
  id: varchar("id").primaryKey(),
  importerId: varchar("importer_id").references(() => storyImporters.id, { onDelete: "set null" }),
  kind: text("kind").notNull().default("stories"), // 'stories' | 'tracking'; a tracking run's `items` are job summaries
  // starting | running | completed | skipped | needs_login | checkpoint | no_username | rate_limited | parse_failed | error | unreachable | already_running | paused
  status: text("status").notNull(),
  startedAt: timestamp("started_at").notNull(),
  finishedAt: timestamp("finished_at"),
  counts: jsonb("counts").notNull().default(sql`'{}'::jsonb`),
  items: jsonb("items").notNull().default(sql`'[]'::jsonb`),
  error: text("error"),
  scrapedFrom: text("scraped_from"),
  tokenHash: text("token_hash"),
  tokenExpiresAt: timestamp("token_expires_at"),
}, (t) => [
  index("story_scrape_runs_started_idx").on(t.startedAt),
  index("story_scrape_runs_token_idx").on(t.tokenHash),
]);

// Image summary word cloud demo: one row per counting run over every post's per-image
// summaries; the newest finished row is what the page draws.
export const imageSummaryWordClouds = pgTable("image_summary_word_clouds", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  status: text("status").notNull(), // running | done | failed
  startedAt: timestamp("started_at").notNull().defaultNow(),
  finishedAt: timestamp("finished_at"),
  postsTotal: integer("posts_total").notNull().default(0),
  postsProcessed: integer("posts_processed").notNull().default(0),
  summariesProcessed: integer("summaries_processed").notNull().default(0),
  wordsCounted: integer("words_counted").notNull().default(0),
  words: jsonb("words").$type<{ text: string; count: number }[]>().notNull().default(sql`'[]'::jsonb`), // top words, filler words included
  error: text("error"),
});
export type ImageSummaryWordCloud = typeof imageSummaryWordClouds.$inferSelect;

// One account check for prm-stories to run: the queue and the log in one table.
// Schedule rows are minted when an importer's morning run claims due accounts;
// manual rows are minted from the account page and wait for the next run.
export const trackingJobs = pgTable("tracking_jobs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  socialAccountId: varchar("social_account_id").notNull().references(() => socialAccounts.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(), // TrackingKind
  scanMode: text("scan_mode"), // 'lite' | 'full' for a scan; null otherwise
  /** When a scan's bundle arrived (account-scan-plan.md §5.1). */
  scanReceivedAt: timestamp("scan_received_at"),
  origin: text("origin").notNull(), // 'schedule' | 'manual'
  status: text("status").notNull().default("queued"), // queued | running | completed | failed | skipped
  importerId: varchar("importer_id").references(() => storyImporters.id, { onDelete: "set null" }),
  runId: varchar("run_id").references(() => storyScrapeRuns.id, { onDelete: "set null" }),
  /** Jobs queued together from the Tracking page share one id, so the page can show that batch's progress. */
  batchId: varchar("batch_id"),
  /** Times the job was handed to a service. A run that never reached a manual job hands it back until this hits MAX_JOB_ATTEMPTS. */
  attempts: integer("attempts").notNull().default(0),
  result: jsonb("result"), // per-kind counts, or { reason } for skipped / failed
  error: text("error"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  finishedAt: timestamp("finished_at"),
}, (t) => [
  index("tracking_jobs_status_idx").on(t.status),
  index("tracking_jobs_account_idx").on(t.socialAccountId, t.createdAt),
  index("tracking_jobs_batch_idx").on(t.batchId),
]);

// An account PRM can no longer check (account-issues-plan.md). Opened by the
// tracking result handler, closed by a later job that gets through or by a
// person on the Issues page. One open row per account and kind; an open
// not_found row keeps the account out of scheduled claims.
export const ISSUE_KINDS = ["not_found", "private"] as const;
export type IssueKind = (typeof ISSUE_KINDS)[number];

export const socialAccountIssues = pgTable("social_account_issues", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  socialAccountId: varchar("social_account_id").notNull().references(() => socialAccounts.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(), // IssueKind
  status: text("status").notNull().default("open"), // open | resolved | dismissed
  /** The job that raised (or last re-raised) it, and what it was doing. */
  jobId: varchar("job_id").references(() => trackingJobs.id, { onDelete: "set null" }),
  jobKind: text("job_kind"), // TrackingKind
  /** Times a job hit the same wall while the issue stayed open. */
  timesSeen: integer("times_seen").notNull().default(1),
  firstSeenAt: timestamp("first_seen_at").notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at").notNull().defaultNow(),
  /** How it closed: renamed | recheck_ok | became_public | dismissed. */
  resolution: text("resolution"),
  previousUsername: text("previous_username"), // set on 'renamed'
  resolvedAt: timestamp("resolved_at"),
}, (t) => [
  uniqueIndex("social_account_issues_open_uniq").on(t.socialAccountId, t.kind).where(sql`status = 'open'`),
  index("social_account_issues_account_idx").on(t.socialAccountId),
]);

// Relations
export const peopleRelations = relations(people, ({ one, many }) => ({
  notes: many(notes),
  relationshipsFrom: many(relationships, { relationName: "relationshipsFrom" }),
  relationshipsTo: many(relationships, { relationName: "relationshipsTo" }),
  conversationParticipants: many(conversationParticipants),
  sentMessages: many(messages),
  receivedMessages: many(messageRecipients),
  schooling: one(schooling, {
    fields: [people.id],
    references: [schooling.personId],
  }),
}));

export const schoolingRelations = relations(schooling, ({ one }) => ({
  person: one(people, {
    fields: [schooling.personId],
    references: [people.id],
  }),
}));

export const notesRelations = relations(notes, ({ one }) => ({
  person: one(people, {
    fields: [notes.personId],
    references: [people.id],
  }),
}));

export const relationshipsRelations = relations(relationships, ({ one }) => ({
  fromPerson: one(people, {
    fields: [relationships.fromPersonId],
    references: [people.id],
    relationName: "relationshipsFrom",
  }),
  toPerson: one(people, {
    fields: [relationships.toPersonId],
    references: [people.id],
    relationName: "relationshipsTo",
  }),
  type: one(relationshipTypes, {
    fields: [relationships.typeId],
    references: [relationshipTypes.id],
  }),
}));

export const relationshipTypesRelations = relations(relationshipTypes, ({ many }) => ({
  relationships: many(relationships),
}));

export const interactionTypesRelations = relations(interactionTypes, ({ many }) => ({
  interactions: many(interactions),
}));

export const interactionsRelations = relations(interactions, ({ one }) => ({
  type: one(interactionTypes, {
    fields: [interactions.typeId],
    references: [interactionTypes.id],
  }),
}));

export const groupsRelations = relations(groups, ({ many }) => ({
  notes: many(groupNotes),
  socialAccounts: many(socialAccounts),
  subGroups: many(subGroups),
}));

export const groupNotesRelations = relations(groupNotes, ({ one }) => ({
  group: one(groups, {
    fields: [groupNotes.groupId],
    references: [groups.id],
  }),
}));

export const subGroupsRelations = relations(subGroups, ({ one }) => ({
  group: one(groups, {
    fields: [subGroups.groupId],
    references: [groups.id],
  }),
}));

export const socialAccountTypesRelations = relations(socialAccountTypes, ({ many }) => ({
  socialAccounts: many(socialAccounts),
}));

export const socialAccountsRelations = relations(socialAccounts, ({ one, many }) => ({
  type: one(socialAccountTypes, {
    fields: [socialAccounts.typeId],
    references: [socialAccountTypes.id],
  }),
  group: one(groups, {
    fields: [socialAccounts.groupId],
    references: [groups.id],
  }),
  profileVersions: many(socialProfileVersions),
  followerEdges: many(socialFollows, { relationName: "followed" }),
  followingEdges: many(socialFollows, { relationName: "follower" }),
  networkChanges: many(socialNetworkChanges),
  posts: many(socialAccountPosts),
  conversations: many(conversations),
  conversationParticipants: many(conversationParticipants),
  sentMessages: many(messages),
  receivedMessages: many(messageRecipients),
}));

export const socialAccountHistoryRelations = relations(socialAccountHistory, ({ one }) => ({
  socialAccount: one(socialAccounts, {
    fields: [socialAccountHistory.socialAccountId],
    references: [socialAccounts.id],
    relationName: "historyForAccount",
  }),
  observedVia: one(socialAccounts, {
    fields: [socialAccountHistory.observedViaAccountId],
    references: [socialAccounts.id],
    relationName: "historyObservedVia",
  }),
}));

export const socialProfileVersionsRelations = relations(socialProfileVersions, ({ one }) => ({
  socialAccount: one(socialAccounts, {
    fields: [socialProfileVersions.socialAccountId],
    references: [socialAccounts.id],
  }),
}));

export const socialFollowsRelations = relations(socialFollows, ({ one }) => ({
  follower: one(socialAccounts, {
    fields: [socialFollows.followerId],
    references: [socialAccounts.id],
    relationName: "follower",
  }),
  followed: one(socialAccounts, {
    fields: [socialFollows.followedId],
    references: [socialAccounts.id],
    relationName: "followed",
  }),
}));

export const socialNetworkChangesRelations = relations(socialNetworkChanges, ({ one }) => ({
  socialAccount: one(socialAccounts, {
    fields: [socialNetworkChanges.socialAccountId],
    references: [socialAccounts.id],
  }),
}));

export const socialAccountPostsRelations = relations(socialAccountPosts, ({ one, many }) => ({
  socialAccount: one(socialAccounts, {
    fields: [socialAccountPosts.socialAccountId],
    references: [socialAccounts.id],
  }),
  comments: many(socialPostComments),
  tags: many(socialAccountPostTags),
}));

export const socialAccountPostTagsRelations = relations(socialAccountPostTags, ({ one }) => ({
  post: one(socialAccountPosts, {
    fields: [socialAccountPostTags.postId],
    references: [socialAccountPosts.id],
  }),
  socialAccount: one(socialAccounts, {
    fields: [socialAccountPostTags.socialAccountId],
    references: [socialAccounts.id],
  }),
}));

export const socialPostCommentsRelations = relations(socialPostComments, ({ one }) => ({
  post: one(socialAccountPosts, {
    fields: [socialPostComments.postId],
    references: [socialAccountPosts.id],
  }),
}));

export const dailyNotesRelations = relations(dailyNotes, ({ many }) => ({
  events: many(dailyNoteEvents),
  involvedParties: many(dailyNoteInvolvedParties),
  auditLogs: many(dailyNoteAuditLogs),
}));

export const dailyNoteEventsRelations = relations(dailyNoteEvents, ({ one }) => ({
  dailyNote: one(dailyNotes, {
    fields: [dailyNoteEvents.dailyNoteId],
    references: [dailyNotes.id],
  }),
}));

export const dailyNoteInvolvedPartiesRelations = relations(dailyNoteInvolvedParties, ({ one }) => ({
  dailyNote: one(dailyNotes, {
    fields: [dailyNoteInvolvedParties.dailyNoteId],
    references: [dailyNotes.id],
  }),
}));

export const dailyNoteAuditLogsRelations = relations(dailyNoteAuditLogs, ({ one }) => ({
  dailyNote: one(dailyNotes, {
    fields: [dailyNoteAuditLogs.dailyNoteId],
    references: [dailyNotes.id],
  }),
}));

// Insert schemas
export const jobExperienceZodSchema = z.object({
  company: z.string(),
  position: z.string(),
  startDate: z.string().nullable().optional(),
  endDate: z.string().nullable().optional(),
});

export const collegeExperienceZodSchema = z.object({
  name: z.string(),
  degree: z.string(),
  startDate: z.string().nullable().optional(),
  endDate: z.string().nullable().optional(),
});

export const additionalSchoolingExperienceZodSchema = z.object({
  name: z.string(),
  course: z.string().nullable().optional(),
  startDate: z.string().nullable().optional(),
  endDate: z.string().nullable().optional(),
});

/** A person's OSINT Runs: the emails, phones and non-social usernames to scan. */
export type OsintRuns = { emails: string[]; phones: string[]; usernames: string[] };
const osintTargetList = z.array(z.string().trim().min(1).max(255)).max(100).transform((list) => Array.from(new Set(list.map((t) => t.trim()).filter(Boolean))));
const osintEmailTargetList = z.array(z.string().trim().min(1).max(255)).max(100).transform((list) => Array.from(new Set(list.map((t) => t.trim().toLowerCase()).filter(Boolean))));

export const insertPersonSchema = createInsertSchema(people)
  .omit({
    id: true,
    createdAt: true,
    aiBackendNotes: true, // written only by the summary queue
  })
  .extend({
    jobs: z.array(jobExperienceZodSchema).optional(),
    birthday: z.string().optional().nullable(),
    additionalEmails: z.array(z.string()).optional(),
    additionalPhones: z.array(z.string()).optional(),
    osintRuns: z.object({ emails: osintEmailTargetList, phones: osintTargetList, usernames: osintTargetList }).optional(),
    deniedRecommendations: z.array(z.string()).optional(),
    politicalLeftRight: z.number().min(-10).max(10).optional().nullable(),
    politicalLibAuth: z.number().min(-10).max(10).optional().nullable(),
    politicalUpdatedAt: z.coerce.date().optional().nullable(),
  });

// Partial dates (shared/partial-date.ts); the schema lives here so the client formatters don't pull in zod.
export const partialDate = z
  .string()
  .regex(/^(\d{4})(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/, "Use YYYY, YYYY-MM or YYYY-MM-DD");

export const insertPersonAddressSchema = z.object({
  address: z.string().trim().min(1, "Address is required"),
  label: z.string().trim().nullable().optional(),
  startDate: partialDate.nullable().optional(),
  endDate: partialDate.nullable().optional(),
  isPrimary: z.boolean().optional(),
});
export type InsertPersonAddress = z.infer<typeof insertPersonAddressSchema>;

export const insertSchoolingSchema = createInsertSchema(schooling)
  .omit({
    id: true,
    createdAt: true,
  })
  .extend({
    colleges: z.array(collegeExperienceZodSchema).optional(),
    additionalSchooling: z.array(additionalSchoolingExperienceZodSchema).optional(),
  });

export const insertNoteSchema = createInsertSchema(notes).omit({
  id: true,
  createdAt: true,
});

export const insertInteractionSchema = createInsertSchema(interactions)
  .omit({
    id: true,
    createdAt: true,
  })
  .extend({
    date: z.coerce.date(),
    peopleIds: z.array(z.string()).min(2, "At least 2 people are required"),
    groupIds: z.array(z.string()).optional(),
    typeId: z.string().optional(),
    title: z.string().optional(),
  });

export const insertInteractionTypeSchema = createInsertSchema(interactionTypes)
  .omit({
    id: true,
    createdAt: true,
  })
  .extend({
    value: z.number().int().min(1).max(255),
  });

export const FAMILY_RELATIONSHIP_TYPES = [
  "father", "mother", "child", "son", "daughter",
  "grandfather", "grandmother", "grandchild", "grandson", "granddaughter",
  "great_grandfather", "great_grandmother", "great_grandchild",
  "stepfather", "stepmother", "stepchild", "stepson", "stepdaughter",
  "uncle", "aunt", "nephew", "niece",
  "great_uncle", "great_aunt", "great_nephew", "great_niece",
  "cousin",
  "sibling", "brother", "sister",
  "half_brother", "half_sister", "half_sibling",
  "spouse", "ex_spouse",
  "parent", "grandparent", "stepparent",
  "nephew_or_niece", "uncle_or_aunt",
  "great_nephew_or_niece", "great_uncle_or_aunt",
] as const;

export type FamilyRelationshipType = typeof FAMILY_RELATIONSHIP_TYPES[number];

export const FAMILY_RELATIONSHIP_INVERSES: Record<string, string> = {
  father: "child",
  mother: "child",
  child: "parent",
  son: "parent",
  daughter: "parent",
  grandfather: "grandchild",
  grandmother: "grandchild",
  grandchild: "grandparent",
  grandson: "grandparent",
  granddaughter: "grandparent",
  great_grandfather: "great_grandchild",
  great_grandmother: "great_grandchild",
  great_grandchild: "great_grandfather",
  stepfather: "stepchild",
  stepmother: "stepchild",
  stepchild: "stepparent",
  stepson: "stepparent",
  stepdaughter: "stepparent",
  uncle: "nephew_or_niece",
  aunt: "nephew_or_niece",
  nephew: "uncle_or_aunt",
  niece: "uncle_or_aunt",
  nephew_or_niece: "uncle_or_aunt",
  uncle_or_aunt: "nephew_or_niece",
  great_uncle: "great_nephew_or_niece",
  great_aunt: "great_nephew_or_niece",
  great_nephew: "great_uncle_or_aunt",
  great_niece: "great_uncle_or_aunt",
  great_nephew_or_niece: "great_uncle_or_aunt",
  great_uncle_or_aunt: "great_nephew_or_niece",
  cousin: "cousin",
  sibling: "sibling",
  brother: "sibling",
  sister: "sibling",
  half_brother: "half_sibling",
  half_sister: "half_sibling",
  half_sibling: "half_sibling",
  spouse: "spouse",
  ex_spouse: "ex_spouse",
  parent: "child",
  grandparent: "grandchild",
  stepparent: "stepchild",
};

export const FAMILY_RELATIONSHIP_LABELS: Record<string, string> = {
  father: "Father",
  mother: "Mother",
  child: "Child",
  son: "Son",
  daughter: "Daughter",
  grandfather: "Grandfather",
  grandmother: "Grandmother",
  grandchild: "Grandchild",
  grandson: "Grandson",
  granddaughter: "Granddaughter",
  great_grandfather: "Great-Grandfather",
  great_grandmother: "Great-Grandmother",
  great_grandchild: "Great-Grandchild",
  stepfather: "Stepfather",
  stepmother: "Stepmother",
  stepchild: "Stepchild",
  stepson: "Stepson",
  stepdaughter: "Stepdaughter",
  uncle: "Uncle",
  aunt: "Aunt",
  nephew: "Nephew",
  niece: "Niece",
  nephew_or_niece: "Nephew or Niece",
  uncle_or_aunt: "Uncle or Aunt",
  great_uncle: "Great-Uncle",
  great_aunt: "Great-Aunt",
  great_nephew: "Great-Nephew",
  great_niece: "Great-Niece",
  great_nephew_or_niece: "Great-Nephew or Niece",
  great_uncle_or_aunt: "Great-Uncle or Aunt",
  cousin: "Cousin",
  sibling: "Sibling",
  brother: "Brother",
  sister: "Sister",
  half_brother: "Half-Brother",
  half_sister: "Half-Sister",
  half_sibling: "Half-Sibling",
  spouse: "Spouse",
  ex_spouse: "Ex-Spouse",
  parent: "Parent",
  grandparent: "Grandparent",
  stepparent: "Stepparent",
  partner: "Partner",
  ex_partner: "Ex-Partner",
  married: "Spouse",
  divorced: "Ex-Spouse",
  adoptive_father: "Adoptive Father",
  adoptive_mother: "Adoptive Mother",
  adoptive_parent: "Adoptive Parent",
  adoptive_child: "Adoptive Child",
  adoptive_son: "Adoptive Son",
  adoptive_daughter: "Adoptive Daughter",
};

export function deriveLineageRole(
  isChild: boolean,
  sex: string | null | undefined,
  lineageType: string
): string {
  let role = isChild ? "parent" : "child";
  if (isChild) {
    if (sex === "male") role = "father";
    else if (sex === "female") role = "mother";
  } else {
    if (sex === "male") role = "son";
    else if (sex === "female") role = "daughter";
  }
  if (lineageType === "step") {
    role = "step" + role;
  } else if (lineageType === "adoptive") {
    role = "adoptive_" + role;
  }
  return role;
}

export const FAMILY_RELATIONSHIP_CATEGORIES: Record<string, string> = {
  father: "parent",
  mother: "parent",
  parent: "parent",
  stepfather: "parent",
  stepmother: "parent",
  stepparent: "parent",
  child: "child",
  son: "child",
  daughter: "child",
  stepchild: "child",
  stepson: "child",
  stepdaughter: "child",
  grandfather: "grandparent",
  grandmother: "grandparent",
  grandparent: "grandparent",
  grandchild: "grandchild",
  grandson: "grandchild",
  granddaughter: "grandchild",
  great_grandfather: "great_grandparent",
  great_grandmother: "great_grandparent",
  great_grandchild: "great_grandchild",
  sibling: "sibling",
  brother: "sibling",
  sister: "sibling",
  half_brother: "sibling",
  half_sister: "sibling",
  half_sibling: "sibling",
  uncle: "extended",
  aunt: "extended",
  nephew: "extended",
  niece: "extended",
  nephew_or_niece: "extended",
  uncle_or_aunt: "extended",
  great_uncle: "extended",
  great_aunt: "extended",
  great_nephew: "extended",
  great_niece: "extended",
  great_nephew_or_niece: "extended",
  great_uncle_or_aunt: "extended",
  cousin: "extended",
  spouse: "partner",
  ex_spouse: "partner",
};

export const FAMILY_RELATIONSHIP_RULES: Array<{
  if: [string, string];
  then: string;
}> = [
  { if: ["father", "father"], then: "grandfather" },
  { if: ["mother", "father"], then: "grandfather" },
  { if: ["father", "mother"], then: "grandmother" },
  { if: ["mother", "mother"], then: "grandmother" },
  { if: ["father", "grandfather"], then: "great_grandfather" },
  { if: ["mother", "grandfather"], then: "great_grandfather" },
  { if: ["father", "grandmother"], then: "great_grandmother" },
  { if: ["mother", "grandmother"], then: "great_grandmother" },
  { if: ["sibling", "father"], then: "uncle" },
  { if: ["sibling", "mother"], then: "aunt" },
  { if: ["child", "sibling"], then: "nephew_or_niece" },
  { if: ["child", "uncle"], then: "cousin" },
  { if: ["child", "aunt"], then: "cousin" },
];

export const insertRelationshipSchema = createInsertSchema(relationships).omit({
  id: true,
  createdAt: true,
}).extend({
  familyRelationshipType: z.enum(FAMILY_RELATIONSHIP_TYPES).nullable().optional(),
});

export const insertLineageSchema = createInsertSchema(lineage).omit({
  id: true,
  createdAt: true,
});

export const insertPartnershipSchema = createInsertSchema(partnerships).omit({
  id: true,
  createdAt: true,
});

export const insertUserSchema = createInsertSchema(users).omit({
  id: true,
  createdAt: true,
});

export const insertGroupSchema = createInsertSchema(groups).omit({
  id: true,
  createdAt: true,
});

export const insertSubGroupSchema = createInsertSchema(subGroups).omit({
  id: true,
  createdAt: true,
});

export const insertGroupNoteSchema = createInsertSchema(groupNotes).omit({
  id: true,
  createdAt: true,
});

export const insertRelationshipTypeSchema = createInsertSchema(relationshipTypes)
  .omit({
    id: true,
    createdAt: true,
  })
  .extend({
    value: z.number().int().min(1).max(255),
  });

export const insertApiKeySchema = createInsertSchema(apiKeys).omit({
  id: true,
  createdAt: true,
  lastUsedAt: true,
});

export const insertSsoConfigSchema = createInsertSchema(ssoConfig).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertSocialAccountSchema = createInsertSchema(socialAccounts).omit({
  id: true,
  createdAt: true,
  sentNotes: true, // written only by notes ingest
  aiBackendNotes: true, // written only by the summary queue
});

export const insertSocialAccountTypeSchema = createInsertSchema(socialAccountTypes).omit({
  id: true,
  createdAt: true,
});

export const insertSocialProfileVersionSchema = createInsertSchema(socialProfileVersions).omit({
  id: true,
  detectedAt: true,
});

export const insertSocialAccountHistorySchema = createInsertSchema(socialAccountHistory).omit({
  id: true,
  detectedAt: true,
});

export const insertSocialFollowSchema = createInsertSchema(socialFollows).omit({
  detectedAt: true,
});

export const insertSocialNetworkChangeSchema = createInsertSchema(socialNetworkChanges).omit({
  id: true,
  detectedAt: true,
});

export const insertSocialAccountPostSchema = createInsertSchema(socialAccountPosts)
  .omit({
    id: true,
    createdAt: true,
    updatedAt: true,
    seenBy: true, // written only by the stories scraper's seen-by route
    captureType: true, // written only by story ingest
  })
  .extend({
    coauthorAccountIds: z.array(z.string()).optional(),
    mediaSha256s: z.array(z.string()).optional(),
    cfFieldObservedAt: z.record(z.string()).optional(),
  });

export const insertSocialPostCommentSchema = createInsertSchema(socialPostComments).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertAppSettingSchema = createInsertSchema(appSettings);

export const insertPhotoSchema = createInsertSchema(photos).omit({
  uploadedAt: true,
}).extend({
  id: z.string().optional(),
});

export const insertTaskSchema = createInsertSchema(tasks).omit({
  id: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
});

export const insertImageTaskGroupSchema = createInsertSchema(imageTaskGroups).omit({
  id: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
});

export const insertImageTaskSchema = createInsertSchema(imageTasks).omit({
  id: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
});

export const insertFaceSchema = createInsertSchema(faces).omit({
  id: true,
  createdAt: true,
});

export const insertAiChatSchema = createInsertSchema(aiChats).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertDailyNoteSchema = createInsertSchema(dailyNotes).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertDailyNoteEventSchema = createInsertSchema(dailyNoteEvents).omit({
  id: true,
  createdAt: true,
});

export const insertDailyNoteInvolvedPartySchema = createInsertSchema(dailyNoteInvolvedParties).omit({
  id: true,
});

export const insertDailyNoteAuditLogSchema = createInsertSchema(dailyNoteAuditLogs).omit({
  id: true,
  timestamp: true,
});

export const insertExtensionSessionSchema = createInsertSchema(extensionSessions).omit({
  id: true,
  createdAt: true,
  lastAccessedAt: true,
});

export const insertExtensionAuthCodeSchema = createInsertSchema(extensionAuthCodes).omit({
  id: true,
  createdAt: true,
});

export const insertTruePersonSearchSchema = createInsertSchema(truePersonSearch).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  importDate: true,
});

export const insertPendingSocialAccountImportSchema = createInsertSchema(pendingSocialAccountImports).omit({
  createdAt: true,
  updatedAt: true,
});

export type PendingSocialAccountImport = typeof pendingSocialAccountImports.$inferSelect;
export type InsertPendingSocialAccountImport = z.infer<typeof insertPendingSocialAccountImportSchema>;

export type Insight = typeof insights.$inferSelect;
export type InsertInsight = typeof insights.$inferInsert;
export type Event = typeof events.$inferSelect;
export type InsertEvent = typeof events.$inferInsert;
export type OsintScan = typeof osintScans.$inferSelect;
export type HistoricalAccountSummary = typeof historicalAccountSummaries.$inferSelect;
export type SummaryJob = typeof summaryJobs.$inferSelect;
export type StoryScrapeRun = typeof storyScrapeRuns.$inferSelect;
export type StoryImporter = typeof storyImporters.$inferSelect;
export type TrackingJob = typeof trackingJobs.$inferSelect;
export type SocialAccountIssue = typeof socialAccountIssues.$inferSelect;

// Types
export type User = typeof users.$inferSelect;
export type InsertUser = z.infer<typeof insertUserSchema>;
export type ApiKey = typeof apiKeys.$inferSelect;
export type InsertApiKey = z.infer<typeof insertApiKeySchema>;
export type SsoConfig = typeof ssoConfig.$inferSelect;
export type InsertSsoConfig = z.infer<typeof insertSsoConfigSchema>;
export type Person = typeof people.$inferSelect;
export type InsertPerson = z.infer<typeof insertPersonSchema>;
export type PersonAddress = typeof personAddresses.$inferSelect;
/** What GET /api/people/:id adds: the primary address, outdated when it has an end date. */
export type PrimaryAddress = { address: string; outdated: boolean } | null;

export const insertAppKnowledgeSchema = createInsertSchema(appKnowledge).omit({
  id: true,
  createdAt: true,
});
export type AppKnowledge = typeof appKnowledge.$inferSelect;
export type InsertAppKnowledge = z.infer<typeof insertAppKnowledgeSchema>;


export type Note = typeof notes.$inferSelect;
export type InsertNote = z.infer<typeof insertNoteSchema>;

export type Interaction = typeof interactions.$inferSelect;
export type InsertInteraction = z.infer<typeof insertInteractionSchema>;

export type Relationship = typeof relationships.$inferSelect;
export type InsertRelationship = z.infer<typeof insertRelationshipSchema>;

export type Lineage = typeof lineage.$inferSelect;
export type InsertLineage = z.infer<typeof insertLineageSchema>;
export type Partnership = typeof partnerships.$inferSelect;
export type InsertPartnership = z.infer<typeof insertPartnershipSchema>;

export type Group = typeof groups.$inferSelect;
export type InsertGroup = z.infer<typeof insertGroupSchema>;

export type SubGroup = typeof subGroups.$inferSelect;
export type InsertSubGroup = z.infer<typeof insertSubGroupSchema>;

export const SUBGROUP_COLORS = [
  "#6366f1", // Indigo
  "#10b981", // Emerald
  "#f59e0b", // Amber
  "#f43f5e", // Rose
  "#8b5cf6", // Violet
  "#06b6d4", // Cyan
  "#ec4899", // Pink
  "#3b82f6", // Blue
  "#14b8a6", // Teal
  "#f97316", // Orange
  "#84cc16", // Lime
  "#a855f7", // Purple
  "#0284c7", // Sky
  "#e11d48", // Crimson
  "#eab308", // Yellow
  "#d946ef", // Fuchsia
] as const;

export function getRandomSubGroupColor(): string {
  return SUBGROUP_COLORS[Math.floor(Math.random() * SUBGROUP_COLORS.length)];
}

export type GroupNote = typeof groupNotes.$inferSelect;
export type InsertGroupNote = z.infer<typeof insertGroupNoteSchema>;

export type RelationshipType = typeof relationshipTypes.$inferSelect;
export type InsertRelationshipType = z.infer<typeof insertRelationshipTypeSchema>;

export type InteractionType = typeof interactionTypes.$inferSelect;
export type InsertInteractionType = z.infer<typeof insertInteractionTypeSchema>;

export type SocialAccount = typeof socialAccounts.$inferSelect;
export type InsertSocialAccount = z.infer<typeof insertSocialAccountSchema>;

export type SocialAccountType = typeof socialAccountTypes.$inferSelect;
export type InsertSocialAccountType = z.infer<typeof insertSocialAccountTypeSchema>;

export type SocialProfileVersion = typeof socialProfileVersions.$inferSelect;
export type InsertSocialProfileVersion = z.infer<typeof insertSocialProfileVersionSchema>;

export type SocialAccountHistory = typeof socialAccountHistory.$inferSelect;
export type InsertSocialAccountHistory = z.infer<typeof insertSocialAccountHistorySchema>;

/** Shape of the socialAccountHistory.delta jsonb column. Null on neighbour entries. */
export interface SocialAccountHistoryDelta {
  followersAdded?: string[];
  followersLost?: string[];
  followingAdded?: string[];
  followingLost?: string[];
  /** Post ids, on a captureScope 'posts' entry. */
  postsAdded?: string[];
  postsDeleted?: string[];
}

/** Which profile fields a history entry can report as changed. */
export type SocialProfileField = "username" | "nickname" | "bio" | "location" | "image";

/** Which entries a history listing asks for. Note the British spelling of the kind. */
export type SocialAccountHistoryKind = "direct" | "neighbour" | "all";

/** Just enough of an account to render it as a chip, avatar and all. */
export type HistoryAccountRef = {
  id: string;
  username: string;
  nickname: string | null;
  imageUrl: string | null;
  isHqImage: boolean;
};

/**
 * How a profile picture moved between tiers (profile-image-tiers-plan.md §4).
 * LQ is the 150px copy every list renders; HQ is the 1080px copy the profile
 * page and graph sidebar prefer. "improved" is the same picture at a higher
 * resolution — not a change to the picture, so it does not move "last changed".
 */
export const PROFILE_IMAGE_CHANGE_LABELS = {
  added_lq: "profile image added (LQ)",
  added_hq: "profile image added (HQ)",
  updated_lq: "profile image updated (LQ)",
  improved: "profile image improved",
  updated_lq_to_hq: "profile image updated (LQ → HQ)",
  updated_hq_to_lq: "profile image updated (HQ → LQ)",
  updated_hq: "profile image updated (HQ)",
} as const;
export type ProfileImageChange = keyof typeof PROFILE_IMAGE_CHANGE_LABELS;

/**
 * A listed history entry: the journal row without `delta`, which is TOASTed and
 * holds up to 10,000 ids. The count columns and profileFieldsChanged are what let
 * the list stay off it.
 */
export type SocialAccountHistoryEntry = Omit<SocialAccountHistory, "delta"> & {
  /** Who revealed this change. Non-null only on 'neighbour' entries. */
  observedVia: HistoryAccountRef | null;
};

/** One page of resolved account ids out of an entry's `delta`. */
export type HistoryAccountList = { total: number; items: HistoryAccountRef[] };

/** Just enough of a post to render it as a thumbnail that opens the post. */
export type HistoryPostRef = {
  id: string;
  socialAccountId: string;
  thumbnailUrl: string | null;
  description: string | null;
  postedAt: Date | string | null;
};

export type HistoryPostList = { total: number; items: HistoryPostRef[] };

/**
 * A single entry with its `delta` resolved into accounts. The lists are named
 * apart from the scalar counts they page through, so one name never carries two
 * shapes.
 */
export type SocialAccountHistoryDetail = SocialAccountHistoryEntry & {
  followersAddedList: HistoryAccountList;
  followersLostList: HistoryAccountList;
  followingAddedList: HistoryAccountList;
  followingLostList: HistoryAccountList;
  postsAddedList: HistoryPostList;
  postsDeletedList: HistoryPostList;
};

export type SocialAccountHistorySummary = {
  direct: number;
  neighbour: number;
  baseline: number;
  firstEntryAt: Date | string | null;
  lastEntryAt: Date | string | null;
};

export type SocialFollow = typeof socialFollows.$inferSelect;
export type InsertSocialFollow = z.infer<typeof insertSocialFollowSchema>;

export type SocialNetworkState = {
  socialAccountId: string;
  followerCount: number;
  followingCount: number;
  updatedAt: Date | null;
  followers?: string[];
  following?: string[];
};

export type SocialNetworkChange = typeof socialNetworkChanges.$inferSelect;
export type InsertSocialNetworkChange = z.infer<typeof insertSocialNetworkChangeSchema>;

export type SocialAccountPost = typeof socialAccountPosts.$inferSelect;
export type SocialAccountPostTag = typeof socialAccountPostTags.$inferSelect;
export type InstagramHighlight = typeof instagramHighlights.$inferSelect;
export type InstagramHighlightMembership = typeof instagramHighlightMemberships.$inferSelect;
/** GET /api/social-accounts/:id/highlights: every set, deleted ones too, with every stint and the story row it resolves to. */
export type HighlightWithStints = InstagramHighlight & { stints: (InstagramHighlightMembership & { postId: string })[] };
export type InsertSocialAccountPost = z.infer<typeof insertSocialAccountPostSchema>;

export type SocialPostComment = typeof socialPostComments.$inferSelect;
export type InsertSocialPostComment = z.infer<typeof insertSocialPostCommentSchema>;
export type SocialPostCommentWithAccount = SocialPostComment & {
  accountId?: string | null;
  accountImageUrl?: string | null;
};

export type SocialAccountWithCurrentProfile = SocialAccount & {
  currentProfile: (SocialProfileVersion & { isHqImage: boolean }) | null;
  latestState: SocialNetworkState | null;
  latestImportFollowers?: Date | string | null;
  latestImportFollowing?: Date | string | null;
  capturedPostsCount?: number;
};

export type AppSetting = typeof appSettings.$inferSelect;
export type InsertAppSetting = z.infer<typeof insertAppSettingSchema>;

export type Photo = typeof photos.$inferSelect;
export type InsertPhoto = z.infer<typeof insertPhotoSchema>;

export type Task = typeof tasks.$inferSelect;
export type InsertTask = z.infer<typeof insertTaskSchema>;

export type ImageTaskGroup = typeof imageTaskGroups.$inferSelect;
export type InsertImageTaskGroup = z.infer<typeof insertImageTaskGroupSchema>;

export type ImageTask = typeof imageTasks.$inferSelect;
export type InsertImageTask = z.infer<typeof insertImageTaskSchema>;

export type Face = typeof faces.$inferSelect;
export type InsertFace = z.infer<typeof insertFaceSchema>;

export type SexGuessQueueItem = typeof sexGuessQueue.$inferSelect;

export type AiChatAttachment = {
  name: string;
  /** Mime type or short kind label (e.g. "text/plain", "application/json"). */
  type: string;
  /** Raw text content of the attachment. Files are read as text on the client. */
  content: string;
};
/** A person or social account pinned to an AI chat; the model fetches details with its tools. */
export type AiChatContextEntity = {
  type: "person" | "social_account";
  id: string;
  /** Display name or @handle, resolved server-side when pinned. */
  label: string;
};
/**
 * Trace of a tool/skill invocation made by the LLM while answering an assistant
 * turn. Stored on the assistant message so that the icon-box visualization shown
 * in the chat UI survives reload, branch, and regenerate.
 */
export type AiToolCallTrace = {
  /** Stable tool name from the server registry (e.g. "person_search"). */
  name: string;
  /** Icon key from the registry — client maps this to a Lucide icon. */
  icon: string;
  /** Human-readable label for tooltip in the UI. */
  label: string;
  /** Raw JSON args the model passed to the tool (already validated). */
  args: Record<string, unknown>;
  /** Short one-line summary of the tool result (e.g. "Found 3 people"). */
  summary: string;
  /** Whether the tool ran successfully. */
  ok: boolean;
};

/**
 * A question the chat LLM asks the user via the `ask_user` tool. The server
 * emits these in a `user_question_request` stream event; the client renders a
 * form and POSTs back `AiUserAnswer[]`.
 */
export type AiUserQuestion =
  | { type: "true_false"; question: string }
  | { type: "multiple_choice"; question: string; choices: string[]; allowOther?: boolean }
  | { type: "open_ended"; question: string }
  | { type: "slider"; question: string; lowLabel: string; highLabel: string };

export type AiUserAnswer = {
  question: string;
  type: AiUserQuestion["type"];
  /** boolean (true_false), string (multiple_choice / open_ended), 0–100 number (slider). */
  answer: boolean | string | number | null;
};

export type AiChatMessage = {
  role: "user" | "assistant";
  content: string;
  attachments?: AiChatAttachment[];
  /** Present on assistant messages that involved tool calls. */
  toolCalls?: AiToolCallTrace[];
  /** Clickable links displayed at the bottom of the chat bubble. */
  links?: { url: string; title: string }[];
};
export type AiChat = typeof aiChats.$inferSelect;
export type InsertAiChat = z.infer<typeof insertAiChatSchema>;

export type ExtensionSession = typeof extensionSessions.$inferSelect;
export type InsertExtensionSession = z.infer<typeof insertExtensionSessionSchema>;

export type ExtensionAuthCode = typeof extensionAuthCodes.$inferSelect;
export type InsertExtensionAuthCode = z.infer<typeof insertExtensionAuthCodeSchema>;

export type TruePersonSearch = typeof truePersonSearch.$inferSelect;
export type InsertTruePersonSearch = z.infer<typeof insertTruePersonSearchSchema>;

export type DailyNote = typeof dailyNotes.$inferSelect;
export type InsertDailyNote = z.infer<typeof insertDailyNoteSchema>;
export type DailyNoteEvent = typeof dailyNoteEvents.$inferSelect;
export type InsertDailyNoteEvent = z.infer<typeof insertDailyNoteEventSchema>;
export type DailyNoteInvolvedParty = typeof dailyNoteInvolvedParties.$inferSelect;
export type InsertDailyNoteInvolvedParty = z.infer<typeof insertDailyNoteInvolvedPartySchema>;
export type DailyNoteAuditLog = typeof dailyNoteAuditLogs.$inferSelect;
export type InsertDailyNoteAuditLog = z.infer<typeof insertDailyNoteAuditLogSchema>;

export type Schooling = typeof schooling.$inferSelect;
export type InsertSchooling = typeof schooling.$inferInsert;

export type DailyNoteInvolvedPartyWithLabel = DailyNoteInvolvedParty & { label: string };

export type DailyNoteWithDetails = DailyNote & {
  events: DailyNoteEvent[];
  involvedParties: DailyNoteInvolvedPartyWithLabel[];
  auditLogs: DailyNoteAuditLog[];
  isEditable: boolean;
  isLockedEditable: boolean; // true if older than 1 day but can be edited with PIN
};

// Extended types for API responses with relations
export type RelationshipWithPerson = Relationship & {
  toPerson: Person;
  type?: RelationshipType;
};

// Response shape for GET /api/people/:personId/relationships-grouped.
// Relationships are grouped by relationship type so the UI can render
// each type's chips together with cached colors in a single API call.
export type RelationshipsGroupedResponse = {
  groups: Array<{
    type: {
      id: string | null;
      name: string;
      color: string;
      value: number;
    };
    relationships: Array<{
      id: string;
      notes: string | null;
      relationshipLabel?: string | null;
      toPerson: {
        id: string;
        firstName: string;
        lastName: string;
        imageUrl: string | null;
        company: string | null;
        title: string | null;
      };
    }>;
  }>;
};

export type PersonWithRelations = Person & {
  notes: Note[];
  interactions: Interaction[];
  groups: Group[];
  subGroups?: SubGroup[];
  relationships: RelationshipWithPerson[];
  schooling?: Schooling | null;
  socialAccounts?: SocialAccountWithCurrentProfile[];
  primaryAddress?: PrimaryAddress;
};

export type GroupWithNotes = Group & {
  notes: GroupNote[];
};

// Flow item types for unified timeline view
export type FlowItemType = 'note' | 'interaction';

export type FlowItem = {
  id: string;
  type: FlowItemType;
  date: Date;
  content: string;
  imageUuid?: string | null;
  // Interaction-specific
  imageUrl?: string | null;
  title?: string | null;
  description?: string | null;
  interactionType?: InteractionType | null;
  peopleIds?: string[];
  groupIds?: string[];
};

export type FlowResponse = {
  items: FlowItem[];
  nextCursor: string | null;
  hasMore: boolean;
};

export type SocialGraphSettings = {
  hideOrphans: boolean;
  minConnections: number;
  limitExtras: boolean;
  maxExtras: number;
  highlightedAccountId: string | null;
  mode: 'default' | 'blob' | 'single-highlight' | 'multi-highlight';
  blobMergeMultiplier: number;
  singleHighlightAccountId?: string | null;
  singleShowFriendLinks?: boolean;
  singleRemoveExtras?: boolean;
  multiHighlightAccountIds?: string[];
};

export type SocialGraphNode = {
  id: string;
  name: string;
  typeColor: string;
  connectionCount: number;
  val: number;
  size: number;
  mergedNames?: string[];
  ownerPersonId?: string | null;
  ownerName?: string | null;
  ownerImageUrl?: string | null;
};

export type PersonGraphAccountBrief = {
  id: string;
  username: string;
  typeColor: string | null;
  imageUrl: string | null;
};

export type PersonGraphPerson = {
  id: string;
  firstName: string;
  lastName: string;
  company: string | null;
  imageUrl: string | null;
  socialAccountBriefs: PersonGraphAccountBrief[];
};

export type PersonGraphData = {
  view: "person";
  people: PersonGraphPerson[];
  relationships: Array<{
    id: string;
    fromPersonId: string;
    toPersonId: string;
    typeColor: string | null;
  }>;
  groups: Array<{
    id: string;
    name: string;
    color: string;
    members: string[];
    centerAccountId?: string | null;
    crowdMembers?: string[] | null;
    crowdLastCalculatedAt?: string | null;
    crowdMode?: string | null;
    crowdFollowThreshold?: number | null;
  }>;
};

export type SocialGraphLink = {
  source: string;
  target: string;
  mutual: boolean;
  /** Connections view only: interaction strength source→target and target→source (connection-strength-plan.md). */
  forward?: number;
  back?: number;
};

export type SocialGraphData = {
  nodes: SocialGraphNode[];
  links: SocialGraphLink[];
};

export type MegaSearchResult = {
  people: Person[];
  groups: Group[];
  interactions: Interaction[];
  notes: Note[];
  socialProfiles: SocialAccountWithCurrentProfile[];
  dailyNotes: DailyNote[];
  chats: AiChat[];
};

export type UuidLookupResult = {
  type: 'person' | 'social_account' | 'photo';
  id: string;
  route: string;
};

// ── Conversations & Messages Tables ──

export const conversations = pgTable("conversations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  title: text("title"),                          // Optional display name (e.g. email subject, group chat name)
  channelType: text("channel_type").notNull(),   // "phone" | "instagram" | "email" | "discord" | "x" | "facebook" | "generic"
  socialAccountId: varchar("social_account_id")  // Optional FK
    .references(() => socialAccounts.id, { onDelete: "set null" }),
  externalUrl: text("external_url"),              // Optional link back to source
  metadata: jsonb("metadata"),                   // Extensible JSON
  lastMessageAt: timestamp("last_message_at"),   // Denormalized for sorting
  chunkedAt: timestamp("chunked_at"),             // When message_chunks were last rebuilt; null or older than a message = stale
  importDate: timestamp("import_date"),
  importUuid: varchar("import_uuid"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("conversations_last_message_at_idx").on(t.lastMessageAt),
  index("conversations_channel_type_idx").on(t.channelType),
  index("conversations_social_account_id_idx").on(t.socialAccountId),
  index("idx_conversations_metadata_gin").using("gin", t.metadata),
]);

export const messages = pgTable("messages", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  conversationId: varchar("conversation_id").notNull()
    .references(() => conversations.id, { onDelete: "cascade" }),
  senderPersonId: varchar("sender_person_id")
    .references(() => people.id, { onDelete: "set null" }),
  senderSocialAccountId: varchar("sender_social_account_id")
    .references(() => socialAccounts.id, { onDelete: "set null" }),
  content: text("content"),                        // Message body (plain text or HTML)
  contentType: text("content_type").notNull().default("text"),  // "text" | "html" | "media"
  imageUuids: text("image_uuids").array().default(sql`ARRAY[]::text[]`),  // Optional array of image UUIDs
  attachments: jsonb("attachments"),               // Array of metadata objects
  externalId: text("external_id"),                 // Platform-specific ID
  sentAt: timestamp("sent_at"),                    // Custom date sent (e.g., historical messages)
  metadata: jsonb("metadata"),                     // Extensible
  importDate: timestamp("import_date"),
  importUuid: varchar("import_uuid"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("messages_conversation_sent_at_idx").on(t.conversationId, t.sentAt),
  index("messages_external_id_idx").on(t.externalId),
  index("messages_sender_person_idx").on(t.senderPersonId),
  index("messages_sender_social_idx").on(t.senderSocialAccountId),
]);

export const messageRecipients = pgTable("message_recipients", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  messageId: varchar("message_id").notNull()
    .references(() => messages.id, { onDelete: "cascade" }),
  personId: varchar("person_id")
    .references(() => people.id, { onDelete: "set null" }),
  socialAccountId: varchar("social_account_id")
    .references(() => socialAccounts.id, { onDelete: "set null" }),
  recipientType: text("recipient_type").notNull().default("to"),  // "to" | "cc" | "bcc"
  importDate: timestamp("import_date"),
  importUuid: varchar("import_uuid"),
}, (t) => [
  index("message_recipients_message_idx").on(t.messageId),
  index("message_recipients_person_idx").on(t.personId),
  index("message_recipients_social_idx").on(t.socialAccountId),
]);

export const conversationParticipants = pgTable("conversation_participants", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  conversationId: varchar("conversation_id").notNull()
    .references(() => conversations.id, { onDelete: "cascade" }),
  personId: varchar("person_id")
    .references(() => people.id, { onDelete: "set null" }),
  socialAccountId: varchar("social_account_id")
    .references(() => socialAccounts.id, { onDelete: "set null" }),
  role: text("role").notNull().default("participant"),  // "participant" | "owner"
  joinedAt: timestamp("joined_at").notNull().defaultNow(),
  importDate: timestamp("import_date"),
  importUuid: varchar("import_uuid"),
}, (t) => [
  index("conversation_participants_conv_idx").on(t.conversationId),
  index("conversation_participants_person_idx").on(t.personId),
  index("conversation_participants_social_idx").on(t.socialAccountId),
]);

// Overlapping windows of a conversation's messages, each one point in the
// universal vector collection (the chunk id is the Qdrant point id). Rebuilt by
// server/message-chunks.ts; content_hash lets a rebuild keep unchanged chunks.
export const messageChunks = pgTable("message_chunks", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  conversationId: varchar("conversation_id").notNull()
    .references(() => conversations.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull(),                   // 0-based position in the conversation
  messageIds: text("message_ids").array().notNull(), // chronological; overlap messages appear in two chunks
  startAt: timestamp("start_at"),
  endAt: timestamp("end_at"),
  charCount: integer("char_count").notNull(),
  contentHash: text("content_hash").notNull(),
  vectorSyncedAt: timestamp("vector_synced_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("message_chunks_conversation_idx").on(t.conversationId, t.seq),
]);

// Zod insert schemas
export const insertConversationSchema = createInsertSchema(conversations)
  .omit({ id: true, createdAt: true });
export const insertMessageSchema = createInsertSchema(messages).omit({ id: true, createdAt: true });
export const insertMessageRecipientSchema = createInsertSchema(messageRecipients).omit({ id: true });
export const insertConversationParticipantSchema = createInsertSchema(conversationParticipants).omit({ id: true });

// Typed shapes for the messages.attachments / messages.metadata jsonb columns.
// Written by the Instagram DM import (server/task-worker.ts) and read by the
// message rendering components.
export interface MessageAttachment {
  type: "video" | "audio" | "file";
  /** Serving URL (/api/prm-s3/media/... or presigned). Absent when unavailable. */
  url?: string;
  /** Original path/URL inside the source export */
  originalUri?: string;
  mimeType?: string;
  sizeBytes?: number;
  /** Unix seconds from the source platform */
  creationTimestamp?: number;
  /** True when the source no longer has the file (e.g. expired CDN link) */
  unavailable?: boolean;
  reason?: "expired-cdn-url" | "file-missing";
}

export interface MessageMetadata {
  reactions?: { actor: string; emoji: string }[];
  share?: { link?: string; text?: string };
  callDurationSec?: number;
  /** Raw sender display name from an import, for senders without a PRM entity */
  senderName?: string;
}

// Types
export type Conversation = typeof conversations.$inferSelect;
export type InsertConversation = z.infer<typeof insertConversationSchema>;
export type Message = typeof messages.$inferSelect;
export type MessageChunk = typeof messageChunks.$inferSelect;
export type InsertMessage = z.infer<typeof insertMessageSchema>;
export type MessageRecipient = typeof messageRecipients.$inferSelect;
export type InsertMessageRecipient = z.infer<typeof insertMessageRecipientSchema>;
export type ConversationParticipant = typeof conversationParticipants.$inferSelect;
export type InsertConversationParticipant = z.infer<typeof insertConversationParticipantSchema>;

// Relations
export const conversationsRelations = relations(conversations, ({ one, many }) => ({
  socialAccount: one(socialAccounts, {
    fields: [conversations.socialAccountId],
    references: [socialAccounts.id],
  }),
  messages: many(messages),
  participants: many(conversationParticipants),
}));

export const messagesRelations = relations(messages, ({ one, many }) => ({
  conversation: one(conversations, {
    fields: [messages.conversationId],
    references: [conversations.id],
  }),
  senderPerson: one(people, {
    fields: [messages.senderPersonId],
    references: [people.id],
  }),
  senderSocialAccount: one(socialAccounts, {
    fields: [messages.senderSocialAccountId],
    references: [socialAccounts.id],
  }),
  recipients: many(messageRecipients),
}));

export const messageRecipientsRelations = relations(messageRecipients, ({ one }) => ({
  message: one(messages, {
    fields: [messageRecipients.messageId],
    references: [messages.id],
  }),
  person: one(people, {
    fields: [messageRecipients.personId],
    references: [people.id],
  }),
  socialAccount: one(socialAccounts, {
    fields: [messageRecipients.socialAccountId],
    references: [socialAccounts.id],
  }),
}));

export const conversationParticipantsRelations = relations(conversationParticipants, ({ one }) => ({
  conversation: one(conversations, {
    fields: [conversationParticipants.conversationId],
    references: [conversations.id],
  }),
  person: one(people, {
    fields: [conversationParticipants.personId],
    references: [people.id],
  }),
  socialAccount: one(socialAccounts, {
    fields: [conversationParticipants.socialAccountId],
    references: [socialAccounts.id],
  }),
}));

export {
  cleanPhoneNumberForStorage,
  formatPhoneNumberForDisplay,
  getTruePeopleSearchUrl,
} from "./phone-utils";

// ────────────────────────────────────────────────────────────────────────────
// Describe Me LLM Hooks & Selective Apply Schemas
// ────────────────────────────────────────────────────────────────────────────

export const potentialInteractionSchema = z.object({
  id: z.string(),
  title: z.string().trim().default(""),
  date: z.string(), // ISO-8601 or YYYY-MM-DD
  description: z.string().trim().default(""),
  type: z.string().optional(),
  selected: z.boolean().default(true),
});
export type PotentialInteraction = z.infer<typeof potentialInteractionSchema>;

export const potentialNoteSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  content: z.string().trim().min(1),
  selected: z.boolean().default(true),
});
export type PotentialNote = z.infer<typeof potentialNoteSchema>;

export const potentialTagSchema = z.object({
  id: z.string(),
  tag: z.string().trim().min(1),
  selected: z.boolean().default(true),
});
export type PotentialTag = z.infer<typeof potentialTagSchema>;

export const describeMeExtractionResultSchema = z.object({
  potentialInteractions: z.array(potentialInteractionSchema),
  potentialNotes: z.array(potentialNoteSchema),
  potentialTags: z.array(potentialTagSchema),
  transcript: z.string().optional(),
});
export type DescribeMeExtractionResult = z.infer<typeof describeMeExtractionResultSchema>;

export const applyDescribeMeSchema = z.object({
  personId: z.string().min(1),
  notes: z.array(z.object({
    title: z.string().optional(),
    content: z.string().trim().min(1),
  })).max(50).default([]),
  interactions: z.array(z.object({
    title: z.string().trim().optional(),
    description: z.string().trim().optional(),
    date: z.string().min(1),
    type: z.string().optional(),
    typeId: z.string().optional(),
  })).max(50).default([]),
  tags: z.array(z.string().trim().min(1)).max(100).default([]),
  bullets: z.array(z.string().trim().min(1)).max(50).optional(), // legacy compatibility
});
export type ApplyDescribeMeInput = z.infer<typeof applyDescribeMeSchema>;

// ── Centrifuge integration tables ─────────────────────────────────────────────

export const accountMerges = pgTable("account_merges", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  survivorId: varchar("survivor_id").notNull(),
  duplicateId: varchar("duplicate_id").notNull(),
  mergeCommitHash: text("merge_commit_hash").unique(),
  duplicateSnapshot: jsonb("duplicate_snapshot").notNull(),
  moved: jsonb("moved").notNull(),
  origin: text("origin").notNull(), // 'local' | 'remote'
  mergedAt: timestamp("merged_at").notNull().defaultNow(),
  undoneAt: timestamp("undone_at"),
  undoneByAdmin: text("undone_by_admin"),
}, (t) => [
  index("account_merges_duplicate_id_idx").on(t.duplicateId),
  index("account_merges_survivor_id_idx").on(t.survivorId),
]);

export const centrifugeOutbox = pgTable("centrifuge_outbox", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  kind: text("kind").notNull(), // 'observation' | 'analysis' | 'edit'
  localEntityId: varchar("local_entity_id").notNull(),
  commit: jsonb("commit").notNull(),
  status: text("status").notNull().default("pending"), // 'pending' | 'sent' | 'failed' | 'conflict'
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  result: jsonb("result"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  sentAt: timestamp("sent_at"),
}, (t) => [
  index("centrifuge_outbox_status_id_idx").on(t.status, t.id),
  // "Already queued?" checks look commits up by entity and by history row; without these they scan the whole outbox.
  index("centrifuge_outbox_entity_idx").on(t.localEntityId, sql`(${t.commit}->>'entityType')`),
  index("centrifuge_outbox_history_idx").on(sql`(${t.commit}->>'historyId')`),
]);

export const centrifugeSyncState = pgTable("centrifuge_sync_state", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/** Current nickname of each other PRM seen on commits. History rows keep only the uuid, so a rename shows everywhere. */
export const centrifugeInstances = pgTable("centrifuge_instances", {
  uuid: text("uuid").primaryKey(),
  nickname: text("nickname").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const centrifugeMediaJobs = pgTable("centrifuge_media_jobs", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  sha256: text("sha256").notNull(),
  target: jsonb("target").notNull(),
  status: text("status").notNull().default("pending"), // 'pending' | 'done' | 'failed'
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  nextAttemptAt: timestamp("next_attempt_at").notNull().defaultNow(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  unique("centrifuge_media_jobs_sha256_target_uniq").on(t.sha256, t.target),
  index("centrifuge_media_jobs_status_next_attempt_idx").on(t.status, t.nextAttemptAt),
]);

export const centrifugeBlocklist = pgTable("centrifuge_blocklist", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  centrifugeId: varchar("centrifuge_id"),
  accountId: varchar("account_id").references(() => socialAccounts.id, { onDelete: "set null" }),
  typeId: varchar("type_id"),
  platformUserId: text("platform_user_id"),
  username: text("username"),
  reason: text("reason").notNull(), // 'deleted' | 'banned'
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("centrifuge_blocklist_centrifuge_id_idx").on(t.centrifugeId),
  index("centrifuge_blocklist_type_platform_idx").on(t.typeId, t.platformUserId),
  index("centrifuge_blocklist_type_lower_username_idx").on(t.typeId, sql`lower(${t.username})`),
]);

// DECISION: centrifuge_analysis_history is not in PLAN §15.2. It holds pulled analysis results
// that are not written onto the photo/post/account (D46 "store it only as a history row", PLAN §15.4 step 4).
export const centrifugeAnalysisHistory = pgTable("centrifuge_analysis_history", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  target: text("target").notNull(),
  kind: text("kind").notNull(),
  commitHash: text("commit_hash").notNull().unique(),
  basedOn: text("based_on").notNull(),
  model: text("model").notNull(),
  authorInstance: text("author_instance"),
  authorNickname: text("author_nickname"),
  result: jsonb("result").notNull(),
  acceptedAt: timestamp("accepted_at").notNull(),
  isOwn: boolean("is_own").notNull().default(false),
}, (t) => [
  index("centrifuge_analysis_history_target_kind_idx").on(t.target, t.kind),
]);

export const insertAccountMergeSchema = createInsertSchema(accountMerges).omit({ id: true, mergedAt: true });
export type AccountMerge = typeof accountMerges.$inferSelect;
export type InsertAccountMerge = z.infer<typeof insertAccountMergeSchema>;

export const insertCentrifugeOutboxSchema = createInsertSchema(centrifugeOutbox).omit({ id: true, createdAt: true });
export type CentrifugeOutbox = typeof centrifugeOutbox.$inferSelect;
export type InsertCentrifugeOutbox = z.infer<typeof insertCentrifugeOutboxSchema>;

export const insertCentrifugeSyncStateSchema = createInsertSchema(centrifugeSyncState).omit({ updatedAt: true });
export type CentrifugeSyncState = typeof centrifugeSyncState.$inferSelect;
export type InsertCentrifugeSyncState = z.infer<typeof insertCentrifugeSyncStateSchema>;

export const insertCentrifugeMediaJobSchema = createInsertSchema(centrifugeMediaJobs).omit({ id: true, createdAt: true });
export type CentrifugeMediaJob = typeof centrifugeMediaJobs.$inferSelect;
export type InsertCentrifugeMediaJob = z.infer<typeof insertCentrifugeMediaJobSchema>;

export const insertCentrifugeBlocklistSchema = createInsertSchema(centrifugeBlocklist).omit({ id: true, createdAt: true });
export type CentrifugeBlocklist = typeof centrifugeBlocklist.$inferSelect;
export type InsertCentrifugeBlocklist = z.infer<typeof insertCentrifugeBlocklistSchema>;

export const insertCentrifugeAnalysisHistorySchema = createInsertSchema(centrifugeAnalysisHistory).omit({ id: true });
export type CentrifugeAnalysisHistory = typeof centrifugeAnalysisHistory.$inferSelect;
export type InsertCentrifugeAnalysisHistory = z.infer<typeof insertCentrifugeAnalysisHistorySchema>;



