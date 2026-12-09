// Generated route module - social-media.ts
import type { Express, Request, Response } from "express";
import { createServer, type Server } from "http";
import { postedBy, storage } from "../storage";
import { db } from "../db";
import { interactions, relationshipTypes, interactionTypes, people, socialNetworkChanges, socialAccountPosts, socialAccountHistory, socialAccountPostTags, socialAccounts, socialFollows, aiChats, dailyNotes, photos, notes, faces, type SocialAccountWithCurrentProfile, type ExtensionSession, type AiChatMessage, type AiToolCallTrace } from "@shared/schema";
import crypto from "crypto";
import { z } from "zod";
import { isSafeHttpUrl, sanitizeHttpUrl } from "../url-validation";
import { assertSafeServiceUrl } from "../utils/ssrf";
import { eq, ne, sql, isNotNull, isNull, and, inArray, notInArray, desc, or } from "drizzle-orm";
import { accountTypeSlugSchema, matchAccountTypeByName } from "@centrifuge/protocol";
import { slugToTypeId, typeIdToSlug } from "../centrifuge/fields-map";
import { getHistoryCommits } from "../centrifuge/history-commits";
import {
  insertPersonSchema,
  insertNoteSchema,
  insertInteractionSchema,
  insertInteractionTypeSchema,
  insertRelationshipSchema,
  insertRelationshipTypeSchema,
  insertGroupSchema,
  insertGroupNoteSchema,
  insertUserSchema,
  insertApiKeySchema,
  insertSocialAccountSchema,
  insertSocialAccountTypeSchema,
  insertSocialAccountPostSchema,
  insertPhotoSchema,
  FAMILY_RELATIONSHIP_TYPES,
  FAMILY_RELATIONSHIP_LABELS,
  FAMILY_RELATIONSHIP_INVERSES,
  FAMILY_RELATIONSHIP_CATEGORIES,
  type FamilyRelationshipType,
} from "@shared/schema";
import multer from "multer";
import { getPrmS3Config, setPrmS3Config, checkBucketSettings, probePrmS3Buckets, testPrmS3Connection, checkPrmS3Health, isPrmS3ImageUrl, deleteImageFromPrmS3, isValidEndpointUrl, syncFaceCropStorage, getPrmS3BucketStats, listPrmS3Backups, startPrmS3Backup, normalizeEndpointUrl, STORAGE_KEY_PREFIXES } from "../prm-s3";
import { parseBucketSettings } from "../prm-s3-buckets";
import { S3Client } from "@aws-sdk/client-s3";
import { hashPassword, requireAuth } from "../auth";
import { triggerTaskWorker, triggerImageTaskWorker, pauseTaskWorker, resumeTaskWorker, isTaskWorkerPaused, resolveScrapedAccounts, trackPrmS3BackupTask } from "../task-worker";
import { extractHandles } from "@shared/connection-strength";
import { queueOsintScansForMeAccount } from "../osint-scan-queue";
import { scrypt, timingSafeEqual } from "crypto";
import { promisify } from "util";
import fs from "fs";
import path from "path";
import os from "os";
import Papa from "papaparse";
import { sendApiError, ErrorCodes } from "../middleware/error-handler";
import { resolvePhotoSource } from "../photo-source";
import { recordAccountProfileChanges } from "../social-account-history";
import { pushAccountEdit } from "../centrifuge/account-edit";
import { ingestManualProfileImage } from "../profile-image";
import { profilePhotos, recognizeProfilePhotos, noFaceImpact, setAccountNoFace, RecognitionRequestError, ComputeUnreachableError } from "../recognition";
import { banImpact, setAccountBan } from "../banned-actions";
import { isBannedAction } from "@shared/banned-actions";
import { MAX_CADENCE_DAYS } from "@shared/interest-level";
import { updateTracking, type TrackingPatch } from "../tracking";
import { sseManager } from "../middleware/sse";
import { computeKadence, getKadence } from "../kadence";
import {
  loadVectorConfig,
  setVectorSetting,
  getVectorSetting,
  testVectorConnection,
  upsertDailyNoteVector,
  deleteDailyNoteVector,
  syncDailyNoteInBackground,
  searchDailyNotes,
} from "../vector";
import { syncEntityInBackground, deleteEntityVector } from "../vector-universal";
import { runAutomaticImagePassIn, autoPassInImageForSocialAccount, autoPassInImageForPerson } from "../image-pass-in-utils";
import { escapeXml, arrayToXml, parseXmlTag, parseAllTags, parseXmlArray, unescapeXml } from "../xml-utils";
import { parseExportZipName } from "../instagram-dm-import";
import { onPostAddedForSummary } from "../summary-queue";
import { getPostSlideAnalysis } from "../face-review";

function sanitizeXmlImageUrl(url: string | null | undefined): string | null {
  if (url === null || url === undefined) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/api/") && !trimmed.startsWith("//")) return trimmed;
  return sanitizeHttpUrl(trimmed);
}


const INSTAGRAM_TYPE_ID = "00000000-0000-0000-0001-000000000001";
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const XML_BACKUPS_DIR = path.join(process.cwd(), "backups");
const xmlUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.promises
        .mkdir(XML_BACKUPS_DIR, { recursive: true })
        .then(() => cb(null, XML_BACKUPS_DIR))
        .catch((err) => cb(err, XML_BACKUPS_DIR));
    },
    filename: (_req, _file, cb) => {
      cb(null, `import-upload-${Date.now()}.xml`);
    },
  }),
  limits: { fileSize: 1024 * 1024 * 1024 },
});

// Instagram DM export zips can contain video and far exceed what we want in
// memory — stream them to the OS temp dir instead (task worker deletes the file)
const importDmZipUpload = multer({
  storage: multer.diskStorage({ destination: os.tmpdir() }),
  limits: { fileSize: 4 * 1024 * 1024 * 1024 },
});

// Flag to track if user creation is allowed (only after database reset)
let isUserCreationAllowed = false;

// NOTE: The global "/api" auth gate (and its PUBLIC_API_PATHS allowlist) lives
// in server/routes/auth-setup.ts, which is registered first and protects every
// /api route in all modules. Do not add a separate allowlist here.






export function registerRoutes(app: Express) {
    // Social accounts endpoints
    app.get("/api/social-accounts", async (req, res) => {
      try {
        const searchQuery = req.query.search as string | undefined;
        const typeId = req.query.typeId as string | undefined;
        const offset = Math.max(0, parseInt(req.query.offset as string, 10) || 0);
        const limit = Math.min(500, Math.max(1, parseInt(req.query.limit as string, 10) || 100));
        const accounts = await storage.getSocialAccountsPaginated({
          offset,
          limit,
          searchQuery: searchQuery || undefined,
          typeId: typeId || undefined,
        });
        res.json(accounts);
      } catch (error) {
        console.error("Error fetching social accounts:", error);
        res.status(500).json({ error: "Failed to fetch social accounts" });
      }
    });
  
    app.post("/api/social-accounts/by-ids", async (req, res) => {
      try {
        const { ids } = req.body;
        if (!Array.isArray(ids)) {
          return res.status(400).json({ error: "ids must be an array" });
        }
        const accounts = await storage.getSocialAccountsByIds(ids);
        res.json(accounts);
      } catch (error) {
        console.error("Error fetching social accounts by ids:", error);
        res.status(500).json({ error: "Failed to fetch social accounts" });
      }
    });
  
    app.get("/api/social-accounts/joined-histogram", async (_req, res) => {
      try {
        res.json(await storage.getSocialAccountJoinedHistogram());
      } catch (error) {
        console.error("Error fetching joined histogram:", error);
        res.status(500).json({ error: "Failed to fetch joined histogram" });
      }
    });

    const STATS_RANGE_DAYS: Record<string, number | undefined> = { week: 7, month: 30, year: 365, all: undefined };
    app.get("/api/social-accounts/daily-stats", async (req, res) => {
      try {
        const range = (req.query.range as string) ?? "month";
        if (!(range in STATS_RANGE_DAYS)) return res.status(400).json({ error: "range must be week, month, year or all" });
        res.json(await storage.getSocialAccountDailyStats(STATS_RANGE_DAYS[range]));
      } catch (error) {
        console.error("Error fetching social account daily stats:", error);
        res.status(500).json({ error: "Failed to fetch social account daily stats" });
      }
    });

    app.get("/api/social-accounts/paginated", async (req, res) => {
      try {
        const offset = Math.max(0, parseInt(req.query.offset as string) || 0);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 30));
        const searchQuery = req.query.search as string | undefined;
        const typeId = req.query.typeId as string | undefined;
        const followsYou = req.query.followsYou === "true";
        const full = req.query.full === "true";
        const sortBy = req.query.sortBy as string | undefined;
  
        let followsAccountIds: string[] | undefined;
  
        if (followsYou) {
          const meAccountIds = await storage.getMeSocialAccountIds();
          if (meAccountIds.length > 0) {
            followsAccountIds = meAccountIds;
          } else {
            res.json([]);
            return;
          }
        }
  
        const accounts = await storage.getSocialAccountsPaginated({
          offset,
          limit,
          searchQuery: searchQuery || undefined,
          typeId: typeId || undefined,
          followsAccountIds,
          interestLevel: (req.query.interestLevel as string) || undefined,
          starredOnly: req.query.starred === "true",
          sortBy,
        });

        if (full) {
          res.json(accounts);
        } else {
          const sanitized = accounts.map(a => {
            const {
              createdAt,
              deletedPosts,
              internalAccountCreationType,
              latestState,
              ownerUuid,
              vectorId,
              vectorSyncedAt,
              ...rest
            } = a;
            return rest;
          });
          res.json(sanitized);
        }
      } catch (error) {
        console.error("Error fetching paginated social accounts:", error);
        res.status(500).json({ error: "Failed to fetch social accounts" });
      }
    });
  
    app.get("/api/social-accounts/export-xml", async (req, res) => {
      try {
        const ids = req.query.ids as string | undefined;
        if (!ids) {
          return res.status(400).json({ error: "ids query parameter is required" });
        }
        const accountIds = ids.split(",").map(id => id.trim()).filter(Boolean);
        if (accountIds.length === 0) {
          return res.status(400).json({ error: "At least one social account ID must be provided" });
        }
        const includeHistory = req.query.includeHistory === "true";
  
        const [allSocialAccountTypes, fetchedAccounts, relevantFollows, networkChangesRows] = await Promise.all([
          storage.getAllSocialAccountTypes(),
          storage.getSocialAccountsByIds(accountIds),
          db
            .select({
              followerId: socialFollows.followerId,
              followedId: socialFollows.followedId,
            })
            .from(socialFollows)
            .where(or(inArray(socialFollows.followerId, accountIds), inArray(socialFollows.followedId, accountIds))),
          includeHistory
            ? db
                .select()
                .from(socialNetworkChanges)
                .where(inArray(socialNetworkChanges.socialAccountId, accountIds))
                .orderBy(desc(socialNetworkChanges.detectedAt))
            : Promise.resolve([] as Array<typeof socialNetworkChanges.$inferSelect>),
        ]);

        const accountById = new Map(fetchedAccounts.map(a => [a.id, a]));
        const typeIdsUsed = new Set<string>();
        const accounts: SocialAccountWithCurrentProfile[] = [];

        for (const id of accountIds) {
          const account = accountById.get(id);
          if (account) {
            accounts.push(account);
            if (account.typeId) typeIdsUsed.add(account.typeId);
          }
        }

        let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
        xml += '<social_accounts_export>\n';

        const followersMap = new Map<string, string[]>();
        const followingMap = new Map<string, string[]>();
        for (const edge of relevantFollows) {
          const followers = followersMap.get(edge.followedId);
          if (followers) followers.push(edge.followerId);
          else followersMap.set(edge.followedId, [edge.followerId]);
          const following = followingMap.get(edge.followerId);
          if (following) following.push(edge.followedId);
          else followingMap.set(edge.followerId, [edge.followedId]);
        }

        const changesByAccount = new Map<string, typeof networkChangesRows>();
        for (const change of networkChangesRows) {
          const list = changesByAccount.get(change.socialAccountId);
          if (list) list.push(change);
          else changesByAccount.set(change.socialAccountId, [change]);
        }
  
        xml += '  <social_account_types>\n';
        for (const type of allSocialAccountTypes) {
          if (typeIdsUsed.has(type.id)) {
            xml += '    <social_account_type>\n';
            xml += `      <id>${escapeXml(type.id)}</id>\n`;
            xml += `      <name>${escapeXml(type.name)}</name>\n`;
            xml += `      <color>${escapeXml(type.color)}</color>\n`;
            xml += `      <created_at>${escapeXml(type.createdAt)}</created_at>\n`;
            xml += '    </social_account_type>\n';
          }
        }
        xml += '  </social_account_types>\n';
  
        const typeById = new Map(allSocialAccountTypes.map((t) => [t.id, t]));
        xml += '  <social_accounts>\n';
        for (const account of accounts) {
          const accountFollowers = followersMap.get(account.id) || [];
          const accountFollowing = followingMap.get(account.id) || [];
          const typeSlug = typeIdToSlug(account.typeId);
          const typeRow = account.typeId ? typeById.get(account.typeId) : undefined;
          xml += '    <social_account>\n';
          xml += `      <id>${escapeXml(account.id)}</id>\n`;
          xml += `      <username>${escapeXml(account.username)}</username>\n`;
          xml += `      <nickname>${escapeXml(account.currentProfile?.nickname || "")}</nickname>\n`;
          xml += `      <bio>${escapeXml(account.currentProfile?.bio || "")}</bio>\n`;
          xml += `      <account_url>${escapeXml(account.currentProfile?.accountUrl || "")}</account_url>\n`;
          xml += `      <owner_uuid>${escapeXml(account.ownerUuid || "")}</owner_uuid>\n`;
          xml += `      <type_id>${escapeXml(account.typeId || "")}</type_id>\n`;
          if (typeSlug) {
            xml += `      <type slug="${escapeXml(typeSlug)}">${escapeXml(typeRow?.name || typeSlug)}</type>\n`;
          }
          xml += `      <image_url>${escapeXml(account.currentProfile?.imageUrl || "")}</image_url>\n`;
          xml += `      <notes></notes>\n`;
          xml += `      <following>${arrayToXml(accountFollowing, "account_id")}</following>\n`;
          xml += `      <followers>${arrayToXml(accountFollowers, "account_id")}</followers>\n`;
          xml += `      <internal_account_creation_date>${escapeXml(account.internalAccountCreationDate)}</internal_account_creation_date>\n`;
          xml += `      <internal_account_creation_type>${escapeXml(account.internalAccountCreationType)}</internal_account_creation_type>\n`;
          xml += `      <created_at>${escapeXml(account.createdAt)}</created_at>\n`;
          xml += '    </social_account>\n';
        }
        xml += '  </social_accounts>\n';
  
        if (includeHistory) {
  
          xml += '  <social_network_snapshots>\n';
          for (const account of accounts) {
            const snapFollowers = followersMap.get(account.id) || [];
            const snapFollowing = followingMap.get(account.id) || [];
            if (snapFollowers.length > 0 || snapFollowing.length > 0) {
              xml += '    <social_network_snapshot>\n';
              xml += `      <id>${escapeXml(account.id)}</id>\n`;
              xml += `      <social_account_id>${escapeXml(account.id)}</social_account_id>\n`;
              xml += `      <follower_count>${escapeXml(snapFollowers.length)}</follower_count>\n`;
              xml += `      <following_count>${escapeXml(snapFollowing.length)}</following_count>\n`;
              xml += `      <followers>${arrayToXml(snapFollowers, "account_id")}</followers>\n`;
              xml += `      <following>${arrayToXml(snapFollowing, "account_id")}</following>\n`;
              xml += `      <captured_at>${escapeXml(new Date())}</captured_at>\n`;
              xml += '    </social_network_snapshot>\n';
            }
          }
          xml += '  </social_network_snapshots>\n';
  
          xml += '  <social_network_changes>\n';
          for (const account of accounts) {
            const changes = changesByAccount.get(account.id) || [];
            for (const change of changes) {
              xml += '    <social_network_change>\n';
              xml += `      <id>${escapeXml(change.id)}</id>\n`;
              xml += `      <social_account_id>${escapeXml(change.socialAccountId)}</social_account_id>\n`;
              xml += `      <change_type>${escapeXml(change.changeType)}</change_type>\n`;
              xml += `      <direction>${escapeXml(change.direction)}</direction>\n`;
              xml += `      <target_account_id>${escapeXml(change.targetAccountId)}</target_account_id>\n`;
              xml += `      <detected_at>${escapeXml(change.detectedAt)}</detected_at>\n`;
              xml += `      <batch_id>${escapeXml(change.batchId || "")}</batch_id>\n`;
              xml += '    </social_network_change>\n';
            }
          }
          xml += '  </social_network_changes>\n';
        }
  
        xml += '</social_accounts_export>\n';
  
        const filename = "social_accounts_export.xml";
        res.setHeader("Content-Type", "application/xml");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.send(xml);
      } catch (error) {
        console.error("Error exporting social accounts XML:", error);
        res.status(500).json({ error: "Failed to export social accounts" });
      }
    });
  
    app.post("/api/social-accounts/import-xml", upload.single("xml"), async (req, res) => {
      try {
        if (!req.file) {
          return res.status(400).json({ error: "No XML file provided" });
        }
  
        const xmlText = req.file.buffer.toString("utf-8");
  

        const importedCounts = { socialAccountTypes: 0, socialAccounts: 0, profileVersions: 0, networkChanges: 0 };
        const skippedCounts = { socialAccountTypes: 0, socialAccounts: 0 };
        const failedCounts = { socialAccountTypes: 0, socialAccounts: 0 };
        const importedAccountIds = new Set<string>();
        const socialAccountIdMap = new Map<string, string>();
        const allSocialAccounts = await storage.getAllSocialAccounts();
  
        const xmlTypeIdToName = new Map<string, string>();
        const socialAccountTypeBlocks = parseAllTags("social_account_type", xmlText);
        for (const block of socialAccountTypeBlocks) {
          const id = unescapeXml(parseXmlTag("id", block));
          const name = unescapeXml(parseXmlTag("name", block));
          if (id && name) {
            xmlTypeIdToName.set(id, name);
            skippedCounts.socialAccountTypes++;
          }
        }
  
        // Follow edges referenced in the file, keyed by the file's account ids.
        // Resolved through socialAccountIdMap and inserted after all accounts exist.
        const pendingFollowEdges: { followerId: string; followedId: string }[] = [];
        const collectFollowEdges = (accountId: string, followers: string[], following: string[]) => {
          for (const f of followers) {
            const followerId = unescapeXml(f);
            if (followerId) pendingFollowEdges.push({ followerId, followedId: accountId });
          }
          for (const g of following) {
            const followedId = unescapeXml(g);
            if (followedId) pendingFollowEdges.push({ followerId: accountId, followedId });
          }
        };

        const socialAccountBlocks = parseAllTags("social_account", xmlText);
        for (const block of socialAccountBlocks) {
          try {
            const id = unescapeXml(parseXmlTag("id", block));
            const username = unescapeXml(parseXmlTag("username", block));
  
            if (!id || !username) {
              failedCounts.socialAccounts++;
              continue;
            }
  
            const nickname = unescapeXml(parseXmlTag("nickname", block));
            const bio = unescapeXml(parseXmlTag("bio", block));
            const accountUrl = unescapeXml(parseXmlTag("account_url", block));
            const ownerUuid = unescapeXml(parseXmlTag("owner_uuid", block));
            const rawTypeId = unescapeXml(parseXmlTag("type_id", block));
            const typeTagMatch = block.match(/<type(?:\s+slug=["']([^"']*)["'])?[^>]*>([\s\S]*?)<\/type>/i);
            const typeSlugRaw = typeTagMatch?.[1] ? unescapeXml(typeTagMatch[1]) : "";
            const typeNameFromTag = typeTagMatch?.[2] ? unescapeXml(typeTagMatch[2]) : "";
            const typeNameFallback = typeNameFromTag || (rawTypeId ? xmlTypeIdToName.get(rawTypeId) || "" : "");

            let resolvedTypeId: string | null = null;
            let pendingTypeName: string | null = null;
            const parsedSlug = typeSlugRaw ? accountTypeSlugSchema.safeParse(typeSlugRaw) : null;
            if (parsedSlug?.success) {
              resolvedTypeId = slugToTypeId(parsedSlug.data);
            } else if (rawTypeId && typeIdToSlug(rawTypeId)) {
              resolvedTypeId = rawTypeId;
            } else if (typeNameFallback) {
              const matchedSlug = matchAccountTypeByName(typeNameFallback);
              if (matchedSlug) {
                resolvedTypeId = slugToTypeId(matchedSlug);
              } else {
                pendingTypeName = typeNameFallback;
              }
            }

            const imageUrl = unescapeXml(parseXmlTag("image_url", block));
            const following = parseXmlArray("following", "account_id", block);
            const followers = parseXmlArray("followers", "account_id", block);
  
            const existing = allSocialAccounts.find(
              acc => acc.id === id || (acc.username.toLowerCase() === username.toLowerCase() && acc.typeId === resolvedTypeId)
            );
            if (existing) {
              skippedCounts.socialAccounts++;
              socialAccountIdMap.set(id, existing.id);
              importedAccountIds.add(id);
              collectFollowEdges(id, followers, following);
              continue;
            }
  
            const created = await storage.createSocialAccountWithId({
              id,
              username,
              ownerUuid: ownerUuid || null,
              typeId: resolvedTypeId,
              pendingTypeName,
              // These are columns on the account now, so they go in with the insert
              // rather than as a second write against a separate table.
              nickname: nickname || null,
              bio: bio || null,
              accountUrl: sanitizeHttpUrl(accountUrl),
              imageUrl: sanitizeXmlImageUrl(imageUrl),
            });
            socialAccountIdMap.set(id, id);
            allSocialAccounts.push(created);

            collectFollowEdges(id, followers, following);

            importedCounts.socialAccounts++;
            importedAccountIds.add(id);
          } catch (error) {
            console.error("Error importing social account:", error);
            failedCounts.socialAccounts++;
          }
        }
  
        const profileVersionBlocks = parseAllTags("social_profile_version", xmlText);
        for (const block of profileVersionBlocks) {
          try {
            const socialAccountId = unescapeXml(parseXmlTag("social_account_id", block));
            const pvNickname = unescapeXml(parseXmlTag("nickname", block));
            const pvBio = unescapeXml(parseXmlTag("bio", block));
            const pvAccountUrl = unescapeXml(parseXmlTag("account_url", block));
            const pvImageUrl = unescapeXml(parseXmlTag("image_url", block));
            const pvExternalImageUrl = unescapeXml(parseXmlTag("external_image_url", block));
            const pvIsCurrent = parseXmlTag("is_current", block) === "true";
  
            if (!socialAccountId || !importedAccountIds.has(socialAccountId)) continue;
  
            // Backups written before the journal carry a profile-version history.
            // That table is gone and the superseded entries have nowhere truthful to
            // go, so only the current one is restored — onto the account itself.
            if (!pvIsCurrent) continue;

            const mappedAccountId = socialAccountIdMap.get(socialAccountId) || socialAccountId;
            await storage.updateSocialAccount(mappedAccountId, {
              nickname: pvNickname || null,
              bio: pvBio || null,
              accountUrl: sanitizeHttpUrl(pvAccountUrl),
              imageUrl: sanitizeXmlImageUrl(pvImageUrl),
              externalImageUrl: sanitizeHttpUrl(pvExternalImageUrl),
            });
            importedCounts.profileVersions++;
          } catch (error) {
            console.error("Error importing profile version:", error);
          }
        }
  
        const snapshotBlocks = parseAllTags("social_network_snapshot", xmlText);
        for (const block of snapshotBlocks) {
          try {
            const socialAccountId = unescapeXml(parseXmlTag("social_account_id", block));
            const snFollowers = parseXmlArray("followers", "account_id", block);
            const snFollowing = parseXmlArray("following", "account_id", block);

            if (!socialAccountId || !importedAccountIds.has(socialAccountId)) continue;

            collectFollowEdges(socialAccountId, snFollowers, snFollowing);
          } catch (error) {
            console.error("Error importing network snapshot:", error);
          }
        }

        // Insert the collected follow edges now that every referenced account exists.
        // Ids are remapped for accounts that matched an existing account; edges
        // pointing at accounts not present in the database are skipped.
        const validAccountIds = new Set(allSocialAccounts.map(a => a.id));
        const resolveId = (fileId: string) => socialAccountIdMap.get(fileId) || fileId;
        await storage.addFollows(
          pendingFollowEdges
            .map(e => ({ followerId: resolveId(e.followerId), followedId: resolveId(e.followedId), source: "xml-import" }))
            .filter(e => validAccountIds.has(e.followerId) && validAccountIds.has(e.followedId))
        );
  
        const networkChangeBlocks = parseAllTags("social_network_change", xmlText);
        for (const block of networkChangeBlocks) {
          try {
            const socialAccountId = unescapeXml(parseXmlTag("social_account_id", block));
            const changeType = unescapeXml(parseXmlTag("change_type", block));
            const direction = unescapeXml(parseXmlTag("direction", block));
            const targetAccountId = unescapeXml(parseXmlTag("target_account_id", block));
            const detectedAtStr = unescapeXml(parseXmlTag("detected_at", block));
            const batchId = unescapeXml(parseXmlTag("batch_id", block));
  
            if (!socialAccountId || !importedAccountIds.has(socialAccountId)) continue;
            if (!changeType || !direction || !targetAccountId) continue;
  
            const mappedAccountId = socialAccountIdMap.get(socialAccountId) || socialAccountId;
            await db.insert(socialNetworkChanges).values({
              socialAccountId: mappedAccountId,
              changeType,
              direction,
              targetAccountId,
              detectedAt: detectedAtStr ? new Date(detectedAtStr) : new Date(),
              batchId: batchId || null,
            });
            importedCounts.networkChanges++;
          } catch (error) {
            console.error("Error importing network change:", error);
          }
        }

        await runAutomaticImagePassIn();

        res.json({
          imported: importedCounts,
          skipped: skippedCounts,
          failed: failedCounts,
        });
      } catch (error) {
        console.error("Error importing social accounts XML:", error);
        res.status(500).json({ error: "Failed to import social accounts" });
      }
    });
  
    app.get("/api/social-accounts/:id", async (req, res) => {
      try {
        let account = await storage.getSocialAccountById(req.params.id);
        if (!account) {
          const normalized = req.params.id.trim().toLowerCase();
          const [found] = await db
            .select({ id: socialAccounts.id })
            .from(socialAccounts)
            .where(eq(sql`LOWER(${socialAccounts.username})`, normalized))
            .orderBy(
              sql`CASE WHEN ${socialAccounts.typeId} = ${INSTAGRAM_TYPE_ID} THEN 0 ELSE 1 END`
            )
            .limit(1);
          if (found) {
            account = await storage.getSocialAccountById(found.id);
          }
        }
        if (!account) {
          return res.status(404).json({ error: "Social account not found" });
        }
        // Every @handle in the bio becomes a social account (created on first sight)
        // so the Account tab can link to it.
        const handles = [...extractHandles(account.currentProfile?.bio).keys()].filter((h) => h !== account.username.toLowerCase());
        const resolved = await resolveScrapedAccounts(handles.map((username) => ({ username })), account.typeId, "bio mention");
        const bioMentions = handles.flatMap((username) => (resolved.has(username) ? [{ id: resolved.get(username)!, username }] : []));
        res.json({ ...account, bioMentions });
      } catch (error) {
        console.error("Error fetching social account:", error);
        res.status(500).json({ error: "Failed to fetch social account" });
      }
    });
  
    app.post("/api/social-accounts", async (req, res) => {
      try {
        const validatedData = insertSocialAccountSchema.parse(req.body);
        const account = await storage.createSocialAccount({
          ...validatedData,
        });
        sseManager.broadcast("social_account.created", { id: account.id, username: account.username });
        syncEntityInBackground("social_account", account.id);
        void queueOsintScansForMeAccount(account.id);
        res.status(201).json(account);
      } catch (error) {
        console.error("Error creating social account:", error);
        res.status(400).json({ error: "Failed to create social account" });
      }
    });
  
    app.patch("/api/social-accounts/:id", async (req, res) => {
      try {
        const id = req.params.id;
        const body = req.body;
        const existing = await storage.getSocialAccountById(id);
        if (!existing) {
          return res.status(404).json({ error: "Social account not found" });
        }
  
        const registryFields: Record<string, any> = {};
        if (body.username !== undefined) registryFields.username = body.username;
        if (body.ownerUuid !== undefined) registryFields.ownerUuid = body.ownerUuid;
        if (body.groupId !== undefined) registryFields.groupId = body.groupId;
        if (body.typeId !== undefined) registryFields.typeId = body.typeId;
        if (body.internalAccountCreationType !== undefined) registryFields.internalAccountCreationType = body.internalAccountCreationType;
        if (body.lastScrapedAt !== undefined) registryFields.lastScrapedAt = body.lastScrapedAt;
        // Profile fields live on the account row now, so they go in the same update.
        if (body.nickname !== undefined) registryFields.nickname = body.nickname;
        if (body.accountUrl !== undefined) {
          if (body.accountUrl !== null && (typeof body.accountUrl !== "string" || !isSafeHttpUrl(body.accountUrl))) {
            return res.status(400).json({ error: "accountUrl must use http: or https: scheme" });
          }
          registryFields.accountUrl = body.accountUrl === null ? null : (body.accountUrl.trim() || null);
        }
        if (body.bio !== undefined) registryFields.bio = body.bio;
        if (typeof body.skipStories === "boolean") registryFields.skipStories = body.skipStories;
        if (typeof body.isStarred === "boolean") registryFields.isStarred = body.isStarred;
        // A hand-picked picture goes through the same tiering as a scraped one.
        const changes: Parameters<typeof recordAccountProfileChanges>[1] = registryFields;
        if (body.imageUrl === null) {
          registryFields.imageUrl = null;
          registryFields.isHqImage = false;
          changes.image = null;
        } else if (typeof body.imageUrl === "string" && body.imageUrl !== existing.imageUrl) {
          const image = await ingestManualProfileImage(id, existing, body.imageUrl);
          if (image) {
            registryFields.imageUrl = image.imageUrl;
            registryFields.isHqImage = image.isHqImage;
            changes.image = image;
          }
        }

        if (body.bio !== undefined || body.nickname !== undefined || body.accountUrl !== undefined || body.imageUrl !== undefined) {
          registryFields.isSimple = false;
        }

        if (Object.keys(registryFields).length > 0) {
          // Type and hand-edited name changes are Centrifuge edits: pushed first, saved only if accepted.
          const edit = await pushAccountEdit({
            id,
            existing,
            fields: registryFields,
            image: changes.image,
            expectedHeadHash: body.expectedHeadHash,
          });
          if (edit.kind === "conflict") {
            return res.status(409).json({ code: "centrifuge_conflict", error: "This account changed on Centrifuge", head: edit.head });
          }
          if (edit.kind === "unreachable") {
            return res.status(503).json({ code: "centrifuge_unreachable", error: edit.message });
          }
          if (edit.kind === "failed") {
            return res.status(502).json({ code: "centrifuge_rejected", error: "Centrifuge rejected the edit", result: edit.result });
          }
          await storage.updateSocialAccount(id, registryFields);
          await recordAccountProfileChanges(id, changes, existing, "manual", { skipCommit: edit.kind === "pushed" });
        }

        // Tracking fields re-spread the due dates, so they go through their own writer.
        const tracking: TrackingPatch = {};
        if (body.interestLevel !== undefined) tracking.interestLevel = body.interestLevel;
        if (body.scanEveryDays !== undefined) {
          const days = body.scanEveryDays === null ? null : Number(body.scanEveryDays);
          if (days !== null && (!Number.isInteger(days) || days < 1 || days > MAX_CADENCE_DAYS)) {
            return res.status(400).json({ error: `scanEveryDays must be a whole number of days, 1–${MAX_CADENCE_DAYS}` });
          }
          tracking.scanEveryDays = days;
        }
        if (Object.keys(tracking).length > 0) await updateTracking(existing, tracking);

        const account = await storage.getSocialAccountById(id);
        if (!account) {
          return res.status(404).json({ error: "Social account not found" });
        }

        await autoPassInImageForSocialAccount(id);
  
        sseManager.broadcast("social_account.updated", { id });
        syncEntityInBackground("social_account", id);
        void queueOsintScansForMeAccount(id);
        res.json(account);
      } catch (error) {
        console.error("Error updating social account:", error);
        res.status(400).json({ error: "Failed to update social account" });
      }
    });
  
    app.delete("/api/social-accounts/delete-all", requireAuth, async (req, res) => {
      try {
        const deleteMedia = req.query.deleteMedia === "true" || req.body?.deleteMedia === true;
        const result = await storage.deleteAllSocialAccounts({ deleteMedia });
        res.json({ success: true, ...result });
      } catch (error) {
        console.error("Error deleting all social accounts:", error);
        res.status(500).json({ error: "Failed to delete all social accounts" });
      }
    });

    app.post("/api/social-accounts/remove-duplicates", async (req, res) => {
      try {
        // Find duplicate accounts and their vector IDs before we delete them
        const allAccounts = await db.select().from(socialAccounts);
        const groups = new Map<string, typeof allAccounts>();
        for (const acc of allAccounts) {
          const key = `${acc.username.toLowerCase()}::${acc.typeId || "null"}`;
          if (!groups.has(key)) {
            groups.set(key, []);
          }
          groups.get(key)!.push(acc);
        }

        const duplicateVectorIds: string[] = [];
        const keptAccountIds: string[] = [];

        for (const [key, group] of groups.entries()) {
          if (group.length <= 1) continue;
          const sorted = group.sort((a, b) => {
            const timeA = a.createdAt ? a.createdAt.getTime() : 0;
            const timeB = b.createdAt ? b.createdAt.getTime() : 0;
            return timeA - timeB;
          });
          const keptAccount = sorted[0];
          keptAccountIds.push(keptAccount.id);
          const duplicates = sorted.slice(1);
          for (const dup of duplicates) {
            if (dup.vectorId) {
              duplicateVectorIds.push(dup.vectorId);
            }
          }
        }

        // Call database cleanup
        const count = await storage.removeDuplicateSocialAccounts();

        // Delete vector points for deleted accounts
        for (const vectorId of duplicateVectorIds) {
          void deleteEntityVector("social_account", vectorId);
        }

        // Sync vector points for kept accounts
        for (const id of keptAccountIds) {
          void syncEntityInBackground("social_account", id);
        }

        res.json({ success: true, deleted: count });
      } catch (error) {
        console.error("Error removing duplicate social accounts:", error);
        res.status(500).json({ error: "Failed to remove duplicate social accounts" });
      }
    });

    app.post("/api/maintenance/remove-duplicate-types", async (req, res) => {
      try {
        const result = await storage.removeDuplicateRelationshipAndInteractionTypes();
        res.json({ success: true, ...result });
      } catch (error) {
        console.error("Error removing duplicate types:", error);
        res.status(500).json({ error: "Failed to remove duplicate types" });
      }
    });

    app.post("/api/maintenance/correct-phone-schema", async (req, res) => {
      try {
        const result = await storage.correctPhoneNumberSchema();
        res.json({ success: true, ...result });
      } catch (error) {
        console.error("Error correcting phone schema:", error);
        res.status(500).json({ error: "Failed to correct phone number schema" });
      }
    });
  
    app.delete("/api/social-accounts/:id", async (req, res) => {
      try {
        const id = req.params.id;
        const [row] = await db.select({ vectorId: socialAccounts.vectorId }).from(socialAccounts).where(eq(socialAccounts.id, id));
        await storage.deleteSocialAccount(id);
        if (row?.vectorId) void deleteEntityVector("social_account", row.vectorId);
        res.json({ success: true });
      } catch (error) {
        console.error("Error deleting social account:", error);
        res.status(500).json({ error: "Failed to delete social account" });
      }
    });
  
    // Get accounts that follow a specific account (from network state)
    app.get("/api/social-accounts/:id/followers", async (req, res) => {
      try {
        const { id } = req.params;
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 20;
        const { items, total } = await storage.getFollowersPage(id, (page - 1) * limit, limit, req.query.search as string | undefined);
        res.json({ items, total, page, limit });
      } catch (error) {
        console.error("Error fetching followers:", error);
        res.status(500).json({ error: "Failed to fetch followers" });
      }
    });
  
    app.get("/api/social-accounts/:id/following", async (req, res) => {
      try {
        const { id } = req.params;
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 20;
        const { items, total } = await storage.getFollowingPage(id, (page - 1) * limit, limit, req.query.search as string | undefined);
        res.json({ items, total, page, limit });
      } catch (error) {
        console.error("Error fetching following:", error);
        res.status(500).json({ error: "Failed to fetch following" });
      }
    });
  
    // Full follower/following id lists (for membership checks and linking dialogs)
    app.get("/api/social-accounts/:id/follow-ids", async (req, res) => {
      try {
        const { id } = req.params;
        const [followerIds, followingIds] = await Promise.all([
          storage.getFollowerIds(id),
          storage.getFollowingIds(id),
        ]);
        res.json({ followerIds, followingIds });
      } catch (error) {
        console.error("Error fetching follow ids:", error);
        res.status(500).json({ error: "Failed to fetch follow ids" });
      }
    });

    // Consolidated endpoint returning all account IDs that the current user's accounts follow
    app.get("/api/me/following-ids", async (req, res) => {
      try {
        if (!req.user) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const meAccountIds = await storage.getMeSocialAccountIds();
        if (meAccountIds.length === 0) {
          return res.json([]);
        }

        const follows = await db
          .selectDistinct({ followedId: socialFollows.followedId })
          .from(socialFollows)
          .where(inArray(socialFollows.followerId, meAccountIds));

        const followingIds = follows.map((f) => f.followedId);
        res.json(followingIds);
      } catch (error) {
        console.error("Error fetching me following ids:", error);
        res.status(500).json({ error: "Failed to fetch following ids" });
      }
    });

    // The stored profile picture and what face recognition made of it, for the
    // account page's profile-photo dialog.
    app.get("/api/social-accounts/:id/profile-photo", async (req, res) => {
      try {
        const { id } = req.params;
        const account = await storage.getSocialAccountById(id);
        if (!account) return res.status(404).json({ error: "Social account not found" });
        const { current, previous } = await profilePhotos(id);
        const [{ count: groupFaces }] = account.personfaceUuid
          ? await db.select({ count: sql<number>`count(*)::int` }).from(faces).where(eq(faces.personfaceUuid, account.personfaceUuid))
          : [{ count: 0 }];
        res.json({
          current: current && {
            id: current.id, location: current.location, widthPx: current.widthPx, heightPx: current.heightPx,
            uploadedAt: current.uploadedAt, faceIdAt: current.faceIdAt, facialIds: current.facialIds ?? [],
          },
          previousCount: previous.length,
          personfaceUuid: account.personfaceUuid ?? null,
          groupFaces,
        });
      } catch (error) {
        console.error("Error fetching profile photo info:", error);
        res.status(500).json({ error: "Failed to fetch profile photo info" });
      }
    });

    // "This account doesn't have a face" (organisation accounts): see setAccountNoFace.
    app.get("/api/social-accounts/:id/no-face-impact", async (req, res) => {
      try {
        if (!(await storage.getSocialAccountById(req.params.id))) return res.status(404).json({ error: "Social account not found" });
        res.json(await noFaceImpact(req.params.id));
      } catch (error) {
        console.error("Error fetching no-face impact:", error);
        res.status(500).json({ error: "Failed to fetch no-face impact" });
      }
    });

    app.patch("/api/social-accounts/:id/no-face", async (req, res) => {
      try {
        if (typeof req.body?.noFace !== "boolean") return res.status(400).json({ error: "noFace must be a boolean" });
        if (!(await storage.getSocialAccountById(req.params.id))) return res.status(404).json({ error: "Social account not found" });
        await setAccountNoFace(req.params.id, req.body.noFace, req.body.clearLinks === true);
        res.json({ ok: true });
      } catch (error) {
        if (error instanceof RecognitionRequestError) return res.status(error.status).json({ error: error.message });
        console.error("Error setting no-face:", error);
        res.status(500).json({ error: "Failed to update account" });
      }
    });

    // Processing bans (face scan / OCR / summaries / transcription): see server/banned-actions.ts.
    app.get("/api/social-accounts/:id/ban-impact", async (req, res) => {
      try {
        if (!isBannedAction(req.query.action)) return res.status(400).json({ error: "Unknown action" });
        if (!(await storage.getSocialAccountById(req.params.id))) return res.status(404).json({ error: "Social account not found" });
        res.json({ count: await banImpact(req.params.id, req.query.action) });
      } catch (error) {
        console.error("Error fetching ban impact:", error);
        res.status(500).json({ error: "Failed to fetch ban impact" });
      }
    });

    app.patch("/api/social-accounts/:id/banned-actions", async (req, res) => {
      try {
        const { action, banned, purge } = req.body ?? {};
        if (!isBannedAction(action)) return res.status(400).json({ error: "Unknown action" });
        if (typeof banned !== "boolean") return res.status(400).json({ error: "banned must be a boolean" });
        if (!(await storage.getSocialAccountById(req.params.id))) return res.status(404).json({ error: "Social account not found" });
        await setAccountBan(req.params.id, action, banned, purge === true);
        res.json({ ok: true });
      } catch (error) {
        if (error instanceof ComputeUnreachableError) return res.status(503).json({ error: error.message });
        console.error("Error setting banned action:", error);
        res.status(500).json({ error: "Failed to update account" });
      }
    });

    app.post("/api/social-accounts/:id/profile-photo/recognize", async (req, res) => {
      try {
        const { id } = req.params;
        if (!(await storage.getSocialAccountById(id))) {
          return res.status(404).json({ error: "Social account not found" });
        }
        const runs = await recognizeProfilePhotos(id, req.body?.includePrevious === true);
        res.json({ runs });
      } catch (error) {
        console.error("Error recognizing profile photo:", error);
        res.status(500).json({ error: error instanceof Error ? error.message : "Failed to run face recognition" });
      }
    });

    // Social account history — the reverse-delta journal of every ingest.
    // Superseded /profile-versions and /network-changes, which read the legacy tables.
    app.get("/api/social-accounts/:id/history", async (req, res) => {
      try {
        const { id } = req.params;
        if (!(await storage.getSocialAccountById(id))) {
          return res.status(404).json({ error: "Social account not found" });
        }
        const kindParam = req.query.kind as string | undefined;
        const kind = kindParam === "direct" || kindParam === "neighbour" ? kindParam : "all";
        const history = await storage.getSocialAccountHistory(id, {
          kind,
          page: parseInt(req.query.page as string) || 1,
          limit: parseInt(req.query.limit as string) || 25,
        });
        res.json(history);
      } catch (error) {
        console.error("Error fetching social account history:", error);
        res.status(500).json({ error: "Failed to fetch social account history" });
      }
    });

    app.get("/api/social-accounts/:id/history/summary", async (req, res) => {
      try {
        const { id } = req.params;
        if (!(await storage.getSocialAccountById(id))) {
          return res.status(404).json({ error: "Social account not found" });
        }
        res.json(await storage.getSocialAccountHistorySummary(id));
      } catch (error) {
        console.error("Error fetching social account history summary:", error);
        res.status(500).json({ error: "Failed to fetch social account history summary" });
      }
    });

    app.get("/api/social-accounts/:id/kadence", async (req, res) => {
      try {
        if (!(await storage.getSocialAccountById(req.params.id))) {
          return res.status(404).json({ error: "Social account not found" });
        }
        res.json(await getKadence(req.params.id));
      } catch (error) {
        console.error("Error fetching kadence:", error);
        res.status(500).json({ error: "Failed to fetch kadence" });
      }
    });

    app.post("/api/social-accounts/:id/kadence/refresh", async (req, res) => {
      try {
        if (!(await storage.getSocialAccountById(req.params.id))) {
          return res.status(404).json({ error: "Social account not found" });
        }
        res.json(await computeKadence(req.params.id));
      } catch (error) {
        console.error("Error refreshing kadence:", error);
        res.status(500).json({ error: "Failed to refresh kadence" });
      }
    });

    // The one endpoint that reads `delta`, resolving its id arrays into accounts.
    app.get("/api/social-accounts/history/:entryId", async (req, res) => {
      try {
        const entry = await storage.getSocialAccountHistoryEntry(req.params.entryId, {
          listLimit: parseInt(req.query.listLimit as string) || 100,
          listOffset: parseInt(req.query.listOffset as string) || 0,
        });
        // The entry is only readable if the account it belongs to is.
        if (!entry || !(await storage.getSocialAccountById(entry.socialAccountId))) {
          return res.status(404).json({ error: "History entry not found" });
        }
        res.json(entry);
      } catch (error) {
        console.error("Error fetching history entry:", error);
        res.status(500).json({ error: "Failed to fetch history entry" });
      }
    });

    // The Centrifuge commits an entry produced, summarised (no id arrays).
    app.get("/api/social-accounts/history/:entryId/commits", async (req, res) => {
      try {
        const [entry] = await db
          .select({
            id: socialAccountHistory.id,
            socialAccountId: socialAccountHistory.socialAccountId,
            batchId: socialAccountHistory.batchId,
            commitHash: socialAccountHistory.commitHash,
            origin: socialAccountHistory.origin,
            delta: socialAccountHistory.delta,
          })
          .from(socialAccountHistory)
          .where(eq(socialAccountHistory.id, req.params.entryId))
          .limit(1);
        if (!entry || !(await storage.getSocialAccountById(entry.socialAccountId))) {
          return res.status(404).json({ error: "History entry not found" });
        }
        res.json(await getHistoryCommits(entry));
      } catch (error) {
        console.error("Error fetching history entry commits:", error);
        res.status(500).json({ error: "Failed to fetch history entry commits" });
      }
    });

    app.get("/api/social-accounts/:id/network-state", async (req, res) => {
      try {
        const { id } = req.params;
        const state = await storage.getNetworkState(id);
        res.json(state);
      } catch (error) {
        console.error("Error fetching network state:", error);
        res.status(500).json({ error: "Failed to fetch network state" });
      }
    });
  
    app.post("/api/social-accounts/:id/network-state", async (req, res) => {
      try {
        const { id } = req.params;
        const account = await storage.getSocialAccountById(id);
        if (!account) {
          return res.status(404).json({ error: "Social account not found" });
        }
  
        const oldFollowers = new Set(await storage.getFollowerIds(id));
        const oldFollowing = new Set(await storage.getFollowingIds(id));
        const newFollowers = new Set<string>(req.body.followers || []);
        const newFollowing = new Set<string>(req.body.following || []);
  
        const batchId = crypto.randomUUID();
        const changes: { socialAccountId: string; changeType: string; direction: string; targetAccountId: string; batchId: string }[] = [];
  
        for (const f of Array.from(newFollowers)) {
          if (!oldFollowers.has(f)) {
            changes.push({ socialAccountId: id, changeType: 'follow', direction: 'follower', targetAccountId: f, batchId });
          }
        }
        for (const f of Array.from(oldFollowers)) {
          if (!newFollowers.has(f)) {
            changes.push({ socialAccountId: id, changeType: 'unfollow', direction: 'follower', targetAccountId: f, batchId });
          }
        }
        for (const f of Array.from(newFollowing)) {
          if (!oldFollowing.has(f)) {
            changes.push({ socialAccountId: id, changeType: 'follow', direction: 'following', targetAccountId: f, batchId });
          }
        }
        for (const f of Array.from(oldFollowing)) {
          if (!newFollowing.has(f)) {
            changes.push({ socialAccountId: id, changeType: 'unfollow', direction: 'following', targetAccountId: f, batchId });
          }
        }
  
        if (changes.length > 0) {
          await storage.recordNetworkChanges(changes);
        }

        const edgesToAdd: { followerId: string; followedId: string; source: string }[] = [];
        for (const f of Array.from(newFollowers)) {
          if (!oldFollowers.has(f)) edgesToAdd.push({ followerId: f, followedId: id, source: "manual" });
        }
        for (const g of Array.from(newFollowing)) {
          if (!oldFollowing.has(g)) edgesToAdd.push({ followerId: id, followedId: g, source: "manual" });
        }
        await storage.addFollows(edgesToAdd);
        void queueOsintScansForMeAccount(id, edgesToAdd.filter(e => e.followerId === id).map(e => e.followedId));

        const removals: Promise<unknown>[] = [];
        for (const f of Array.from(oldFollowers)) {
          if (!newFollowers.has(f)) removals.push(storage.removeFollow(f, id));
        }
        for (const g of Array.from(oldFollowing)) {
          if (!newFollowing.has(g)) removals.push(storage.removeFollow(id, g));
        }
        await Promise.all(removals);

        const state = await storage.getNetworkState(id);
        res.status(201).json(state);
      } catch (error) {
        console.error("Error updating network state:", error);
        res.status(500).json({ error: "Failed to update network state" });
      }
    });
  
    async function resolvePostCursorDate(cursor: unknown): Promise<Date | undefined> {
      if (typeof cursor !== "string" || !cursor.trim()) return undefined;
      const trimmed = cursor.trim();
      const parsed = new Date(trimmed);
      // If it's a valid date and not a UUID, treat it directly as timestamp
      if (!isNaN(parsed.getTime()) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
        return parsed;
      }
      // Otherwise try finding the post by ID
      const [cursorPost] = await db
        .select({ postedAt: socialAccountPosts.postedAt, createdAt: socialAccountPosts.createdAt })
        .from(socialAccountPosts)
        .where(eq(socialAccountPosts.id, trimmed))
        .limit(1);
      if (cursorPost) {
        return cursorPost.postedAt ?? cursorPost.createdAt;
      }
      if (!isNaN(parsed.getTime())) {
        return parsed;
      }
      return undefined;
    }

    // Social account post endpoints
    app.get("/api/social-accounts/:id/posts", async (req, res) => {
      try {
        if (!req.isAuthenticated()) return res.status(401).json({ error: "Not authenticated" });
        const includeDeleted = req.query.includeDeleted === "true";
        const postType = typeof req.query.postType === "string" ? req.query.postType : undefined;
        const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 50, 1), 200);
        const cursorDate = await resolvePostCursorDate(req.query.cursor);

        const conditions = [postedBy(req.params.id)];
        if (!includeDeleted) {
          conditions.push(eq(socialAccountPosts.isDeleted, false));
        }
        // No postType means feed posts: stories share the table but are fetched
        // on their own, and left in they would crowd posts out of the limit.
        conditions.push(postType ? eq(socialAccountPosts.postType, postType) : ne(socialAccountPosts.postType, "story"));
        if (cursorDate) {
          conditions.push(sql`COALESCE(${socialAccountPosts.postedAt}, ${socialAccountPosts.createdAt}) < ${cursorDate}`);
        }

        const posts = await db
          .select()
          .from(socialAccountPosts)
          .where(and(...conditions))
          .orderBy(desc(sql`COALESCE(${socialAccountPosts.postedAt}, ${socialAccountPosts.createdAt})`))
          .limit(limit);

        res.json(posts);
      } catch (error) {
        console.error("Error fetching posts:", error);
        res.status(500).json({ error: "Failed to fetch posts" });
      }
    });
  
    // Posts other accounts made that tag this one (tagged-posts-plan.md), each
    // with its poster. Untagged ones (a complete scan stopped seeing them) are
    // left out unless includeRemoved; deleted posts unless includeDeleted.
    app.get("/api/social-accounts/:id/tagged-posts", async (req, res) => {
      try {
        if (!req.isAuthenticated()) return res.status(401).json({ error: "Not authenticated" });
        const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 50, 1), 200);
        const cursorDate = await resolvePostCursorDate(req.query.cursor);

        const conditions = [eq(socialAccountPostTags.socialAccountId, req.params.id)];
        if (req.query.includeRemoved !== "true") conditions.push(isNull(socialAccountPostTags.removedSeenAt));
        if (req.query.includeDeleted !== "true") conditions.push(eq(socialAccountPosts.isDeleted, false));
        if (cursorDate) {
          conditions.push(sql`COALESCE(${socialAccountPosts.postedAt}, ${socialAccountPosts.createdAt}) < ${cursorDate}`);
        }

        const rows = await db
          .select({
            post: socialAccountPosts,
            poster: { id: socialAccounts.id, username: socialAccounts.username, imageUrl: socialAccounts.imageUrl },
            tag: { firstSeenAt: socialAccountPostTags.firstSeenAt, removedSeenAt: socialAccountPostTags.removedSeenAt },
          })
          .from(socialAccountPostTags)
          .innerJoin(socialAccountPosts, eq(socialAccountPosts.id, socialAccountPostTags.postId))
          .innerJoin(socialAccounts, eq(socialAccounts.id, socialAccountPosts.socialAccountId))
          .where(and(...conditions))
          .orderBy(desc(sql`COALESCE(${socialAccountPosts.postedAt}, ${socialAccountPosts.createdAt})`))
          .limit(limit);
        res.json(rows.map(({ post, poster, tag }) => ({ ...post, poster, tag })));
      } catch (error) {
        console.error("Error fetching tagged posts:", error);
        res.status(500).json({ error: "Failed to fetch tagged posts" });
      }
    });

    app.get("/api/social-account-posts/:id", async (req, res) => {
      try {
        if (!req.isAuthenticated()) return res.status(401).json({ error: "Not authenticated" });
        const post = await storage.getPostById(req.params.id);
        if (!post) return res.status(404).json({ error: "Post not found" });
        res.json(post);
      } catch (error) {
        console.error("Error fetching post:", error);
        res.status(500).json({ error: "Failed to fetch post" });
      }
    });
  
    app.get("/api/social-account-posts/:id/comments", async (req, res) => {
      try {
        if (!req.isAuthenticated()) return res.status(401).json({ error: "Not authenticated" });
        const post = await storage.getPostById(req.params.id);
        if (!post) return res.status(404).json({ error: "Post not found" });
        res.json(await storage.getCommentsByPostId(post.id));
      } catch (error) {
        console.error("Error fetching post comments:", error);
        res.status(500).json({ error: "Failed to fetch post comments" });
      }
    });
  
    app.get("/api/social-account-posts/:id/slides", async (req, res) => {
      try {
        if (!req.isAuthenticated()) return res.status(401).json({ error: "Not authenticated" });
        const post = await storage.getPostById(req.params.id);
        if (!post) return res.status(404).json({ error: "Post not found" });
        res.json(await getPostSlideAnalysis(post));
      } catch (error) {
        console.error("Error fetching post slide analysis:", error);
        res.status(500).json({ error: "Failed to fetch post slide analysis" });
      }
    });
  
    app.post("/api/social-accounts/:id/posts", async (req, res) => {
      try {
        if (!req.isAuthenticated()) return res.status(401).json({ error: "Not authenticated" });
        const parsed = insertSocialAccountPostSchema.parse({
          ...req.body,
          socialAccountId: req.params.id,
        });
        if (parsed.likesHidden) parsed.likeCount = 0;
        const post = await storage.createPost(parsed);
        void onPostAddedForSummary(post.id, post.socialAccountId);
        res.status(201).json(post);
      } catch (error) {
        console.error("Error creating post:", error);
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "Invalid post data", details: error.errors });
        }
        res.status(500).json({ error: "Failed to create post" });
      }
    });
  
    app.patch("/api/social-account-posts/:id", async (req, res) => {
      try {
        if (!req.isAuthenticated()) return res.status(401).json({ error: "Not authenticated" });
        const allowedFields = ["postType", "content", "description", "likeCount", "likesHidden", "commentCount", "mentionedAccounts", "isDeleted", "postedAt"];
        const updateData: Record<string, unknown> = {};
        for (const key of allowedFields) {
          if (key in req.body) {
            updateData[key] = req.body[key];
          }
        }
        if (updateData.likesHidden === true) updateData.likeCount = 0;
        const post = await storage.updatePost(req.params.id, updateData);
        if (!post) return res.status(404).json({ error: "Post not found" });
        res.json(post);
      } catch (error) {
        console.error("Error updating post:", error);
        res.status(500).json({ error: "Failed to update post" });
      }
    });
  
    app.delete("/api/social-account-posts/:id", async (req, res) => {
      try {
        if (!req.isAuthenticated()) return res.status(401).json({ error: "Not authenticated" });
        await storage.deletePost(req.params.id);
        res.status(204).end();
      } catch (error) {
        console.error("Error deleting post:", error);
        res.status(500).json({ error: "Failed to delete post" });
      }
    });
  
    // Social account types endpoints
    app.get("/api/social-account-types", async (req, res) => {
      try {
        const types = await storage.getAllSocialAccountTypes();
        res.json(types);
      } catch (error) {
        console.error("Error fetching social account types:", error);
        res.status(500).json({ error: "Failed to fetch social account types" });
      }
    });
  
    app.get("/api/social-account-types/:id", async (req, res) => {
      try {
        const id = req.params.id;
        const type = await storage.getSocialAccountTypeById(id);
  
        if (!type) {
          return res.status(404).json({ error: "Social account type not found" });
        }
  
        res.json(type);
      } catch (error) {
        console.error("Error fetching social account type:", error);
        res.status(500).json({ error: "Failed to fetch social account type" });
      }
    });
  
    // Relationship types endpoints
    app.get("/api/relationship-types", async (req, res) => {
      try {
        const relationshipTypes = await storage.getAllRelationshipTypes();
        res.json(relationshipTypes);
      } catch (error) {
        console.error("Error fetching relationship types:", error);
        res.status(500).json({ error: "Failed to fetch relationship types" });
      }
    });
  
    app.get("/api/relationship-types/:id", async (req, res) => {
      try {
        const id = req.params.id;
        const relationshipType = await storage.getRelationshipTypeById(id);
  
        if (!relationshipType) {
          return res.status(404).json({ error: "Relationship type not found" });
        }
  
        res.json(relationshipType);
      } catch (error) {
        console.error("Error fetching relationship type:", error);
        res.status(500).json({ error: "Failed to fetch relationship type" });
      }
    });
  
    app.post("/api/relationship-types", async (req, res) => {
      try {
        const validatedData = insertRelationshipTypeSchema.parse(req.body);
        const relationshipType = await storage.createRelationshipType(validatedData);
        res.status(201).json(relationshipType);
      } catch (error) {
        console.error("Error creating relationship type:", error);
        res.status(400).json({ error: "Failed to create relationship type" });
      }
    });
  
    app.patch("/api/relationship-types/:id", async (req, res) => {
      try {
        const id = req.params.id;
        const validatedData = insertRelationshipTypeSchema.partial().parse(req.body);
        const relationshipType = await storage.updateRelationshipType(id, validatedData);
  
        if (!relationshipType) {
          return res.status(404).json({ error: "Relationship type not found" });
        }
  
        res.json(relationshipType);
      } catch (error) {
        console.error("Error updating relationship type:", error);
        res.status(400).json({ error: "Failed to update relationship type" });
      }
    });
  
    app.delete("/api/relationship-types/:id", async (req, res) => {
      try {
        const id = req.params.id;
        await storage.deleteRelationshipType(id);
        res.json({ success: true });
      } catch (error) {
        console.error("Error deleting relationship type:", error);
        res.status(500).json({ error: "Failed to delete relationship type" });
      }
    });
  
    // Interaction types endpoints
    app.get("/api/interaction-types", async (req, res) => {
      try {
        const interactionTypes = await storage.getAllInteractionTypes();
        res.json(interactionTypes);
      } catch (error) {
        console.error("Error fetching interaction types:", error);
        res.status(500).json({ error: "Failed to fetch interaction types" });
      }
    });
  
    app.get("/api/interaction-types/:id", async (req, res) => {
      try {
        const id = req.params.id;
        const interactionType = await storage.getInteractionTypeById(id);
  
        if (!interactionType) {
          return res.status(404).json({ error: "Interaction type not found" });
        }
  
        res.json(interactionType);
      } catch (error) {
        console.error("Error fetching interaction type:", error);
        res.status(500).json({ error: "Failed to fetch interaction type" });
      }
    });
  
    app.post("/api/interaction-types", async (req, res) => {
      try {
        const validatedData = insertInteractionTypeSchema.parse(req.body);
        const interactionType = await storage.createInteractionType(validatedData);
        res.status(201).json(interactionType);
      } catch (error) {
        console.error("Error creating interaction type:", error);
        res.status(400).json({ error: "Failed to create interaction type" });
      }
    });
  
    app.patch("/api/interaction-types/:id", async (req, res) => {
      try {
        const id = req.params.id;
        const validatedData = insertInteractionTypeSchema.partial().parse(req.body);
        const interactionType = await storage.updateInteractionType(id, validatedData);
  
        if (!interactionType) {
          return res.status(404).json({ error: "Interaction type not found" });
        }
  
        res.json(interactionType);
      } catch (error) {
        console.error("Error updating interaction type:", error);
        res.status(400).json({ error: "Failed to update interaction type" });
      }
    });
  
    app.delete("/api/interaction-types/:id", async (req, res) => {
      try {
        const id = req.params.id;
        await storage.deleteInteractionType(id);
        res.json({ success: true });
      } catch (error) {
        console.error("Error deleting interaction type:", error);
        res.status(500).json({ error: "Failed to delete interaction type" });
      }
    });
  
    app.get("/api/account-matching/next", async (req, res) => {
      try {
        const skipParam = req.query.skip as string | undefined;
        const skipIds = skipParam ? skipParam.split(",").filter(Boolean) : [];
  
        const unmatchedConditions = [
          eq(people.noSocialMedia, 0),
          or(isNull(people.socialAccountUuids), sql`coalesce(array_length(${people.socialAccountUuids}, 1), 0) = 0`),
        ];
        if (skipIds.length > 0) {
          unmatchedConditions.push(notInArray(people.id, skipIds));
        }

        const [unmatchedPerson] = await db
          .select()
          .from(people)
          .where(and(...unmatchedConditions))
          .limit(1);
  
        if (!unmatchedPerson) {
          return res.json({ person: null, candidates: [] });
        }
  
        const fullName = `${unmatchedPerson.firstName} ${unmatchedPerson.lastName}`.toLowerCase();
        const firstName = unmatchedPerson.firstName.toLowerCase();
        const lastName = unmatchedPerson.lastName.toLowerCase();
  
        const [unownedAccounts, accountTypes] = await Promise.all([
          db
            .select()
            .from(socialAccounts)
            .where(and(
              isNull(socialAccounts.ownerUuid),
              isNull(socialAccounts.mergedInto),
              isNull(socialAccounts.bannedAt),
            )),
          storage.getAllSocialAccountTypes(),
        ]);
  
        const scored = unownedAccounts.map((account) => {
          let score = 0;
          const username = (account.username || "").toLowerCase();
          const nickname = (account.nickname || "").toLowerCase();
  
          if (nickname === fullName || username === fullName.replace(/\s+/g, "")) {
            score += 100;
          }
          if (nickname.includes(firstName) || username.includes(firstName)) {
            score += 40;
          }
          if (nickname.includes(lastName) || username.includes(lastName)) {
            score += 40;
          }
          if (nickname.includes(fullName) || username.includes(fullName.replace(/\s+/g, ""))) {
            score += 60;
          }
          const nameParts = fullName.split(" ");
          for (const part of nameParts) {
            if (part.length > 2 && (username.includes(part) || nickname.includes(part))) {
              score += 20;
            }
          }
  
          return { account, score };
        });
  
        scored.sort((a, b) => b.score - a.score);
        const candidates = scored.filter((s) => s.score > 0).slice(0, 8);
  
        if (candidates.length < 5) {
          const pickedIds = new Set(candidates.map((c) => c.account.id));
          const remaining = unownedAccounts
            .filter((a) => !pickedIds.has(a.id))
            .slice(0, 8 - candidates.length);
          for (const account of remaining) {
            candidates.push({ account, score: 0 });
          }
        }
  
        const typeById = new Map(accountTypes.map((t) => [t.id, t]));
        const candidatesWithType = candidates.slice(0, 8).map((c) => {
          const t = c.account.typeId ? typeById.get(c.account.typeId) : undefined;
          return {
            ...c.account,
            currentProfile: {
              id: `derived:${c.account.id}`,
              socialAccountId: c.account.id,
              nickname: c.account.nickname,
              bio: c.account.bio,
              accountUrl: c.account.accountUrl,
              imageUrl: c.account.imageUrl,
              isHqImage: c.account.isHqImage ?? false,
              externalImageUrl: c.account.externalImageUrl,
              detectedAt: c.account.lastScrapedAt ?? c.account.internalAccountCreationDate,
              isCurrent: true,
            },
            typeName: t?.name || null,
            typeColor: t?.color || null,
            matchScore: c.score,
          };
        });
  
        res.json({ person: unmatchedPerson, candidates: candidatesWithType });
      } catch (error) {
        console.error("Error getting account matching data:", error);
        res.status(500).json({ error: "Failed to get account matching data" });
      }
    });
  
    app.post("/api/account-matching/connect", async (req, res) => {
      try {
        const connectSchema = z.object({
          personId: z.string().min(1),
          socialAccountIds: z.array(z.string()).min(1),
        });
        const { personId, socialAccountIds } = connectSchema.parse(req.body);
  
        const person = await storage.getPersonById(personId);
        if (!person) {
          return res.status(404).json({ error: "Person not found" });
        }
  
        const currentUuids = person.socialAccountUuids || [];
        const combined = [...currentUuids, ...socialAccountIds];
        const newUuids = combined.filter((v, i) => combined.indexOf(v) === i);
  
        await storage.updatePerson(personId, { socialAccountUuids: newUuids });
  
        await Promise.all(
          socialAccountIds.map((accountId) => {
            void queueOsintScansForMeAccount(accountId);
            return storage.updateSocialAccount(accountId, { ownerUuid: personId });
          }),
        );
  
        if (!person.imageUrl) {
          const accounts = await Promise.all(
            socialAccountIds.map((accountId) => storage.getSocialAccountById(accountId)),
          );
          const firstWithImage = accounts.find((account) => account?.currentProfile?.imageUrl);
          if (firstWithImage?.currentProfile?.imageUrl) {
            await storage.updatePerson(personId, { imageUrl: firstWithImage.currentProfile.imageUrl });
          }
        }
  
        res.json({ success: true });
      } catch (error) {
        console.error("Error connecting accounts:", error);
        res.status(500).json({ error: "Failed to connect accounts" });
      }
    });
  
    app.post("/api/image-pass-in", async (req, res) => {
      try {
        const result = await runAutomaticImagePassIn();
        res.json(result);
      } catch (error) {
        console.error("Error in image pass-in:", error);
        res.status(500).json({ error: "Failed to process image pass-in" });
      }
    });
  
    app.post("/api/account-matching/ignore", async (req, res) => {
      try {
        const ignoreSchema = z.object({ personId: z.string().min(1) });
        const { personId } = ignoreSchema.parse(req.body);
  
        await storage.updatePerson(personId, { noSocialMedia: 1 });
        res.json({ success: true });
      } catch (error) {
        console.error("Error ignoring person:", error);
        res.status(500).json({ error: "Failed to update person" });
      }
    });
  
    function sanitizeTasks(taskList: any[]) {
      return taskList.map(t => {
        let payloadObj: Record<string, unknown> = {};
        try { payloadObj = JSON.parse(t.payload || "{}"); } catch {}
        // Strip raw XML from import payloads; expose result on completed/failed/cancelled
        if (t.type === "import_xml") {
          const { xml: _dropped, ...rest } = payloadObj as { xml?: string };
          const exposeResult = t.status === "completed" || t.status === "failed" || t.status === "cancelled";
          return { ...t, payload: JSON.stringify(rest), result: exposeResult ? t.result : null };
        }
        // Export: never send large XML in list; expose result on failure for error display
        if (t.type === "export_xml") {
          const exposeResult = t.status === "failed" || t.status === "cancelled";
          return { ...t, result: exposeResult ? t.result : null };
        }
        return t;
      }).filter(Boolean);
    }

    // Task management routes
    app.get("/api/tasks/current", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const taskList = await storage.getCurrentTasks();
        res.json(sanitizeTasks(taskList));
      } catch (error) {
        console.error("Error fetching current tasks:", error);
        res.status(500).json({ error: "Failed to fetch current tasks" });
      }
    });

    app.get("/api/tasks", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const limit = req.query.limit ? parseInt(req.query.limit as string) : 100;
        const status = req.query.status as string | undefined;
        let taskList;
        if (status) {
          taskList = await storage.getTasksByStatus(status);
        } else {
          taskList = await storage.getAllTasks(limit);
        }
        res.json(sanitizeTasks(taskList));
      } catch (error) {
        console.error("Error fetching tasks:", error);
        res.status(500).json({ error: "Failed to fetch tasks" });
      }
    });
  
    app.get("/api/tasks/worker-status", (_req, res) => {
      res.json({ paused: isTaskWorkerPaused() });
    });
  
    app.get("/api/tasks/:id", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const task = await storage.getTaskById(req.params.id);
        if (!task) {
          return res.status(404).json({ error: "Task not found" });
        }
        let payloadObj: Record<string, unknown> = {};
        try { payloadObj = JSON.parse(task.payload || "{}"); } catch {}
        // Build a sanitized response:
        //   import_xml  — strip raw XML from payload; expose result only on completed/failed
        //   export_xml  — never send large XML result inline; clients fetch via /download
        if (task.type === "import_xml") {
          const { xml: _dropped, ...safePayload } = payloadObj as { xml?: string };
          const exposeResult = task.status === "completed" || task.status === "failed" || task.status === "cancelled";
          return res.json({ ...task, payload: JSON.stringify(safePayload), result: exposeResult ? task.result : null });
        }
        if (task.type === "export_xml") {
          // Expose result on failure so the client can display the error inline
          const exposeResult = task.status === "failed" || task.status === "cancelled";
          return res.json({ ...task, result: exposeResult ? task.result : null });
        }
        res.json(task);
      } catch (error) {
        console.error("Error fetching task:", error);
        res.status(500).json({ error: "Failed to fetch task" });
      }
    });
  
    app.delete("/api/tasks/:id", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const task = await storage.getTaskById(req.params.id);
        if (!task) {
          return res.status(404).json({ error: "Task not found" });
        }

        if (task.status !== "pending" && task.status !== "in_progress") {
          return res.status(400).json({ error: "Can only cancel pending or running tasks" });
        }
        const updated = await storage.updateTaskStatus(req.params.id, "cancelled", "Cancelled by user");
        res.json(updated);
      } catch (error) {
        console.error("Error cancelling task:", error);
        res.status(500).json({ error: "Failed to cancel task" });
      }
    });
  
    // POST /api/tasks/export-xml — creates a background export_xml task
    app.post("/api/tasks/export-xml", async (req, res) => {
      try {
        if (!req.isAuthenticated() || !req.user) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const includeHistory = req.body.includeHistory === true || req.body.includeHistory === "true";
        const task = await storage.createTask({
          type: "export_xml",
          status: "pending",
          payload: JSON.stringify({ includeHistory }),
        });
        triggerTaskWorker();
        res.json(task);
      } catch (error) {
        console.error("Error creating export_xml task:", error);
        res.status(500).json({ error: "Failed to create export task" });
      }
    });
  
    // POST /api/tasks/import-xml — creates a background import_xml task
    app.post("/api/tasks/import-xml", xmlUpload.single("xml"), async (req, res) => {
      try {
        if (!req.isAuthenticated() || !req.user) {
          if (req.file?.path) await fs.promises.unlink(req.file.path).catch(() => {});
          return res.status(401).json({ error: "Not authenticated" });
        }

        let filePath: string | null = null;
        if (req.file) {
          filePath = `backups/${req.file.filename}`;
        } else {
          const rawXml =
            typeof req.body?.xmlContent === "string"
              ? req.body.xmlContent
              : typeof req.body?.xml === "string"
                ? req.body.xml
                : null;
          if (rawXml) {
            await fs.promises.mkdir(XML_BACKUPS_DIR, { recursive: true });
            const filename = `import-upload-${Date.now()}.xml`;
            await fs.promises.writeFile(path.join(XML_BACKUPS_DIR, filename), rawXml, "utf-8");
            filePath = `backups/${filename}`;
          }
        }

        if (!filePath) {
          return res.status(400).json({ error: "No XML file provided" });
        }

        const task = await storage.createTask({
          type: "import_xml",
          status: "pending",
          payload: JSON.stringify({ filePath }),
        });
        triggerTaskWorker();
        res.json(task);
      } catch (error) {
        if (req.file?.path) await fs.promises.unlink(req.file.path).catch(() => {});
        console.error("Error creating import_xml task:", error);
        res.status(500).json({ error: "Failed to create import task" });
      }
    });

    // POST /api/tasks/import-instagram-backup — imports a full Meta account
    // backup zip (instagram-<username>-<date>-<id>.zip with every DM thread
    // under messages/inbox/). The root account whose profile this is invoked
    // from owns every conversation. Uses disk storage: full exports with video
    // can be many GB.
    app.post(
      "/api/tasks/import-instagram-backup",
      importDmZipUpload.single("zip"),
      async (req, res) => {
        try {
          if (!req.isAuthenticated() || !req.user) {
            return res.status(401).json({ error: "Not authenticated" });
          }
          if (!req.file) {
            return res.status(400).json({ error: "No zip file provided" });
          }
          const rootSocialAccountId = req.body.rootSocialAccountId as string | undefined;
          if (!rootSocialAccountId) {
            return res.status(400).json({ error: "rootSocialAccountId is required" });
          }
          const account = await storage.getSocialAccountById(rootSocialAccountId);
          if (!account) {
            return res.status(404).json({ error: "Root social account not found" });
          }

          // Root username: prefer the zip filename, fall back to the account's
          const parsedName = parseExportZipName(req.file.originalname);
          const rootUsername = parsedName?.username || account.username;

          const task = await storage.createTask({
            type: "import_instagram_backup",
            status: "pending",
            payload: JSON.stringify({
              zipPath: req.file.path,
              rootSocialAccountId,
              rootUsername,
              options: {
                skipNoise: req.body.skipNoise !== "false",
                skipAutomated: req.body.skipAutomated !== "false",
                importMedia: req.body.importMedia !== "false",
              },
            }),
          });
          triggerTaskWorker();
          res.json(task);
        } catch (error) {
          console.error("Error creating import_instagram_backup task:", error);
          res.status(500).json({ error: "Failed to create import task" });
        }
      }
    );

    // Shared by the upload and local-folder SMS imports: owner, optional date
    // range (ISO timestamps, either end may be omitted) and skip filters.
    // Accepts multipart strings ("false") and JSON booleans alike.
    const parseSmsImportBody = async (body: any): Promise<{ error: string } | {
      rootPersonId: string;
      dateFrom?: string;
      dateTo?: string;
      options: { skipNoise: boolean; skipAutomated: boolean; importMedia: boolean };
    }> => {
      const rootPersonId = body.rootPersonId as string | undefined;
      if (!rootPersonId || !(await storage.getPersonById(rootPersonId))) {
        return { error: "rootPersonId is required" };
      }
      const parseBound = (v: unknown) => {
        if (typeof v !== "string" || !v) return undefined;
        return Number.isNaN(Date.parse(v)) ? null : v;
      };
      const dateFrom = parseBound(body.dateFrom);
      const dateTo = parseBound(body.dateTo);
      if (dateFrom === null || dateTo === null) return { error: "Invalid date range" };
      if (dateFrom && dateTo && Date.parse(dateFrom) > Date.parse(dateTo)) {
        return { error: "Start date must be before end date" };
      }
      const isOn = (v: unknown) => v !== "false" && v !== false;
      return {
        rootPersonId,
        dateFrom,
        dateTo,
        options: {
          skipNoise: isOn(body.skipNoise),
          skipAutomated: isOn(body.skipAutomated),
          importMedia: isOn(body.importMedia),
        },
      };
    };

    // POST /api/tasks/import-sms — imports an "SMS Backup & Restore" XML export
    // for the person whose profile this is invoked from (the phone's owner).
    app.post("/api/tasks/import-sms", importDmZipUpload.single("xml"), async (req, res) => {
      try {
        if (!req.isAuthenticated() || !req.user) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        if (!req.file) {
          return res.status(400).json({ error: "No XML file provided" });
        }
        const parsed = await parseSmsImportBody(req.body);
        if ("error" in parsed) return res.status(400).json(parsed);

        const task = await storage.createTask({
          type: "import_sms",
          status: "pending",
          payload: JSON.stringify({ xmlPath: req.file.path, ...parsed }),
        });
        triggerTaskWorker();
        res.json(task);
      } catch (error) {
        console.error("Error creating import_sms task:", error);
        res.status(500).json({ error: `Failed to create import task: ${error instanceof Error ? error.message : String(error)}` });
      }
    });

    // Server-side folder of SMS backups dropped in by hand (gitignored), so
    // large XMLs don't have to go through the browser upload.
    const LOCAL_SMS_DIR = path.resolve(process.cwd(), "local-import", "sms");
    /** Resolves a bare file name inside LOCAL_SMS_DIR, or null if it isn't one */
    const resolveLocalSmsFile = (name: unknown) => {
      if (typeof name !== "string" || !name || path.basename(name) !== name) return null;
      if (!name.toLowerCase().endsWith(".xml")) return null;
      return path.join(LOCAL_SMS_DIR, name);
    };

    // GET /api/local-import/sms — lists the XML files waiting in local-import/sms
    app.get("/api/local-import/sms", async (req, res) => {
      try {
        if (!req.isAuthenticated() || !req.user) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        await fs.promises.mkdir(LOCAL_SMS_DIR, { recursive: true });
        const entries = await fs.promises.readdir(LOCAL_SMS_DIR, { withFileTypes: true });
        const files = await Promise.all(
          entries
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".xml"))
            .map(async (e) => {
              const stat = await fs.promises.stat(path.join(LOCAL_SMS_DIR, e.name));
              return { name: e.name, size: stat.size, modifiedAt: stat.mtime.toISOString() };
            })
        );
        files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
        res.json({ directory: "local-import/sms", files });
      } catch (error) {
        console.error("Error listing local SMS imports:", error);
        res.status(500).json({ error: "Failed to list local import files" });
      }
    });

    // POST /api/tasks/import-sms-local — same import as /api/tasks/import-sms,
    // reading a file from local-import/sms; it is kept unless deleteOnComplete.
    app.post("/api/tasks/import-sms-local", async (req, res) => {
      try {
        if (!req.isAuthenticated() || !req.user) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const xmlPath = resolveLocalSmsFile(req.body?.fileName);
        if (!xmlPath || !fs.existsSync(xmlPath)) {
          return res.status(400).json({ error: "File not found in local-import/sms" });
        }
        const parsed = await parseSmsImportBody(req.body);
        if ("error" in parsed) return res.status(400).json(parsed);

        const task = await storage.createTask({
          type: "import_sms",
          status: "pending",
          payload: JSON.stringify({
            xmlPath,
            ...parsed,
            localFile: { deleteOnComplete: req.body.deleteOnComplete === true },
          }),
        });
        triggerTaskWorker();
        res.json(task);
      } catch (error) {
        console.error("Error creating local import_sms task:", error);
        res.status(500).json({ error: `Failed to create import task: ${error instanceof Error ? error.message : String(error)}` });
      }
    });

    // POST /api/tasks/multi-image-download — creates a background multi_image_download task
    app.post("/api/tasks/multi-image-download", async (req, res) => {
      try {
        if (!req.isAuthenticated() || !req.user) {
          return res.status(401).json({ error: "Not authenticated" });
        }

        const { images } = req.body;
        if (!Array.isArray(images)) {
          return res.status(400).json({ error: "images must be an array" });
        }

        if (images.length === 0 || images.length > 999) {
          return res.status(400).json({ error: "images array must contain between 1 and 999 items" });
        }

        const resolvedImages = images.map((item: any) => {
          if (typeof item === "string") {
            return {
              url: item,
              uuid: crypto.randomUUID(),
            };
          } else if (item && typeof item === "object" && typeof item.url === "string") {
            return {
              url: item.url,
              uuid: typeof item.uuid === "string" && item.uuid ? item.uuid : crypto.randomUUID(),
              prmLocation: typeof item.prmLocation === "string" ? item.prmLocation : undefined,
              isSubImage: typeof item.isSubImage === "boolean" ? item.isSubImage : undefined,
              metadata: item.metadata,
              ogMetadata: item.ogMetadata,
            };
          } else {
            throw new Error("Each item in images must be a URL string or an object with a url string");
          }
        });

        const task = await storage.createTask({
          type: "multi_image_download",
          status: "pending",
          payload: JSON.stringify({ images: resolvedImages }),
        });

        triggerTaskWorker();

        // Started return: returns the UUIDs for all the images
        res.json({
          taskId: task.id,
          uuids: resolvedImages.map(img => img.uuid),
          status: "pending",
        });
      } catch (error) {
        console.error("Error creating multi_image_download task:", error);
        res.status(500).json({ error: error instanceof Error ? error.message : "Failed to create download task" });
      }
    });

    // GET /api/tasks/:id/download — streams the XML result of a completed export_xml task
    app.get("/api/tasks/:id/download", async (req, res) => {
      try {
        if (!req.isAuthenticated() || !req.user) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const task = await storage.getTaskById(req.params.id);
        if (!task) return res.status(404).json({ error: "Task not found" });
        if (task.type !== "export_xml") return res.status(400).json({ error: "Not an export task" });

        if (task.status !== "completed") return res.status(400).json({ error: "Export not yet completed" });
        if (!task.result) return res.status(400).json({ error: "No export data available" });
        const date = new Date().toISOString().split("T")[0];
        res.setHeader("Content-Type", "application/xml");
        res.setHeader("Content-Disposition", `attachment; filename="crm-export-${date}.xml"`);
        // New path: task.result is a relative file path like "backups/crm-backup-<id>.xml" or "exports/crm-export-<id>.xml"
        if (task.result.startsWith("exports/") || task.result.startsWith("backups/")) {
          const absPath = path.join(process.cwd(), task.result);
          if (fs.existsSync(absPath)) {
            return fs.createReadStream(absPath).pipe(res);
          }
        }
        // Legacy fallback: task.result holds the raw XML blob
        res.send(task.result);
      } catch (error) {
        console.error("Error downloading export:", error);
        res.status(500).json({ error: "Failed to download export" });
      }
    });
  
    app.post("/api/tasks/pause", (_req, res) => {
      pauseTaskWorker();
      res.json({ paused: true });
    });
  
    app.post("/api/tasks/unpause", (_req, res) => {
      resumeTaskWorker();
      res.json({ paused: false });
    });
  
    app.delete("/api/tasks", async (_req, res) => {
      try {
        await storage.deleteAllTasks();
        res.json({ success: true });
      } catch (error) {
        console.error("Error deleting all tasks:", error);
        res.status(500).json({ error: "Failed to delete all tasks" });
      }
    });
  
    // ── Image task endpoints ──────────────────────────────────────────────────
  
    // GET /api/image-tasks/current — list active/recent image tasks
    app.get("/api/image-tasks/current", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const items = await storage.getCurrentImageTasks();
        res.json({ items });
      } catch (error) {
        console.error("Error fetching current image tasks:", error);
        res.status(500).json({ error: "Failed to fetch current image tasks" });
      }
    });

    // GET /api/image-tasks — list image tasks with optional type/status filter and pagination
    app.get("/api/image-tasks", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const type = typeof req.query.type === "string" ? req.query.type : undefined;
        const status = typeof req.query.status === "string" ? req.query.status : undefined;
        const parentTaskId = typeof req.query.parentTaskId === "string" ? req.query.parentTaskId : undefined;
        const imageTaskGroupId = typeof req.query.imageTaskGroupId === "string" ? req.query.imageTaskGroupId : undefined;
        const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
        const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "25"), 10)));
        const offset = (page - 1) * limit;
        const result = await storage.listImageTasks({ type, status, parentTaskId, imageTaskGroupId, limit, offset });
        res.json({ items: result.items, total: result.total, page, limit, totalPages: Math.ceil(result.total / limit) });
      } catch (error) {
        console.error("Error listing image tasks:", error);
        res.status(500).json({ error: "Failed to list image tasks" });
      }
    });

    // ── Image task group endpoints ───────────────────────────────────────────

    // GET /api/image-task-groups — list overarching image task groups
    app.get("/api/image-task-groups", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const kind = typeof req.query.kind === "string" && req.query.kind !== "all" ? req.query.kind : undefined;
        const status = typeof req.query.status === "string" && req.query.status !== "all" ? req.query.status : undefined;
        const search = typeof req.query.search === "string" ? req.query.search : undefined;
        const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
        const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "25"), 10)));
        const offset = (page - 1) * limit;
        const result = await storage.listImageTaskGroups({ kind, status, search, limit, offset });
        res.json({ items: result.items, total: result.total, page, limit, totalPages: Math.ceil(result.total / limit) });
      } catch (error) {
        console.error("Error listing image task groups:", error);
        res.status(500).json({ error: "Failed to list image task groups" });
      }
    });

    // GET /api/image-task-groups/:id — get a single image task group
    app.get("/api/image-task-groups/:id", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const group = await storage.getImageTaskGroupById(req.params.id);
        if (!group) return res.status(404).json({ error: "Image task group not found" });
        res.json(group);
      } catch (error) {
        console.error("Error getting image task group:", error);
        res.status(500).json({ error: "Failed to get image task group" });
      }
    });

    // GET /api/image-task-groups/:id/tasks — get sub-tasks for a group
    app.get("/api/image-task-groups/:id/tasks", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const type = typeof req.query.type === "string" && req.query.type !== "all" ? req.query.type : undefined;
        const status = typeof req.query.status === "string" && req.query.status !== "all" ? req.query.status : undefined;
        const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
        const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit || "50"), 10)));
        const offset = (page - 1) * limit;
        const result = await storage.listImageTasks({
          imageTaskGroupId: req.params.id,
          type,
          status,
          limit,
          offset,
        });
        res.json({ items: result.items, total: result.total, page, limit, totalPages: Math.ceil(result.total / limit) });
      } catch (error) {
        console.error("Error listing sub-tasks for group:", error);
        res.status(500).json({ error: "Failed to list sub-tasks for group" });
      }
    });

    // DELETE /api/image-task-groups/:id — cancel or delete an image task group
    app.delete("/api/image-task-groups/:id", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const permanent = req.query.permanent === "true";
        if (permanent) {
          await storage.deleteImageTaskGroup(req.params.id);
          res.json({ success: true, deleted: true });
        } else {
          const cancelledCount = await storage.cancelImageTaskGroup(req.params.id);
          res.json({ success: true, cancelledTasks: cancelledCount });
        }
      } catch (error) {
        console.error("Error cancelling/deleting image task group:", error);
        res.status(500).json({ error: "Failed to cancel/delete image task group" });
      }
    });

    // POST /api/image-task-groups/bulk-cancel — bulk cancel image task groups
    app.post("/api/image-task-groups/bulk-cancel", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
        let totalCancelled = 0;
        for (const id of ids) {
          if (typeof id === "string") {
            totalCancelled += await storage.cancelImageTaskGroup(id);
          }
        }
        res.json({ success: true, cancelledGroups: ids.length, cancelledTasks: totalCancelled });
      } catch (error) {
        console.error("Error bulk cancelling image task groups:", error);
        res.status(500).json({ error: "Failed to bulk cancel image task groups" });
      }
    });

    // POST /api/image-task-groups/bulk-delete — bulk delete image task groups
    app.post("/api/image-task-groups/bulk-delete", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
        for (const id of ids) {
          if (typeof id === "string") {
            await storage.deleteImageTaskGroup(id);
          }
        }
        res.json({ success: true, deletedGroups: ids.length });
      } catch (error) {
        console.error("Error bulk deleting image task groups:", error);
        res.status(500).json({ error: "Failed to bulk delete image task groups" });
      }
    });
  
    // GET /api/image-tasks/:id — get a single image task
    app.get("/api/image-tasks/:id", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const task = await storage.getImageTaskById(req.params.id);
        if (!task) return res.status(404).json({ error: "Image task not found" });
        res.json(task);
      } catch (error) {
        console.error("Error getting image task:", error);
        res.status(500).json({ error: "Failed to get image task" });
      }
    });
  
    // DELETE /api/image-tasks/:id — cancel an image task
    app.delete("/api/image-tasks/:id", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        await storage.cancelImageTask(req.params.id);
        res.json({ success: true });
      } catch (error) {
        console.error("Error cancelling image task:", error);
        res.status(500).json({ error: "Failed to cancel image task" });
      }
    });
  
    // POST /api/image-tasks/download-instagram — manually enqueue a download_img_instagram task
    app.post("/api/image-tasks/download-instagram", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const { socialAccountId, imageUrl, parentTaskId, imageTaskGroupId } = req.body;
        if (!socialAccountId || typeof socialAccountId !== "string") {
          return res.status(400).json({ error: "socialAccountId is required" });
        }
        if (!imageUrl || typeof imageUrl !== "string") {
          return res.status(400).json({ error: "imageUrl is required" });
        }
        let targetGroupId = imageTaskGroupId;
        if (!targetGroupId) {
          const group = await storage.createImageTaskGroup({
            title: "Instagram Image Download",
            kind: "manual",
            parentTaskId: parentTaskId || null,
            socialAccountId,
          });
          targetGroupId = group.id;
        }
        const task = await storage.createImageTask({
          type: "download_img_instagram",
          status: "pending",
          parentTaskId: parentTaskId || null,
          imageTaskGroupId: targetGroupId,
          payload: JSON.stringify({
            socialAccountId,
            imageUrl,
          }),
        });
        triggerImageTaskWorker();
        res.status(201).json(task);
      } catch (error) {
        console.error("Error creating download-instagram task:", error);
        res.status(500).json({ error: "Failed to create image task" });
      }
    });
  
    // DELETE /api/image-tasks — cancel all pending/in-progress image tasks (bulk)
    app.delete("/api/image-tasks", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const { items } = await storage.listImageTasks({ status: "pending", limit: 10000 });
        const inProgress = await storage.listImageTasks({ status: "in_progress", limit: 10000 });
        const all = [...items, ...inProgress.items];
        await Promise.all(all.map(t => storage.cancelImageTask(t.id)));
        res.json({ success: true, cancelled: all.length });
      } catch (error) {
        console.error("Error cancelling all image tasks:", error);
        res.status(500).json({ error: "Failed to cancel all image tasks" });
      }
    });
  
    // Image storage settings.
    app.get("/api/image-storage/prm-s3/settings", requireAuth, async (req, res) => {
      try {
        const config = await getPrmS3Config();
        res.json({
          endpoint: config.endpoint,
          publicEndpoint: config.publicEndpoint,
          deliveryMode: config.deliveryMode,
          bucket: config.baseBucket,
          bucketMap: config.bucketMap,
          bucketPrefix: config.bucketPrefix,
          bucketFolders: STORAGE_KEY_PREFIXES,
          region: config.region,
          hasAccessKey: !!config.accessKeyId,
          hasSecretKey: !!config.secretAccessKey,
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey ? "••••••••" : "",
        });
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });

    app.post("/api/image-storage/prm-s3/settings", requireAuth, async (req, res) => {
      try {
        const { endpoint, publicEndpoint, deliveryMode, bucket, bucketMap, bucketPrefix, region, accessKeyId, secretAccessKey } = req.body;
        if (deliveryMode !== undefined && deliveryMode !== "direct" && deliveryMode !== "proxy") {
          return res.status(400).json({ error: "deliveryMode must be 'direct' or 'proxy'" });
        }
        if (typeof endpoint === "string" && endpoint.trim() && !isValidEndpointUrl(endpoint.trim(), "http")) {
          return res.status(400).json({ error: "endpoint must be a valid http(s) URL" });
        }
        if (typeof publicEndpoint === "string" && publicEndpoint.trim() && !isValidEndpointUrl(publicEndpoint.trim(), "https")) {
          return res.status(400).json({ error: "publicEndpoint must be a valid http(s) URL" });
        }
        try {
          await checkBucketSettings({ bucket, bucketMap, bucketPrefix });
        } catch (error: any) {
          return res.status(400).json({ error: error.message });
        }
        const toSave: any = { endpoint, publicEndpoint, deliveryMode, bucket, bucketMap, bucketPrefix, region, accessKeyId };
        if (secretAccessKey && !secretAccessKey.includes("••")) {
          toSave.secretAccessKey = secretAccessKey;
        }
        await setPrmS3Config(toSave);
        await syncFaceCropStorage();
        res.json({ success: true });
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });

    app.post("/api/image-storage/prm-s3/test", requireAuth, async (req, res) => {
      try {
        const body = req.body;
        const hasPayload = body && typeof body === "object" && Object.keys(body).length > 0;
        if (!hasPayload) {
          const result = await testPrmS3Connection();
          return res.json(result);
        }

        const savedConfig = await getPrmS3Config();
        const rawBodyEndpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
        const endpoint = rawBodyEndpoint || savedConfig.endpoint;
        const region = (typeof body.region === "string" && body.region.trim())
          ? body.region.trim()
          : (savedConfig.region || "us-east-1");
        const bucket = (typeof body.bucket === "string" && body.bucket.trim())
          ? body.bucket.trim()
          : savedConfig.baseBucket;

        if (!endpoint || !isValidEndpointUrl(endpoint, "http")) {
          return res.status(400).json({ ok: false, message: "PRM-S3 endpoint must be a valid http(s) URL." });
        }

        const endpointUrl = normalizeEndpointUrl(endpoint, "http");
        const parsedEndpoint = await assertSafeServiceUrl(endpointUrl, "PRM-S3 endpoint").catch((err: Error) => err);
        if (parsedEndpoint instanceof Error) return res.status(400).json({ ok: false, message: parsedEndpoint.message });

        const normalizedBodyEndpoint = rawBodyEndpoint
          ? `${parsedEndpoint.origin}${parsedEndpoint.pathname.replace(/\/+$/, "")}`
          : "";
        let normalizedSavedEndpoint = "";
        if (savedConfig.endpoint) {
          try {
            const savedParsed = new URL(normalizeEndpointUrl(savedConfig.endpoint.trim(), "http"));
            normalizedSavedEndpoint = `${savedParsed.origin}${savedParsed.pathname.replace(/\/+$/, "")}`;
          } catch {
            normalizedSavedEndpoint = "";
          }
        }
        const endpointChanged = Boolean(rawBodyEndpoint) && normalizedBodyEndpoint !== normalizedSavedEndpoint;

        const explicitAccessKeyId = (typeof body.accessKeyId === "string" && body.accessKeyId.trim())
          ? body.accessKeyId.trim()
          : "";
        const explicitSecretAccessKey = (typeof body.secretAccessKey === "string" && body.secretAccessKey.trim() && !body.secretAccessKey.includes("••"))
          ? body.secretAccessKey.trim()
          : "";

        if (endpointChanged && (!explicitAccessKeyId || !explicitSecretAccessKey)) {
          return res.status(400).json({
            ok: false,
            message: "Explicit accessKeyId and secretAccessKey are required when testing a different endpoint.",
          });
        }

        const accessKeyId = explicitAccessKeyId || (endpointChanged ? "" : savedConfig.accessKeyId);
        const secretAccessKey = explicitSecretAccessKey || (endpointChanged ? "" : savedConfig.secretAccessKey);

        if (!accessKeyId || !secretAccessKey) {
          return res.json({ ok: false, message: "PRM-S3 credentials (access key and secret key) are not configured." });
        }
        if (!bucket) {
          return res.json({ ok: false, message: "PRM-S3 bucket name is required." });
        }

        let buckets;
        try {
          buckets = parseBucketSettings(
            bucket,
            JSON.stringify(body.bucketMap ?? savedConfig.bucketMap),
            typeof body.bucketPrefix === "string" ? body.bucketPrefix : savedConfig.bucketPrefix,
          );
        } catch (error: any) {
          return res.json({ ok: false, message: error.message });
        }

        const client = new S3Client({
          endpoint: endpointUrl,
          region: region || "us-east-1",
          credentials: {
            accessKeyId,
            secretAccessKey,
          },
          forcePathStyle: true,
        });

        try {
          return res.json(await probePrmS3Buckets(client, { baseBucket: bucket, ...buckets }));
        } finally {
          client.destroy();
        }
      } catch (error: any) {
        res.json({ ok: false, message: `Failed to connect to PRM-S3: ${error.message}` });
      }
    });

    // PRM-S3 backups. Each create is a prm_s3_backup task (see
    // trackPrmS3BackupTask); the list carries the latest one so the settings
    // card can show its progress.
    app.get("/api/image-storage/prm-s3/backups", requireAuth, async (_req, res) => {
      const task = (await storage.getLatestTaskByType("prm_s3_backup")) ?? null;
      try {
        res.json({ backups: await listPrmS3Backups(), task });
      } catch (error: any) {
        res.status(502).json({ error: error.message, task });
      }
    });

    app.post("/api/image-storage/prm-s3/backups", requireAuth, async (req, res) => {
      const { backupname } = req.body ?? {};
      if (backupname !== undefined && typeof backupname !== "string") {
        return res.status(400).json({ error: "backupname must be a string" });
      }
      let job;
      try {
        // Started before the task exists so a bad name, duplicate or busy
        // PRM-S3 is reported here rather than as a failed task.
        job = await startPrmS3Backup(backupname?.trim() || undefined);
      } catch (error: any) {
        const status = /\((400|409)\)/.exec(error.message)?.[1];
        return res.status(status ? Number(status) : 502).json({ error: error.message });
      }
      try {
        const task = await storage.createTask({
          type: "prm_s3_backup",
          status: "in_progress",
          title: job.backupname,
          payload: JSON.stringify({ backupname: job.backupname }),
        });
        await storage.updateTaskStatus(task.id, "in_progress"); // sets startedAt
        trackPrmS3BackupTask(task.id, job.backupname)
          .catch((err) => console.error(`[PrmS3Backup] tracking ${task.id} failed:`, err));
        res.status(202).json(task);
      } catch (error: any) {
        res.status(500).json({ error: error.message });
      }
    });

    // Polled by the client so it can warn every user when PRM-S3 is down.
    app.get("/api/prm-s3/health", async (_req, res) => {
      res.json(await checkPrmS3Health());
    });

    app.post("/api/image-storage/migrate-profile-image-tiers", requireAuth, async (req, res) => {
      try {
        const task = await storage.createTask({
          type: "migrate_profile_image_tiers",
          status: "pending",
          payload: JSON.stringify({}),
        });
        triggerTaskWorker();
        res.json(task);
      } catch (error) {
        console.error("Error creating profile image tier migration task:", error);
        res.status(500).json({ error: "Failed to create migration task" });
      }
    });

    app.post("/api/image-storage/bake-image-variants", requireAuth, async (req, res) => {
      try {
        const task = await storage.createTask({
          type: "bake_image_variants",
          status: "pending",
          payload: JSON.stringify({}),
        });
        triggerTaskWorker();
        res.json(task);
      } catch (error) {
        console.error("Error creating bake image variants task:", error);
        res.status(500).json({ error: "Failed to create bake image variants task" });
      }
    });

    // Counts come from PRM-S3 itself: an image is one object however many
    // sizes are baked for it; `total` is every file on disk (objects + variants).
    app.get("/api/image-storage/stats", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const s = await getPrmS3BucketStats();
        res.json({ images: s.images, videos: s.videos, variants: s.variants, total: s.objects + s.variants, objectBytes: s.objectBytes, variantBytes: s.variantBytes });
      } catch (error) {
        console.error("Error getting image stats:", error);
        res.status(500).json({ error: "Failed to get image stats" });
      }
    });
  
    // ========================
    // Photos API
    // ========================
  
    app.get("/api/photos", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const limit = Math.min(500, Math.max(1, parseInt(req.query.limit as string) || 100));
        const offset = Math.max(0, parseInt(req.query.offset as string) || 0);
        const prmLocationPrefix = req.query.prmLocation as string | undefined;
        const excludeSubImages = req.query.excludeSubImages === "true";
        const result = await storage.listPhotos({ prmLocationPrefix, limit, offset, excludeSubImages });
        res.json(result);
      } catch (error) {
        console.error("Error listing photos:", error);
        res.status(500).json({ error: "Failed to list photos" });
      }
    });
  
    app.get("/api/photos/:id", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const photo = await storage.getPhotoById(req.params.id);
        if (!photo) {
          return res.status(404).json({ error: "Photo not found" });
        }
        const source = await resolvePhotoSource(photo);
        res.json({ ...photo, source });
      } catch (error) {
        console.error("Error fetching photo:", error);
        res.status(500).json({ error: "Failed to fetch photo" });
      }
    });
  
    app.get("/api/photos/:id/source", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const photo = await storage.getPhotoById(req.params.id);
        if (!photo) {
          return res.status(404).json({ error: "Photo not found" });
        }
        const source = await resolvePhotoSource(photo);
        res.json({ source });
      } catch (error) {
        console.error("Error fetching photo source:", error);
        res.status(500).json({ error: "Failed to fetch photo source" });
      }
    });
  
    app.get("/api/photos/:id/parent", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const parent = await storage.getPhotoParent(req.params.id);
        if (!parent) {
          return res.status(404).json({ error: "Parent photo not found" });
        }
        res.json(parent);
      } catch (error) {
        console.error("Error fetching parent photo:", error);
        res.status(500).json({ error: "Failed to fetch parent photo" });
      }
    });
  
    app.delete("/api/photos/:id", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const { id } = req.params;
        const [photo] = await db.select().from(photos).where(eq(photos.id, id));
        if (!photo) {
          return res.status(404).json({ error: "Photo not found" });
        }

        // 1. Gather all sub-image IDs
        const subImageIds: string[] = [];
        if (photo.faceUuids && Array.isArray(photo.faceUuids)) {
          for (const face of photo.faceUuids as Array<{ subImagePhotoId?: string }>) {
            if (face?.subImagePhotoId) {
              subImageIds.push(face.subImagePhotoId);
            }
          }
        }

        // 2. Gather face UUIDs from facialIds and faceUuids
        const faceUuids: string[] = [];
        if (photo.facialIds && Array.isArray(photo.facialIds)) {
          for (const face of photo.facialIds as Array<{ faceUuid?: string }>) {
            if (face?.faceUuid) {
              faceUuids.push(face.faceUuid);
            }
          }
        }
        if (photo.faceUuids && Array.isArray(photo.faceUuids)) {
          for (const face of photo.faceUuids as Array<{ faceUuid?: string }>) {
            if (face?.faceUuid) {
              faceUuids.push(face.faceUuid);
            }
          }
        }

        // 3. Find all related face records in the database
        const faceConditions = [eq(faces.photoId, id)];
        if (subImageIds.length > 0) {
          faceConditions.push(inArray(faces.photoId, subImageIds));
        }
        if (faceUuids.length > 0) {
          faceConditions.push(inArray(faces.id, faceUuids));
        }
        const dbFaces = await db.select().from(faces).where(or(...faceConditions));

        // 4. Extract all PRM Compute generated image UUIDs and face IDs
        const prmFaceImageUuids = [...new Set(dbFaces.map(f => f.photoId).filter(Boolean))] as string[];
        const faceIdsToDelete = dbFaces.map(f => f.id);

        // 5. Fetch sub-images and PRM Compute photo records
        const subImages = subImageIds.length > 0
          ? await db.select().from(photos).where(inArray(photos.id, subImageIds))
          : [];
        const prmFacePhotos = prmFaceImageUuids.length > 0
          ? await db.select().from(photos).where(inArray(photos.id, prmFaceImageUuids))
          : [];

        const allPhotosToDelete = [photo, ...subImages, ...prmFacePhotos];
        const idsToDelete = allPhotosToDelete.map(p => p.id);
        const locations = allPhotosToDelete.map(p => p.location);

        // 6. Clear imageUrl/location fields in database (people, notes, interactions)
        if (locations.length > 0) {
          const cleared = await db.update(people).set({ imageUrl: null }).where(inArray(people.imageUrl, locations)).returning({ id: people.id });
          for (const { id: personId } of cleared) await autoPassInImageForPerson(personId);
        }
        await db.update(notes).set({ imageUrl: null }).where(inArray(notes.imageUuid, idsToDelete));
        await db.update(interactions).set({ imageUrl: null }).where(inArray(interactions.imageUuid, idsToDelete));

        // 7. Delete physical files from PRM-S3 (external locations have nothing to delete)
        for (const p of allPhotosToDelete) {
          try {
            if (isPrmS3ImageUrl(p.location)) await deleteImageFromPrmS3(p.location);
          } catch (err) {
            console.error(`Failed to delete physical file for photo ${p.id} at ${p.location}:`, err);
          }
        }

        // 8. Delete faces from database
        if (faceIdsToDelete.length > 0) {
          await db.delete(faces).where(inArray(faces.id, faceIdsToDelete));
        }

        // 9. Delete photos from database
        await db.delete(photos).where(inArray(photos.id, idsToDelete));

        // 10. Delete vectors from universal vector DB
        const vectorIds = allPhotosToDelete.map(p => p.vectorId).filter(Boolean) as string[];
        if (vectorIds.length > 0) {
          void deleteEntityVector("image", vectorIds);
        }

        // 11. Call PRM Compute API delete endpoint (best-effort)
        const apiUrl = await storage.getAppSetting("prm_face_api_url");
        const apiKey = await storage.getAppSetting("prm_face_api_key");
        if (apiUrl && apiKey) {
          const base = apiUrl.replace(/\/+$/, "");
          const faceServiceUuids = [...new Set([id, ...prmFaceImageUuids])];
          for (const faceUuid of faceServiceUuids) {
            try {
              const url = new URL(`${base}/api/img/delete`);
              url.searchParams.set("image_uuid", faceUuid);
              await fetch(url.toString(), {
                method: "DELETE",
                headers: { "x-api-key": apiKey },
                signal: AbortSignal.timeout(10000),
              });
            } catch (err: any) {
              console.warn(`Failed to delete image ${faceUuid} from PRM Compute service:`, err.message);
            }
          }
        }

        res.json({ success: true, deletedCount: idsToDelete.length, facesDeletedCount: faceIdsToDelete.length });
      } catch (error) {
        console.error("Error deleting photo:", error);
        res.status(500).json({ error: "Failed to delete photo" });
      }
    });

    app.post("/api/photos/backfill", async (req, res) => {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      try {
        const allUrls = await storage.getAllImageUrls();
        let inserted = 0;
        let skipped = 0;
  
        // Derive a sensible prmLocation from the table/column context
        const derivePrmLocation = (table: string, column: string, id: string): string => {
          const tableMap: Record<string, string> = {
            people: "profile_image",
            notes: "note",
            interactions: "interaction",
            groups: "group_image",
            social_profile_versions: "social_profile_image",
          };
          const prefix = tableMap[table] || table;
          return `${prefix}:${id}`;
        };
  
        for (const entry of allUrls) {
          const existing = await storage.getPhotoByLocation(entry.url);
          if (existing) {
            skipped++;
            continue;
          }
          await storage.insertPhoto({
            location: entry.url,
            prmLocation: derivePrmLocation(entry.table, entry.column, entry.id),
            isSubImage: false,
          });
          inserted++;
        }
  
        res.json({ inserted, skipped, total: allUrls.length });
      } catch (error) {
        console.error("Error backfilling photos:", error);
        res.status(500).json({ error: "Failed to backfill photos" });
      }
    });
  
    app.post("/api/image-storage/delete-instagram-urls", requireAuth, async (req, res) => {
      try {
        const result = await storage.deleteInstagramImageUrls();
        const vectorIds = result.deletedPhotos?.map((p) => p.vectorId).filter(Boolean) as string[];
        if (vectorIds?.length) {
          void deleteEntityVector("image", vectorIds);
        }
        res.json(result);
      } catch (error) {
        console.error("Error deleting Instagram image URLs:", error);
        res.status(500).json({ error: "Failed to delete Instagram image URLs" });
      }
    });

    app.post("/api/image-storage/delete-orphans", requireAuth, async (req, res) => {
      try {
        const result = await storage.deleteOrphanPhotos();
        const vectorIds = result.deletedPhotos?.map((p) => p.vectorId).filter(Boolean) as string[];
        if (vectorIds?.length) {
          void deleteEntityVector("image", vectorIds);
        }
        res.json(result);
      } catch (error) {
        console.error("Error deleting orphan photos:", error);
        res.status(500).json({ error: "Failed to delete orphan photos" });
      }
    });
  
    // ========================
    // V1 API Endpoints
    // ========================
  
    // --- Upgrade #9: Health Check with Service Details ---
    app.get("/api/v1/ping", (_req, res) => {
      res.json({
        status: "ok",
        version: "1.4.0",
        features: [
          "social-account-search",
          "bulk-lookup",
          "sse-events",
          "rate-limiting",
          "etag-caching",
          "structured-errors",
          "compression",
        ],
        timestamp: new Date().toISOString(),
      });
    });
  
    // --- Upgrade #1: Social Account Search Endpoint ---
    app.post("/api/v1/social-accounts/search", async (req, res) => {
      try {
        const { username, platform } = req.body;
        const page = Math.max(1, parseInt(req.body.page as string) || parseInt(req.query.page as string) || 1);
        const perPage = Math.min(100, Math.max(1, parseInt(req.body.per_page as string) || parseInt(req.query.per_page as string) || 20));
  
        if (!username || typeof username !== "string") {
          return sendApiError(res, 400, ErrorCodes.VALIDATION_ERROR, "The 'username' field is required and must be a string.", {}, (req as any).requestId);
        }
  
        const { results, total } = await storage.searchSocialAccountsByUsername({
          username: username.trim(),
          platform: platform ? String(platform).trim() : undefined,
          page,
          perPage,
        });
  
        res.json({
          results,
          total,
          page,
          per_page: perPage,
        });
      } catch (error) {
        console.error("Error searching social accounts:", error);
        sendApiError(res, 500, ErrorCodes.INTERNAL_ERROR, "Failed to search social accounts.", {}, (req as any).requestId);
      }
    });
  
    // --- Upgrade #5: Bulk Social Account Lookup Endpoint ---
    app.post("/api/v1/social-accounts/bulk", async (req, res) => {
      try {
        const { usernames } = req.body;
  
        if (!Array.isArray(usernames)) {
          return sendApiError(res, 400, ErrorCodes.VALIDATION_ERROR, "The 'usernames' field must be an array of {username, platform} objects.", {}, (req as any).requestId);
        }
  
        if (usernames.length > 50) {
          return sendApiError(res, 400, ErrorCodes.BULK_LIMIT_EXCEEDED, "Maximum 50 lookups per request.", { limit: 50, received: usernames.length }, (req as any).requestId);
        }
  
        // Validate each entry
        for (const entry of usernames) {
          if (!entry.username || typeof entry.username !== "string" || !entry.platform || typeof entry.platform !== "string") {
            return sendApiError(res, 400, ErrorCodes.VALIDATION_ERROR, "Each entry must have 'username' (string) and 'platform' (string) fields.", {}, (req as any).requestId);
          }
        }
  
        const result = await storage.bulkLookupSocialAccounts(usernames);
        res.json(result);
      } catch (error) {
        console.error("Error in bulk social account lookup:", error);
        sendApiError(res, 500, ErrorCodes.INTERNAL_ERROR, "Failed to perform bulk lookup.", {}, (req as any).requestId);
      }
    });
  
    // --- Upgrade #6: PATCH for Partial Social Account Updates (v1 route) ---
    app.patch("/api/v1/social-accounts/:id", async (req, res) => {
      try {
        const id = req.params.id;
        const body = req.body;
  
        // Check account exists
        const existing = await storage.getSocialAccountById(id);
        if (!existing) {
          return sendApiError(res, 404, ErrorCodes.SOCIAL_ACCOUNT_NOT_FOUND, `No social account found with ID '${id}'.`, {}, (req as any).requestId);
        }
  
        // Update registry fields
        const registryFields: Record<string, any> = {};
        if (body.username !== undefined) registryFields.username = body.username;
        if (body.ownerUuid !== undefined) registryFields.ownerUuid = body.ownerUuid;
        if (body.typeId !== undefined) registryFields.typeId = body.typeId;
        if (body.internalAccountCreationType !== undefined) registryFields.internalAccountCreationType = body.internalAccountCreationType;
        if (body.lastScrapedAt !== undefined) registryFields.lastScrapedAt = body.lastScrapedAt;
        // Profile fields live on the account row now, so they go in the same update.
        if (body.nickname !== undefined) registryFields.nickname = body.nickname;
        if (body.accountUrl !== undefined) {
          if (body.accountUrl !== null && (typeof body.accountUrl !== "string" || !isSafeHttpUrl(body.accountUrl))) {
            return sendApiError(res, 400, ErrorCodes.VALIDATION_ERROR, "accountUrl must use http: or https: scheme", {}, (req as any).requestId);
          }
          registryFields.accountUrl = body.accountUrl === null ? null : (body.accountUrl.trim() || null);
        }
        if (body.bio !== undefined) registryFields.bio = body.bio;
        // A hand-picked picture goes through the same tiering as a scraped one.
        const changes: Parameters<typeof recordAccountProfileChanges>[1] = registryFields;
        if (body.imageUrl === null) {
          registryFields.imageUrl = null;
          registryFields.isHqImage = false;
          changes.image = null;
        } else if (typeof body.imageUrl === "string" && body.imageUrl !== existing.imageUrl) {
          const image = await ingestManualProfileImage(id, existing, body.imageUrl);
          if (image) {
            registryFields.imageUrl = image.imageUrl;
            registryFields.isHqImage = image.isHqImage;
            changes.image = image;
          }
        }

        if (Object.keys(registryFields).length > 0) {
          const edit = await pushAccountEdit({
            id,
            existing,
            fields: registryFields,
            image: changes.image,
            expectedHeadHash: body.expectedHeadHash,
          });
          if (edit.kind === "conflict") {
            return res.status(409).json({ code: "centrifuge_conflict", error: "This account changed on Centrifuge", head: edit.head });
          }
          if (edit.kind === "unreachable") {
            return res.status(503).json({ code: "centrifuge_unreachable", error: edit.message });
          }
          if (edit.kind === "failed") {
            return res.status(502).json({ code: "centrifuge_rejected", error: "Centrifuge rejected the edit", result: edit.result });
          }
          await storage.updateSocialAccount(id, registryFields);
          await recordAccountProfileChanges(id, changes, existing, "manual", { skipCommit: edit.kind === "pushed" });
        }

        // Broadcast SSE event
        sseManager.broadcast("social_account.updated", { id });
  
        const account = await storage.getSocialAccountById(id);
        res.json(account);
      } catch (error) {
        console.error("Error updating social account:", error);
        sendApiError(res, 500, ErrorCodes.INTERNAL_ERROR, "Failed to update social account.", {}, (req as any).requestId);
      }
    });
  
    // --- Upgrade #2: Pagination on list endpoints (v1 url-list) ---
    app.get("/api/v1/url-list", async (req, res) => {
      try {
        const page = Math.max(1, parseInt(req.query.page as string) || 1);
        const perPage = Math.min(100, Math.max(1, parseInt(req.query.per_page as string) || 20));
        const offset = (page - 1) * perPage;
        const searchQuery = req.query.search as string | undefined;
        const typeId = req.query.typeId as string | undefined;
  
        const [accounts, total] = await Promise.all([
          storage.getSocialAccountsPaginated({
            offset,
            limit: perPage,
            searchQuery: searchQuery || undefined,
            typeId: typeId || undefined,
          }),
          storage.getSocialAccountsCount(searchQuery || undefined, typeId || undefined),
        ]);
  
        res.json({
          results: accounts,
          total,
          page,
          per_page: perPage,
        });
      } catch (error) {
        console.error("Error fetching v1 url-list:", error);
        sendApiError(res, 500, ErrorCodes.INTERNAL_ERROR, "Failed to fetch URL list.", {}, (req as any).requestId);
      }
    });

    // ========================
    // New Social Accounts & Posts Endpoints
    // ========================

    // Add follower
    app.post("/api/social-accounts/:id/followers", async (req, res) => {
      try {
        const { id } = req.params;
        const { followerId } = req.body;
        if (!followerId) {
          return res.status(400).json({ error: "followerId is required" });
        }

        const account = await storage.getSocialAccountById(id);
        const followerAccount = await storage.getSocialAccountById(followerId);
        if (!account || !followerAccount) {
          return res.status(404).json({ error: "One or both social accounts not found" });
        }

        const added = await storage.addFollows([{ followerId, followedId: id, source: "manual" }]);

        if (added > 0) {
          const batchId = crypto.randomUUID();
          const changes = [
            { socialAccountId: id, changeType: 'follow', direction: 'follower', targetAccountId: followerId, batchId },
            { socialAccountId: followerId, changeType: 'follow', direction: 'following', targetAccountId: id, batchId }
          ];
          await storage.recordNetworkChanges(changes);
        }

        const updatedTargetState = await storage.getNetworkState(id);
        res.json({ success: true, networkState: updatedTargetState });
      } catch (error) {
        console.error("Error adding follower:", error);
        res.status(500).json({ error: "Failed to add follower" });
      }
    });

    // Remove follower
    app.delete("/api/social-accounts/:id/followers/:fId", async (req, res) => {
      try {
        const { id, fId } = req.params;
        const account = await storage.getSocialAccountById(id);
        const followerAccount = await storage.getSocialAccountById(fId);
        if (!account || !followerAccount) {
          return res.status(404).json({ error: "One or both social accounts not found" });
        }

        const removed = await storage.removeFollow(fId, id);
        if (!removed) {
          return res.status(400).json({ error: "Follower relationship does not exist" });
        }

        const batchId = crypto.randomUUID();
        const changes = [
          { socialAccountId: id, changeType: 'unfollow', direction: 'follower', targetAccountId: fId, batchId },
          { socialAccountId: fId, changeType: 'unfollow', direction: 'following', targetAccountId: id, batchId }
        ];
        await storage.recordNetworkChanges(changes);

        const updatedTargetState = await storage.getNetworkState(id);
        res.json({ success: true, networkState: updatedTargetState });
      } catch (error) {
        console.error("Error removing follower:", error);
        res.status(500).json({ error: "Failed to remove follower" });
      }
    });

    // Add following
    app.post("/api/social-accounts/:id/following", async (req, res) => {
      try {
        const { id } = req.params;
        const { followingId } = req.body;
        if (!followingId) {
          return res.status(400).json({ error: "followingId is required" });
        }

        const account = await storage.getSocialAccountById(id);
        const followingAccount = await storage.getSocialAccountById(followingId);
        if (!account || !followingAccount) {
          return res.status(404).json({ error: "One or both social accounts not found" });
        }

        const added = await storage.addFollows([{ followerId: id, followedId: followingId, source: "manual" }]);

        if (added > 0) {
          const batchId = crypto.randomUUID();
          const changes = [
            { socialAccountId: id, changeType: 'follow', direction: 'following', targetAccountId: followingId, batchId },
            { socialAccountId: followingId, changeType: 'follow', direction: 'follower', targetAccountId: id, batchId }
          ];
          await storage.recordNetworkChanges(changes);
        }

        const updatedTargetState = await storage.getNetworkState(id);
        res.json({ success: true, networkState: updatedTargetState });
      } catch (error) {
        console.error("Error adding following:", error);
        res.status(500).json({ error: "Failed to add following" });
      }
    });

    // Remove following
    app.delete("/api/social-accounts/:id/following/:fId", async (req, res) => {
      try {
        const { id, fId } = req.params;
        const account = await storage.getSocialAccountById(id);
        const followingAccount = await storage.getSocialAccountById(fId);
        if (!account || !followingAccount) {
          return res.status(404).json({ error: "One or both social accounts not found" });
        }

        const removed = await storage.removeFollow(id, fId);
        if (!removed) {
          return res.status(400).json({ error: "Following relationship does not exist" });
        }

        const batchId = crypto.randomUUID();
        const changes = [
          { socialAccountId: id, changeType: 'unfollow', direction: 'following', targetAccountId: fId, batchId },
          { socialAccountId: fId, changeType: 'unfollow', direction: 'follower', targetAccountId: id, batchId }
        ];
        await storage.recordNetworkChanges(changes);

        const updatedTargetState = await storage.getNetworkState(id);
        res.json({ success: true, networkState: updatedTargetState });
      } catch (error) {
        console.error("Error removing following:", error);
        res.status(500).json({ error: "Failed to remove following" });
      }
    });

    // Get social account directly by platform and username
    app.get("/api/social-accounts/platform/:platform/username/:username", async (req, res) => {
      try {
        const { platform, username } = req.params;
        const normalizedUsername = username.trim().toLowerCase();
        
        const type = await storage.getSocialAccountTypeByName(platform);
        if (!type) {
          return res.status(404).json({ error: `Platform '${platform}' not found` });
        }

        const [account] = await db
          .select()
          .from(socialAccounts)
          .where(
            and(
              eq(sql`LOWER(${socialAccounts.username})`, normalizedUsername),
              eq(socialAccounts.typeId, type.id)
            )
          )
          .limit(1);

        if (!account) {
          return res.status(404).json({ error: `Social account not found with username '${username}' on platform '${platform}'` });
        }

        const enriched = await storage.getSocialAccountById(account.id);
        res.json(enriched);
      } catch (error) {
        console.error("Error fetching social account by username:", error);
        res.status(500).json({ error: "Failed to fetch social account" });
      }
    });

    // Get all network changes (paginated)
    app.get("/api/social-accounts/network-changes", async (req, res) => {
      try {
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 30));
        const offset = Math.max(0, parseInt(req.query.offset as string) || 0);
        
        const rows = await db
          .select()
          .from(socialNetworkChanges)
          .orderBy(desc(socialNetworkChanges.detectedAt))
          .limit(limit)
          .offset(offset);

        res.json(rows);
      } catch (error) {
        console.error("Error fetching network changes:", error);
        res.status(500).json({ error: "Failed to fetch network changes" });
      }
    });


    // List all posts paginated (offset / limit)
    app.get("/api/social-account-posts", async (req, res) => {
      try {
        if (!req.isAuthenticated()) return res.status(401).json({ error: "Not authenticated" });
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 30));
        const offset = Math.max(0, parseInt(req.query.offset as string) || 0);
        const postType = req.query.postType as string | undefined;
        const socialAccountId = req.query.socialAccountId as string | undefined;

        const conditions = [eq(socialAccountPosts.isDeleted, false)];
        // postType may be a comma list, e.g. "post,video,carousel" for every feed post
        if (postType) conditions.push(inArray(socialAccountPosts.postType, postType.split(",")));
        if (socialAccountId) conditions.push(postedBy(socialAccountId));

        // withAccount=true attaches the poster's username and avatar for feed-style cards
        if (req.query.withAccount === "true") {
          const rows = await db
            .select({ post: socialAccountPosts, username: socialAccounts.username, accountImageUrl: socialAccounts.imageUrl })
            .from(socialAccountPosts)
            .innerJoin(socialAccounts, eq(socialAccounts.id, socialAccountPosts.socialAccountId))
            .where(and(...conditions))
            .orderBy(sql`${socialAccountPosts.postedAt} desc nulls last`)
            .limit(limit)
            .offset(offset);
          return res.json(rows.map(r => ({ ...r.post, username: r.username, accountImageUrl: r.accountImageUrl })));
        }

        const rows = await db
          .select()
          .from(socialAccountPosts)
          .where(and(...conditions))
          .orderBy(desc(socialAccountPosts.postedAt))
          .limit(limit)
          .offset(offset);

        res.json(rows);
      } catch (error) {
        console.error("Error fetching posts:", error);
        res.status(500).json({ error: "Failed to fetch posts" });
      }
    });

    // List all posts paginated (V1 structure: page / per_page with totals)
    app.get("/api/v1/posts", async (req, res) => {
      try {
        if (!req.isAuthenticated()) return res.status(401).json({ error: "Not authenticated" });
        const page = Math.max(1, parseInt(req.query.page as string) || 1);
        const perPage = Math.min(100, Math.max(1, parseInt(req.query.per_page as string) || 20));
        const offset = (page - 1) * perPage;
        const postType = req.query.postType as string | undefined;
        const socialAccountId = req.query.socialAccountId as string | undefined;

        const conditions = [eq(socialAccountPosts.isDeleted, false)];
        if (postType) conditions.push(eq(socialAccountPosts.postType, postType));
        if (socialAccountId) conditions.push(postedBy(socialAccountId));

        const totalRows = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(socialAccountPosts)
          .where(and(...conditions));
        const total = totalRows[0]?.count || 0;

        const rows = await db
          .select()
          .from(socialAccountPosts)
          .where(and(...conditions))
          .orderBy(desc(socialAccountPosts.postedAt))
          .limit(perPage)
          .offset(offset);

        res.json({
          results: rows,
          total,
          page,
          per_page: perPage,
        });
      } catch (error) {
        console.error("Error fetching v1 posts:", error);
        res.status(500).json({ error: "Failed to fetch posts" });
      }
    });

    // Bulk delete posts
    app.delete("/api/social-account-posts", async (req, res) => {
      try {
        if (!req.isAuthenticated()) return res.status(401).json({ error: "Not authenticated" });
        const { ids } = req.body;
        if (!Array.isArray(ids)) {
          return res.status(400).json({ error: "ids must be an array" });
        }
        if (ids.length === 0) {
          return res.json({ success: true, deletedCount: 0 });
        }
        await db
          .update(socialAccountPosts)
          .set({ isDeleted: true })
          .where(inArray(socialAccountPosts.id, ids));

        res.json({ success: true, deletedCount: ids.length });
      } catch (error) {
        console.error("Error bulk deleting posts:", error);
        res.status(500).json({ error: "Failed to delete posts" });
      }
    });

}

/** Stable ids for Instagram media: `instagram:post:<pk>` / `instagram:story:<pk>` → uuid, so a re-import is a no-op. */
export function generateDeterministicUuid(input: string): string {
  const hash = crypto.createHash("sha256").update(input).digest("hex");
  return [
    hash.substring(0, 8),
    hash.substring(8, 12),
    "5" + hash.substring(13, 16),
    "a" + hash.substring(17, 20),
    hash.substring(20, 32)
  ].join("-");
}


