import {
  ACCOUNT_SET_FIELDS,
  ACCOUNT_TYPES,
  POST_SET_FIELDS,
  type AccountTypeSlug,
} from "@centrifuge/protocol";
import type { SocialAccount, SocialAccountPost } from "@shared/schema";
import { sanitizeHttpUrl } from "../url-validation";

const identity = (v: unknown) => v;

const dateToIso = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return v;
  return String(v);
};

const isoToDate = (v: unknown): Date | null => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === "string") return new Date(v);
  return null;
};

export function typeIdToSlug(typeId: string | null): AccountTypeSlug | null {
  if (!typeId) return null;
  const found = ACCOUNT_TYPES.find((t) => t.prmId === typeId);
  return found ? found.slug : null;
}

export function slugToTypeId(slug: AccountTypeSlug): string {
  const found = ACCOUNT_TYPES.find((t) => t.slug === slug);
  if (!found) {
    throw new Error(`Unknown protocol account type slug: ${slug}`);
  }
  return found.prmId;
}

export const ACCOUNT_FIELDS: ReadonlyArray<{
  prm: keyof SocialAccount;
  cf: (typeof ACCOUNT_SET_FIELDS)[number];
  toCf: (v: unknown) => unknown;
  fromCf: (v: unknown) => unknown;
}> = [
  { prm: "username", cf: "username", toCf: identity, fromCf: identity },
  { prm: "nickname", cf: "nickname", toCf: identity, fromCf: identity },
  { prm: "bio", cf: "bio", toCf: identity, fromCf: identity },
  { prm: "location", cf: "location", toCf: identity, fromCf: identity },
  {
    prm: "accountUrl",
    cf: "account_url",
    toCf: identity,
    // Peers are untrusted: drop javascript:/data:/etc. so they never reach an href.
    fromCf: (v) => sanitizeHttpUrl(typeof v === "string" ? v : null),
  },
  { prm: "isPrivate", cf: "is_private", toCf: identity, fromCf: identity },
  { prm: "joinedAt", cf: "joined_at", toCf: dateToIso, fromCf: isoToDate },
  { prm: "followersCount", cf: "followers_count", toCf: identity, fromCf: identity },
  { prm: "followingCount", cf: "following_count", toCf: identity, fromCf: identity },
  { prm: "reportedFollowersCount", cf: "reported_followers_count", toCf: identity, fromCf: identity },
  { prm: "reportedFollowingCount", cf: "reported_following_count", toCf: identity, fromCf: identity },
  { prm: "reportedPostsCount", cf: "reported_posts_count", toCf: identity, fromCf: identity },
  {
    prm: "typeId",
    cf: "type_slug",
    toCf: (v) => typeIdToSlug((v as string | null) ?? null),
    fromCf: (v) => (v ? slugToTypeId(v as AccountTypeSlug) : null),
  },
  { prm: "instagramUserId", cf: "platform_user_id", toCf: identity, fromCf: identity },
  // Verified in server/routes/pending-imports.ts:249: isSimple=true means bare neighbour reference.
  { prm: "isSimple", cf: "is_stub", toCf: identity, fromCf: identity },
];

export const POST_FIELDS: ReadonlyArray<{
  prm: keyof SocialAccountPost;
  cf: (typeof POST_SET_FIELDS)[number];
  toCf: (v: unknown) => unknown;
  fromCf: (v: unknown) => unknown;
}> = [
  { prm: "socialAccountId", cf: "account_id", toCf: identity, fromCf: identity },
  { prm: "instagramPk", cf: "platform_pk", toCf: identity, fromCf: identity },
  { prm: "postType", cf: "post_type", toCf: identity, fromCf: identity },
  { prm: "captureType", cf: "capture_type", toCf: identity, fromCf: identity },
  { prm: "description", cf: "description", toCf: identity, fromCf: identity },
  { prm: "postedAt", cf: "posted_at", toCf: dateToIso, fromCf: isoToDate },
  { prm: "likeCount", cf: "like_count", toCf: identity, fromCf: identity },
  { prm: "likesHidden", cf: "likes_hidden", toCf: identity, fromCf: identity },
  { prm: "commentCount", cf: "comment_count", toCf: identity, fromCf: identity },
  { prm: "metadata", cf: "metadata", toCf: identity, fromCf: identity },
  { prm: "scrapedFrom", cf: "scraped_from", toCf: identity, fromCf: identity },
  { prm: "isDeleted", cf: "is_deleted", toCf: identity, fromCf: identity },
];
