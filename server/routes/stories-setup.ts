// The "Setup PRM-stories" wizard under Social Accounts: whether to show it, and
// linking the Instagram account the service is logged in as to the Me person.
// Everything else the wizard does goes through the importer and tracking routes.
import type { Express } from "express";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { storage } from "../storage";
import { requireAuth } from "../auth";
import { socialAccounts, storyImporters } from "@shared/schema";
import { INSTAGRAM_TYPE_ID } from "@shared/constants";
import { INTEREST_LEVELS } from "@shared/interest-level";
import { levelCadences } from "../tracking";
import { findInstagramAccount } from "../instagram-identity";
import { syncEntityInBackground } from "../vector-universal";

/** app_settings: absent until the wizard starts, then "started", then "complete" (hidden for good). */
const SETUP_STATE_KEY = "prm_stories_setup";

/** Instagram accounts that belong to the Me person, by owner or by the person's linked list. */
async function meInstagramAccounts(meId: string) {
  const linked = await storage.getMeSocialAccountIds();
  return db
    .select({ id: socialAccounts.id, username: socialAccounts.username, lastScrapedAt: socialAccounts.lastScrapedAt })
    .from(socialAccounts)
    .where(and(
      eq(socialAccounts.typeId, INSTAGRAM_TYPE_ID),
      linked.length ? or(eq(socialAccounts.ownerUuid, meId), inArray(socialAccounts.id, linked)) : eq(socialAccounts.ownerUuid, meId),
    ));
}

export function registerStoriesSetup(app: Express) {
  app.get("/api/stories/setup", requireAuth, async (_req, res) => {
    try {
      const state = await storage.getAppSetting(SETUP_STATE_KEY);
      const meId = await storage.getMePersonId();
      const meAccounts = meId ? await meInstagramAccounts(meId) : [];
      // Already set up outside the wizard: an importer logged in as one of Me's accounts.
      const meUsernames = new Set(meAccounts.map((a) => a.username.toLowerCase()));
      const importers = await db.select({ lastUsername: storyImporters.lastUsername }).from(storyImporters).where(isNotNull(storyImporters.lastUsername));
      const connected = importers.some((i) => meUsernames.has(i.lastUsername!.toLowerCase()));

      const cadences = await levelCadences();
      const weeklyLevels = INTEREST_LEVELS.filter((l) => cadences[l] === 7);
      const [{ weekly }] = weeklyLevels.length
        ? await db
            .select({ weekly: sql<number>`count(*)::int` })
            .from(socialAccounts)
            .where(and(eq(socialAccounts.typeId, INSTAGRAM_TYPE_ID), inArray(socialAccounts.interestLevel, weeklyLevels)))
        : [{ weekly: 0 }];

      res.json({
        state,
        needed: state !== "complete" && (state === "started" || !connected),
        hasMe: Boolean(meId),
        meAccounts,
        mediumDays: cadences.medium,
        weeklyAccounts: weekly,
      });
    } catch (error) {
      console.error("Error reading PRM-stories setup:", error);
      res.status(500).json({ error: "Failed to read setup" });
    }
  });

  app.post("/api/stories/setup/state", requireAuth, async (req, res) => {
    const parsed = z.object({ state: z.enum(["started", "complete"]) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid state" });
    try {
      // Never step back from complete.
      if ((await storage.getAppSetting(SETUP_STATE_KEY)) !== "complete") await storage.setAppSetting(SETUP_STATE_KEY, parsed.data.state);
      res.json({ ok: true });
    } catch (error) {
      console.error("Error saving PRM-stories setup:", error);
      res.status(500).json({ error: "Failed to save setup" });
    }
  });

  // Make an Instagram account Me's: an existing one by id, or by username (created if PRM has none).
  app.post("/api/stories/setup/me-account", requireAuth, async (req, res) => {
    const parsed = z.union([
      z.object({ accountId: z.string().min(1) }),
      z.object({ username: z.string().trim().min(1).max(100) }),
    ]).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Give an account or a username" });
    try {
      const meId = await storage.getMePersonId();
      if (!meId) return res.status(400).json({ error: "There is no Me person yet. Set one up on the Me page first." });

      let account;
      if ("accountId" in parsed.data) {
        account = await storage.getSocialAccountById(parsed.data.accountId);
        if (!account) return res.status(404).json({ error: "Social account not found" });
        if (account.typeId !== INSTAGRAM_TYPE_ID) return res.status(400).json({ error: "Only Instagram accounts can be used" });
      } else {
        const handle = parsed.data.username.replace(/^@+/, "").toLowerCase();
        account = await findInstagramAccount(null, handle);
        if (!account) {
          account = await storage.createSocialAccount({
            username: handle,
            typeId: INSTAGRAM_TYPE_ID,
            accountUrl: `https://www.instagram.com/${encodeURIComponent(handle)}/`,
          });
          syncEntityInBackground("social_account", account.id);
        }
      }

      // Owner drives the "me" rule (followers/following start at Medium); the linked list drives the Me page.
      if (account.ownerUuid !== meId) await storage.updateSocialAccount(account.id, { ownerUuid: meId });
      const linked = await storage.getMeSocialAccountIds();
      if (!linked.includes(account.id)) await storage.updatePerson(meId, { socialAccountUuids: [...linked, account.id] });

      res.json({ id: account.id, username: account.username });
    } catch (error) {
      console.error("Error linking Me account:", error);
      res.status(500).json({ error: "Failed to link the account" });
    }
  });
}
