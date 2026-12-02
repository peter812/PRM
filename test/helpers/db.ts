import { sql } from "drizzle-orm";
import {
  photos,
  socialAccountPosts,
  socialAccounts,
  type InsertPhoto,
  type InsertSocialAccount,
  type InsertSocialAccountPost,
  type Photo,
  type SocialAccount,
  type SocialAccountPost,
} from "@shared/schema";
import { db } from "../../server/db";
import { seedAccountTypes } from "../../server/centrifuge/account-types";
import { slugToTypeId } from "../../server/centrifuge/fields-map";

/** Truncates every table in public and re-seeds the five protocol account types. */
export async function resetDb(): Promise<void> {
  const result = await db.execute(sql`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  `);
  const tables = (result.rows as Array<{ tablename: string }>)
    .map((r) => `"${r.tablename.replace(/"/g, '""')}"`)
    .filter(Boolean);

  if (tables.length > 0) {
    await db.execute(sql.raw(`TRUNCATE TABLE ${tables.join(", ")} RESTART IDENTITY CASCADE`));
  }

  await seedAccountTypes();
}

let seq = 0;
function nextSeq(): number {
  seq += 1;
  return seq;
}

export async function insertAccount(p: Partial<InsertSocialAccount> & { id?: string } = {}): Promise<SocialAccount> {
  const n = nextSeq();
  const [row] = await db
    .insert(socialAccounts)
    .values({
      username: `user_${n}`,
      typeId: slugToTypeId("instagram"),
      ...p,
    })
    .returning();
  return row;
}

export async function insertPost(
  p: Partial<InsertSocialAccountPost> & { socialAccountId?: string } = {},
): Promise<SocialAccountPost> {
  const n = nextSeq();
  const socialAccountId = p.socialAccountId ?? (await insertAccount()).id;
  const [row] = await db
    .insert(socialAccountPosts)
    .values({
      socialAccountId,
      postType: "post",
      instagramPk: `pk_${n}`,
      ...p,
    })
    .returning();
  return row;
}

export async function insertPhoto(p: Partial<InsertPhoto> = {}): Promise<Photo> {
  const n = nextSeq();
  const [row] = await db
    .insert(photos)
    .values({
      location: `https://example.com/photo_${n}.jpg`,
      prmLocation: `post:photo_${n}`,
      ...p,
    })
    .returning();
  return row;
}
