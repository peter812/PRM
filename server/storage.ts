// Storage layer for People Management CRM using external PostgreSQL database
import { visibleAccount } from "./centrifuge/visible";
import { onLocalAccountsDeleted } from "./centrifuge/blocklist";
import {
  people,
  notes,
  conversations,
  messages,
  messageRecipients,
  conversationParticipants,
  type Conversation,
  type InsertConversation,
  type Message,
  type InsertMessage,
  type MessageRecipient,
  type InsertMessageRecipient,
  type ConversationParticipant,
  type InsertConversationParticipant,
  interactions,
  interactionTypes,
  relationships,
  relationshipTypes,
  users,
  groups,
  truePersonSearch,
  subGroups,
  groupNotes,
  apiKeys,
  ssoConfig,
  socialAccounts,
  socialAccountDailyStats,
  type SocialAccountDailyStat,
  socialAccountTypes,
  socialFollows,
  socialNetworkChanges,
  socialAccountPosts,
  summaryJobs,
  socialProfileVersions,
  socialPostComments,
  photos,
  faces,
  imageQuestions,
  appSettings,
  imageTaskGroups,
  imageTasks,
  type ImageTaskGroup,
  type InsertImageTaskGroup,
  dailyNotes,
  dailyNoteEvents,
  dailyNoteInvolvedParties,
  aiChats,
  dailyNoteAuditLogs,
  pendingSocialAccountImports,
  type PendingSocialAccountImport,
  type InsertPendingSocialAccountImport,
  insights,
  osintScans,
  type Insight,
  type InsertInsight,
  type OsintScan,
  type DailyNote,
  type InsertDailyNote,
  type DailyNoteEvent,
  type InsertDailyNoteEvent,
  type DailyNoteInvolvedParty,
  type InsertDailyNoteInvolvedParty,
  type DailyNoteInvolvedPartyWithLabel,
  type DailyNoteAuditLog,
  type DailyNoteWithDetails,
  type ImageTask,
  type InsertImageTask,
  schooling,
  type Schooling,
  type InsertSchooling,
  type Person,
  type InsertPerson,
  type Note,
  type InsertNote,
  type Interaction,
  type InsertInteraction,
  type InteractionType,
  type InsertInteractionType,
  type Relationship,
  type InsertRelationship,
  type RelationshipType,
  type InsertRelationshipType,
  type PersonWithRelations,
  type RelationshipWithPerson,
  type User,
  type InsertUser,
  type Group,
  type InsertGroup,
  type SubGroup,
  type InsertSubGroup,
  type GroupNote,
  type InsertGroupNote,
  type GroupWithNotes,
  type ApiKey,
  type InsertApiKey,
  type SsoConfig,
  type InsertSsoConfig,
  type SocialAccount,
  type InsertSocialAccount,
  type SocialAccountType,
  type InsertSocialAccountType,
  type SocialNetworkState,
  type SocialFollow,
  type InsertSocialFollow,
  type SocialNetworkChange,
  type InsertSocialNetworkChange,
  socialAccountHistory,
  centrifugeInstances,
  type SocialAccountHistoryKind,
  type SocialAccountHistoryEntry,
  type SocialAccountHistoryDetail,
  type SocialAccountHistorySummary,
  type SocialAccountHistoryDelta,
  type HistoryAccountRef,
  type HistoryPostRef,
  type SocialAccountWithCurrentProfile,
  type SocialAccountPost,
  type InsertSocialAccountPost,
  type SocialPostComment,
  type SocialPostCommentWithAccount,
  INSTAGRAM_TYPE_ID,
  tasks,
  type Task,
  type InsertTask,
  extensionSessions,
  type ExtensionSession,
  type InsertExtensionSession,
  extensionAuthCodes,
  type ExtensionAuthCode,
  type InsertExtensionAuthCode,
  type FlowItem,
  type FlowResponse,
  type MegaSearchResult,
  type UuidLookupResult,
  type SocialGraphSettings,
  type SocialGraphData,
  type SocialGraphNode,
  type SocialGraphLink,
  type PersonGraphData,
  type PersonGraphPerson,
  type Photo,
  type InsertPhoto,
  type AiChat,
  FAMILY_RELATIONSHIP_INVERSES,
  type FamilyRelationshipType,
  lineage,
  partnerships,
  type Lineage,
  type InsertLineage,
  type Partnership,
  type InsertPartnership,
  deriveLineageRole,
  type CollegeExperience,
  type AdditionalSchoolingExperience,
  cleanPhoneNumberForStorage,
  formatPhoneNumberForDisplay,
} from "@shared/schema";
import type { ConnectionPair } from "./connection-strength";
import { computeFamilyLabels, FAMILY_LABEL_DEPTH } from "./family-relations-helper";
import { db, pool } from "./db";
import { legacyHqImageUrls } from "./db-init";
import { eq, ne, or, and, ilike, like, sql, inArray, notInArray, arrayContains, asc, desc, lt, isNotNull, gte, isNull, getTableColumns, type SQL } from "drizzle-orm";
import session from "express-session";
import connectPg from "connect-pg-simple";
import { deleteImageFromPrmS3, deleteMediaFromPrmS3, isPrmS3ImageUrl, deletePrmS3ObjectKey, normalizePrmS3Key } from "./prm-s3";
import { syncEntityInBackground, deleteEntityVector, removeAccountPostVectorsInBackground } from "./vector-universal";
import { scheduleRechunk, removeConversationVectorsInBackground } from "./message-chunks";
import { sseManager } from "./middleware/sse";
import { afterAccountInsert } from "./centrifuge/writers";
import { centrifugeEnabled } from "./centrifuge/config";
import { enqueuePostChanges, loadPostState } from "./centrifuge/post-commits";
import { escapeLike, searchInstagramNotes } from "./search";

const ME_PERSON_ID_KEY = "me_person_id";

const PostgresSessionStore = connectPg(session);

// Simple TTL-based cache for static data
class TTLCache<T> {
  private cache: Map<string, { data: T; expiry: number }> = new Map();
  private ttlMs: number;

  constructor(ttlSeconds: number = 300) {
    this.ttlMs = ttlSeconds * 1000;
  }

  get(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiry) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.data;
  }

  set(key: string, data: T): void {
    this.cache.set(key, { data, expiry: Date.now() + this.ttlMs });
  }

  invalidate(key: string): void {
    this.cache.delete(key);
  }

  clear(): void {
    this.cache.clear();
  }
}

// Cache instances for static data (5 minute TTL)
const relationshipTypesCache = new TTLCache<RelationshipType[]>(300);
const interactionTypesCache = new TTLCache<InteractionType[]>(300);
const socialAccountTypesCache = new TTLCache<SocialAccountType[]>(300);

// Cache instances for users (60 second TTL to slash per-request DB hits)
const userCache = new TTLCache<User>(60);
const userByUsernameCache = new TTLCache<User>(60);

// ME user's family labels for the People list (personId -> label), keyed by ME id.
// Cleared on lineage/partnership writes made through storage; the short TTL
// covers imports/restores that write those tables directly.
const meFamilyLabelsCache = new TTLCache<Map<string, string>>(30);

// ME user's linked social account UUIDs, keyed by ME id. Avoids running the
// 8-query getPersonById() hydration on every social-account list / following-ids call.
const meSocialAccountIdsCache = new TTLCache<string[]>(30);

// Family tree types
export interface MissingLink {
  personId: string;
  missingRole: string;
  context: string;
  relatedPersonId: string;
}

export interface FamilyTreePersonEntry {
  id: string;
  firstName: string;
  lastName: string;
  avatarUrl: string | null;
  depth: number;
  sex: string;
}

export interface FamilyTreeResult {
  people: FamilyTreePersonEntry[];
  relationships: Array<{
    id: string;
    fromPersonId: string;
    toPersonId: string;
    familyRelationshipType: string;
  }>;
  missingLinks: MissingLink[];
}

export interface SuggestedFamilyConnection {
  personId: string;
  firstName: string;
  lastName: string;
  suggestedRelationship: string;
  confidence: "high" | "medium" | "low";
  reason: string;
}

export type ConversationWithParticipants = Conversation & {
  participants: (ConversationParticipant & { person?: Person; socialAccount?: SocialAccount })[];
  lastMessage?: Message;
  messageCount: number;
};

export type MessageWithRecipients = Message & {
  senderPerson?: Person;
  senderSocialAccount?: SocialAccount;
  recipients: (MessageRecipient & { person?: Person; socialAccount?: SocialAccount })[];
  /** Serving URL per imageUuids entry, so the client needn't fetch /api/photos/:id each */
  imageLocations?: Record<string, string>;
};

export interface IStorage {
  getAppSetting(key: string): Promise<string | null>;
  setAppSetting(key: string, value: string): Promise<void>;

  // Graph operations
  getGraphData(): Promise<{
    people: Array<{ id: string; firstName: string; lastName: string; company: string | null; imageUrl: string | null; socialAccountUuids: string[] }>;
    relationships: Array<{ id: string; fromPersonId: string; toPersonId: string; typeColor: string | null }>;
    groups: Array<{ id: string; name: string; color: string; members: string[] }>;
  }>;
  getPersonGraph(): Promise<PersonGraphData>;

  // People operations
  getAllPeople(searchQuery?: string): Promise<Person[]>;
  getAllPeopleWithRelationships(): Promise<Array<Person & { relationships: RelationshipWithPerson[] }>>;
  getPeoplePaginated(offset: number, limit: number, mePersonId?: string, sortBy?: string, includeTps?: boolean, starredOnly?: boolean, hasPhoneOnly?: boolean): Promise<Array<Person & { maxRelationshipValue: number | null; relationshipTypeName: string | null; relationshipTypeColor: string | null; groupCount: number; hasTps: boolean }>>;
  getPersonById(id: string): Promise<PersonWithRelations | undefined>;
  createPerson(person: InsertPerson): Promise<Person>;
  updatePerson(id: string, person: Partial<InsertPerson>): Promise<Person | undefined>;
  deletePerson(id: string): Promise<void>;
  deletePeopleCreatedSince(cutoff: Date): Promise<{ deleted: number }>;
  updateEloScores(winnerId: string, loserId: string): Promise<{ winner: Person; loser: Person }>;
  getRandomPeoplePair(): Promise<Person[]>;
  getRandomDescribablePerson(excludeIds: string[]): Promise<Person | undefined>;
  getRandomPersonWithoutPoliticalLeaning(excludeIds: string[]): Promise<{ person?: Person; remainingCount: number }>;

  // Schooling operations
  getSchoolingByPersonId(personId: string): Promise<Schooling | undefined>;
  upsertSchooling(schooling: InsertSchooling): Promise<Schooling>;

  // Note operations
  createNote(note: InsertNote): Promise<Note>;
  deleteNote(id: string): Promise<void>;

  // Interaction operations
  createInteraction(interaction: InsertInteraction): Promise<Interaction>;
  updateInteraction(id: string, interaction: Partial<InsertInteraction>): Promise<Interaction | undefined>;
  deleteInteraction(id: string): Promise<void>;

  // Relationship operations
  createRelationship(relationship: InsertRelationship): Promise<Relationship>;
  updateRelationship(id: string, relationship: Partial<InsertRelationship>): Promise<Relationship | undefined>;
  deleteRelationship(id: string): Promise<void>;

  // Family tree operations
  getRelationshipById(id: string): Promise<Relationship | undefined>;
  getFamilyRelationshipsForPerson(personId: string): Promise<Relationship[]>;
  findFamilyRelationship(fromPersonId: string, toPersonId: string): Promise<Relationship | undefined>;
  getFamilyTree(personId: string, maxDepth: number): Promise<FamilyTreeResult>;
  detectMissingFamilyLinks(personIds: string[], rels: Array<{ fromPersonId: string; toPersonId: string; familyRelationshipType: string | null }>, rootPersonId?: string): MissingLink[];
  getPeopleByLastName(lastName: string): Promise<Person[]>;
  getSuggestedFamilyConnections(personId: string): Promise<SuggestedFamilyConnection[]>;
  deleteAllFamilyRelationships(): Promise<number>;

  // Lineage operations
  createLineage(data: InsertLineage): Promise<Lineage>;
  deleteLineage(id: string): Promise<void>;
  updateLineage(id: string, data: Partial<InsertLineage>): Promise<Lineage | undefined>;
  getLineageForPerson(personId: string): Promise<Lineage[]>;
  getAllLineage(): Promise<Lineage[]>;

  // Partnership operations
  createPartnership(data: InsertPartnership): Promise<Partnership>;
  deletePartnership(id: string): Promise<void>;
  updatePartnership(id: string, data: Partial<InsertPartnership>): Promise<Partnership | undefined>;
  getPartnershipsForPerson(personId: string): Promise<Partnership[]>;
  getAllPartnerships(): Promise<Partnership[]>;

  // Relationship type operations
  getAllRelationshipTypes(): Promise<RelationshipType[]>;
  getRelationshipTypeById(id: string): Promise<RelationshipType | undefined>;
  createRelationshipType(relationshipType: InsertRelationshipType): Promise<RelationshipType>;
  updateRelationshipType(id: string, relationshipType: Partial<InsertRelationshipType>): Promise<RelationshipType | undefined>;
  deleteRelationshipType(id: string): Promise<void>;

  // Interaction type operations
  getAllInteractionTypes(): Promise<InteractionType[]>;
  getInteractionTypeById(id: string): Promise<InteractionType | undefined>;
  createInteractionType(interactionType: InsertInteractionType): Promise<InteractionType>;
  updateInteractionType(id: string, interactionType: Partial<InsertInteractionType>): Promise<InteractionType | undefined>;
  deleteInteractionType(id: string): Promise<void>;
  removeDuplicateRelationshipAndInteractionTypes(): Promise<{ deletedRelationshipTypes: number; deletedInteractionTypes: number }>;
  correctPhoneNumberSchema(): Promise<{ corrected: number }>;

  // User operations
  getUser(id: number): Promise<User | undefined>;
  getUserByUsername(username: string): Promise<User | undefined>;
  getAllUsers(): Promise<User[]>;
  createUser(user: InsertUser): Promise<User>;
  updateUser(id: number, user: Partial<InsertUser>): Promise<User | undefined>;
  deleteUser(id: number): Promise<void>;
  getUserCount(): Promise<number>;
  getMePersonId(): Promise<string | null>;
  setMePersonId(personId: string): Promise<void>;
  updateMePerson(person: Partial<InsertPerson>): Promise<void>;
  getMePerson(): Promise<PersonWithRelations | undefined>;
  getMeSocialAccountIds(): Promise<string[]>;
  getAllImageUrls(): Promise<Array<{ table: string; id: string; column: string; url: string }>>;
  /** newUrl null clears a dead reference; only the nullable image columns accept it. */
  updateImageUrl(table: string, id: string, column: string, oldUrl: string, newUrl: string | null): Promise<void>;

  // API Key operations
  getAllApiKeys(userId: number): Promise<ApiKey[]>;
  getApiKeyByKey(key: string): Promise<ApiKey | undefined>;
  createApiKey(apiKey: InsertApiKey): Promise<ApiKey>;
  deleteApiKey(id: string, userId: number): Promise<boolean>;
  updateApiKeyLastUsed(id: string): Promise<void>;

  // SSO Config operations
  getSsoConfig(userId: number): Promise<SsoConfig | undefined>;
  createSsoConfig(config: InsertSsoConfig): Promise<SsoConfig>;
  updateSsoConfig(userId: number, config: Partial<InsertSsoConfig>): Promise<SsoConfig | undefined>;
  deleteSsoConfig(userId: number): Promise<void>;
  getUserBySsoEmail(ssoEmail: string): Promise<User | undefined>;

  // Extension session operations
  getExtensionSessionByToken(tokenHash: string): Promise<ExtensionSession | undefined>;
  createExtensionSession(session: InsertExtensionSession): Promise<ExtensionSession>;
  deleteExtensionSession(id: string, userId: number): Promise<boolean>;
  updateExtensionSessionLastAccessed(id: string): Promise<void>;
  updateExtensionSessionToken(id: string, tokenHash: string): Promise<void>;

  // Extension auth code operations
  getExtensionAuthCode(userId: number): Promise<ExtensionAuthCode | undefined>;
  upsertExtensionAuthCode(code: InsertExtensionAuthCode): Promise<ExtensionAuthCode>;
  deleteExpiredExtensionAuthCodes(): Promise<void>;
  deleteExtensionAuthCodeByUserId(userId: number): Promise<void>;
  getExtensionAuthCodeByCode(code: string): Promise<ExtensionAuthCode | undefined>;
  getAllExtensionSessions(): Promise<ExtensionSession[]>;
  getExtensionSessionsByUserId(userId: number): Promise<ExtensionSession[]>;

  // Group operations
  getAllGroups(searchQuery?: string): Promise<Group[]>;
  getGroupById(id: string): Promise<any>;
  createGroup(group: InsertGroup): Promise<Group>;
  updateGroup(id: string, group: Partial<InsertGroup>): Promise<Group | undefined>;
  deleteGroup(id: string): Promise<void>;

  // Sub group operations
  getAllSubGroups(): Promise<SubGroup[]>;
  getSubGroupsByGroupId(groupId: string): Promise<SubGroup[]>;
  getSubGroupById(id: string): Promise<(SubGroup & { parentGroup?: Group; memberDetails?: Person[] }) | undefined>;
  createSubGroup(subGroup: InsertSubGroup): Promise<SubGroup>;
  updateSubGroup(id: string, subGroup: Partial<InsertSubGroup>): Promise<SubGroup | undefined>;
  deleteSubGroup(id: string): Promise<void>;
  getSubGroupsByPersonId(personId: string): Promise<SubGroup[]>;

  // Group note operations
  createGroupNote(note: InsertGroupNote): Promise<GroupNote>;
  deleteGroupNote(id: string): Promise<void>;

  // Social graph operations
  getSocialGraph(settings: SocialGraphSettings, connectionPairs?: ConnectionPair[]): Promise<SocialGraphData>;

  // Social account operations
  getAllSocialAccounts(searchQuery?: string, typeId?: string): Promise<SocialAccountWithCurrentProfile[]>;
  getSocialAccountsPaginated(options: {
    offset: number;
    limit: number;
    searchQuery?: string;
    typeId?: string;
    followsAccountIds?: string[];
    interestLevel?: string;
    starredOnly?: boolean;
    sortBy?: string;
  }): Promise<SocialAccountWithCurrentProfile[]>;
  getSocialAccountsCount(searchQuery?: string, typeId?: string): Promise<number>;
  getSocialAccountById(id: string): Promise<SocialAccountWithCurrentProfile | undefined>;
  getSocialAccountByUsername(username: string): Promise<SocialAccountWithCurrentProfile | undefined>;
  getSocialAccountsByUsernames(usernames: string[]): Promise<SocialAccountWithCurrentProfile[]>;
  getSocialAccountsByIds(ids: string[]): Promise<SocialAccountWithCurrentProfile[]>;
  getSocialAccountsByOwner(ownerUuid: string): Promise<SocialAccountWithCurrentProfile[]>;
  getSocialAccountsByGroup(groupId: string): Promise<SocialAccountWithCurrentProfile[]>;
  createSocialAccount(account: InsertSocialAccount): Promise<SocialAccountWithCurrentProfile>;
  updateSocialAccount(id: string, account: Partial<InsertSocialAccount>): Promise<SocialAccount | undefined>;
  deleteSocialAccount(id: string): Promise<void>;
  deleteAllSocialAccounts(options?: { deleteMedia?: boolean }): Promise<{
    deleted: number;
    deletedPosts?: number;
    deletedPhotos?: number;
    deletedFiles?: number;
  }>;
  removeDuplicateSocialAccounts(): Promise<number>;

  // V1 Social account search/bulk operations
  searchSocialAccountsByUsername(options: {
    username: string;
    platform?: string;
    page: number;
    perPage: number;
  }): Promise<{ results: SocialAccountWithCurrentProfile[]; total: number }>;
  bulkLookupSocialAccounts(
    lookups: Array<{ username: string; platform: string }>
  ): Promise<{ results: Record<string, SocialAccountWithCurrentProfile>; not_found: string[] }>;

  // Social profile version operations

  // Social follow operations (edge table; network state is derived)
  getNetworkState(socialAccountId: string): Promise<SocialNetworkState | null>;
  getFollowerIds(socialAccountId: string): Promise<string[]>;
  getFollowingIds(socialAccountId: string): Promise<string[]>;
  getFollowersPage(socialAccountId: string, offset: number, limit: number, search?: string): Promise<{ items: SocialAccountWithCurrentProfile[]; total: number }>;
  getFollowingPage(socialAccountId: string, offset: number, limit: number, search?: string): Promise<{ items: SocialAccountWithCurrentProfile[]; total: number }>;
  addFollows(edges: InsertSocialFollow[]): Promise<number>;
  removeFollow(followerId: string, followedId: string): Promise<boolean>;
  hasFollow(followerId: string, followedId: string): Promise<boolean>;
  getAllFollows(): Promise<SocialFollow[]>;

  // Social network change operations
  recordNetworkChanges(changes: InsertSocialNetworkChange[]): Promise<SocialNetworkChange[]>;
  getNetworkChanges(socialAccountId: string, limit?: number): Promise<SocialNetworkChange[]>;
  getAllNetworkChanges(): Promise<SocialNetworkChange[]>;

  // Social account history operations (the reverse-delta journal)
  getSocialAccountHistory(socialAccountId: string, options?: { kind?: SocialAccountHistoryKind; page?: number; limit?: number }): Promise<{ items: SocialAccountHistoryEntry[]; total: number; page: number; totalPages: number }>;
  getSocialAccountHistoryEntry(entryId: string, options?: { listLimit?: number; listOffset?: number }): Promise<SocialAccountHistoryDetail | undefined>;
  getSocialAccountHistorySummary(socialAccountId: string): Promise<SocialAccountHistorySummary>;
  getSocialAccountJoinedHistogram(): Promise<{ month: string; count: number }[]>;
  recordSocialAccountDailyStats(): Promise<void>;
  getSocialAccountDailyStats(days?: number): Promise<SocialAccountDailyStat[]>;

  // Social account type operations
  getAllSocialAccountTypes(): Promise<SocialAccountType[]>;
  getSocialAccountTypeById(id: string): Promise<SocialAccountType | undefined>;
  getSocialAccountTypeByName(name: string): Promise<SocialAccountType | undefined>;
  createSocialAccountType(type: InsertSocialAccountType): Promise<SocialAccountType>;
  createSocialAccountTypeWithId(type: InsertSocialAccountType & { id: string }): Promise<SocialAccountType>;
  updateSocialAccountType(id: string, type: Partial<InsertSocialAccountType>): Promise<SocialAccountType | undefined>;
  deleteSocialAccountType(id: string): Promise<void>;

  // Social account post operations
  getPostsBySocialAccountId(socialAccountId: string, includeDeleted?: boolean, postType?: string, limit?: number, cursorDate?: Date): Promise<SocialAccountPost[]>;
  getAllPosts(): Promise<SocialAccountPost[]>;
  getPostById(id: string): Promise<SocialAccountPost | undefined>;
  createPost(post: InsertSocialAccountPost): Promise<SocialAccountPost>;
  updatePost(id: string, post: Partial<InsertSocialAccountPost>): Promise<SocialAccountPost | undefined>;
  deletePost(id: string): Promise<void>;
  getCommentsByPostId(postId: string): Promise<SocialPostCommentWithAccount[]>;

  // Flow operations (unified timeline)
  getFlowData(personId: string, limit: number, cursor?: string): Promise<FlowResponse>;
  
  // Mega search operations
  megaSearch(query: string, options: {
    includePeople?: boolean;
    includeGroups?: boolean;
    includeInteractions?: boolean;
    includeNotes?: boolean;
    includeSocialProfiles?: boolean;
    includeInstagramNotes?: boolean;
    includeDailyNotes?: boolean;
    includeChats?: boolean;
  }): Promise<MegaSearchResult>;
  
  // Task operations
  createTask(task: InsertTask): Promise<Task>;
  getNextPendingTask(): Promise<Task | undefined>;
  claimNextPendingTask(): Promise<Task | undefined>;
  updateTaskStatus(id: string, status: string, result?: string): Promise<Task | undefined>;
  updateTaskProgress(id: string, progress: number, message?: string): Promise<void>;
  getCurrentTasks(recentWindowSeconds?: number): Promise<Task[]>;
  getTasksByStatus(status: string): Promise<Task[]>;
  getAllTasks(limit?: number): Promise<Task[]>;
  getTaskById(id: string): Promise<Task | undefined>;
  getLatestTaskByType(type: string): Promise<Task | undefined>;
  deleteAllTasks(): Promise<void>;

  // Photo operations
  insertPhoto(photo: InsertPhoto): Promise<Photo>;
  getPhotoById(id: string): Promise<Photo | undefined>;
  getPhotoByLocation(location: string): Promise<Photo | undefined>;
  listPhotos(options?: { prmLocationPrefix?: string; limit?: number; offset?: number; excludeSubImages?: boolean }): Promise<{ items: Photo[]; total: number }>;
  updatePhotoLocation(oldLocation: string, newLocation: string): Promise<void>;
  updatePhotoMeta(id: string, data: Partial<Pick<Photo, 'fileHash' | 'widthPx' | 'heightPx' | 'metadata' | 'imageDescription' | 'imageDescriptionAt' | 'faceUuids' | 'faceIdAt' | 'processedAt'>>): Promise<void>;
  getPhotoByHash(fileHash: string): Promise<Photo | undefined>;
  getPhotoParent(subImageId: string): Promise<Photo | undefined>;
  deleteInstagramImageUrls(): Promise<{
    profileImagesCleared: number;
    postsCleared: number;
    photosDeleted: number;
    deletedPhotos?: { id: string; vectorId: string | null }[];
  }>;
  deleteOrphanPhotos(): Promise<{
    photosDeleted: number;
    filesDeleted: number;
    deletedPhotos?: { id: string; location: string; vectorId: string | null }[];
  }>;
  clearFaceData(): Promise<{
    facesDeleted: number;
    imageQuestionsDeleted: number;
    faceTasksDeleted: number;
    photosCleared: number;
    peopleCleared: number;
    postsCleared: number;
  }>;
  resetImagePipeline(): Promise<{
    photosDeleted: number;
    filesDeleted: number;
    facesDeleted: number;
    imageTasksDeleted: number;
    imageQuestionsDeleted: number;
    peopleCleared: number;
    postsCleared: number;
  }>;

  createImageTaskGroup(group: InsertImageTaskGroup): Promise<ImageTaskGroup>;
  getImageTaskGroupById(id: string): Promise<(ImageTaskGroup & {
    counts?: { total: number; pending: number; in_progress: number; completed: number; failed: number; cancelled: number };
  }) | undefined>;
  listImageTaskGroups(options?: { kind?: string; status?: string; search?: string; limit?: number; offset?: number }): Promise<{
    items: (ImageTaskGroup & {
      counts: { total: number; pending: number; in_progress: number; completed: number; failed: number; cancelled: number };
    })[];
    total: number;
  }>;
  syncImageTaskGroupStatus(groupId: string): Promise<void>;
  cancelImageTaskGroup(id: string): Promise<number>;
  deleteImageTaskGroup(id: string): Promise<void>;

  // Image task operations
  createImageTask(task: InsertImageTask): Promise<ImageTask>;
  createImageTasksBatch(tasks: InsertImageTask[]): Promise<ImageTask[]>;
  getImageTaskById(id: string): Promise<ImageTask | undefined>;
  claimNextImageTask(filter: { types?: string[]; excludeTypes?: string[] }): Promise<ImageTask | undefined>;
  updateImageTaskStatus(id: string, status: string, result?: string): Promise<void>;
  updateImageTaskProgress(id: string, progress: number, message?: string): Promise<void>;
  getCurrentImageTasks(recentWindowSeconds?: number, limit?: number): Promise<ImageTask[]>;
  listImageTasks(options?: { type?: string; status?: string; parentTaskId?: string; imageTaskGroupId?: string; limit?: number; offset?: number }): Promise<{ items: ImageTask[]; total: number }>;
  cancelImageTask(id: string): Promise<void>;

  // Daily note operations
  listDailyNotes(): Promise<DailyNoteWithDetails[]>;
  getDailyNoteById(id: string): Promise<DailyNoteWithDetails | undefined>;
  getDailyNoteByDate(date: string): Promise<DailyNoteWithDetails | undefined>;
  createDailyNote(note: InsertDailyNote): Promise<DailyNoteWithDetails>;
  updateDailyNote(id: string, data: Partial<InsertDailyNote>): Promise<DailyNoteWithDetails | undefined>;
  deleteDailyNote(id: string): Promise<void>;
  replaceDailyNoteEvents(dailyNoteId: string, events: Array<{ text: string; position: number }>): Promise<DailyNoteEvent[]>;
  replaceDailyNoteParties(dailyNoteId: string, parties: Array<{ partyType: string; refId: string }>): Promise<DailyNoteInvolvedParty[]>;
  addDailyNoteAuditLog(dailyNoteId: string, action: string, pinUsed: boolean): Promise<DailyNoteAuditLog>;
  getDailyNoteAuditLogs(dailyNoteId: string): Promise<DailyNoteAuditLog[]>;

  // ── Conversations & Messages ──
  createConversation(data: InsertConversation): Promise<Conversation>;
  getConversation(id: string): Promise<Conversation | undefined>;
  getConversationsPaginated(offset: number, limit: number, filters?: {
    channelType?: string;
    personId?: string;
    socialAccountId?: string;
    search?: string;
  }): Promise<{ conversations: ConversationWithParticipants[]; total: number }>;
  updateConversation(id: string, data: Partial<InsertConversation>): Promise<Conversation>;
  deleteConversation(id: string): Promise<void>;
  deleteAllConversations(channelType?: string, options?: { deleteMedia?: boolean }): Promise<{ conversations: number; messages: number; deletedPhotos: number; deletedFiles: number }>;

  addConversationParticipant(data: InsertConversationParticipant): Promise<ConversationParticipant>;
  removeConversationParticipant(conversationId: string, personId: string): Promise<void>;
  getConversationParticipants(conversationId: string): Promise<ConversationParticipant[]>;

  createMessage(data: InsertMessage, recipients: Array<{ personId?: string | null; socialAccountId?: string | null; recipientType?: string }>): Promise<Message>;
  bulkCreateMessages(
    items: Array<{
      data: InsertMessage;
      recipients: Array<{ personId?: string | null; socialAccountId?: string | null; recipientType?: string }>;
    }>
  ): Promise<Message[]>;
  createMessagesBatch(conversationId: string, items: Array<{ data: InsertMessage; recipients: Array<{ personId?: string | null; socialAccountId?: string | null; recipientType?: string }> }>): Promise<Message[]>;
  getMessagesByConversation(conversationId: string, offset: number, limit: number, order?: "asc" | "desc"): Promise<{ messages: MessageWithRecipients[]; total: number }>;
  /** Phone conversations whose counterpart numbers include `address` (normalized) */
  getPhoneConversationsByAddress(address: string): Promise<Conversation[]>;
  /**
   * Attributes an unlinked phone number to a person everywhere it appears:
   * adds them as a participant and claims the number's messages. Returns how
   * many conversations were touched.
   */
  linkPhoneToPerson(address: string, personId: string): Promise<number>;
  deleteMessage(id: string): Promise<void>;
  updateMessage(id: string, data: Partial<InsertMessage>): Promise<Message>;
  /** Look up an imported conversation by its source-platform key stored in metadata */
  getConversationByMetadata(key: "igThreadId" | "smsThreadKey", value: string): Promise<Conversation | undefined>;
  getMessageExternalIds(conversationId: string): Promise<Set<string>>;
  /** externalId → message id, for imported messages that have no images or attachments yet */
  getMediaLessMessageIds(conversationId: string): Promise<Map<string, string>>;
  getPhotoByFileHash(fileHash: string): Promise<Photo | undefined>;

  getConversationsByPerson(personId: string, offset: number, limit: number): Promise<{ conversations: ConversationWithParticipants[]; total: number }>;
  getConversationsBySocialAccount(socialAccountId: string, offset: number, limit: number): Promise<{ conversations: ConversationWithParticipants[]; total: number }>;

  // Pending social account imports
  findDuplicatePendingSocialAccountImport(data: Partial<InsertPendingSocialAccountImport>): Promise<PendingSocialAccountImport | undefined>;
  createPendingSocialAccountImport(data: InsertPendingSocialAccountImport): Promise<PendingSocialAccountImport>;
  getPendingSocialAccountImports(options?: { page?: number; limit?: number; status?: "pending" | "imported" | "all"; search?: string }): Promise<{ items: Array<Omit<PendingSocialAccountImport, "accountFollowers" | "accountFollowing"> & { followersCount: number; followingCount: number; hasFollowersCsv: boolean; hasFollowingCsv: boolean }>; total: number; page: number; totalPages: number }>;
  getPendingSocialAccountImportById(id: string): Promise<PendingSocialAccountImport | undefined>;
  markPendingImportAsImported(id: string): Promise<PendingSocialAccountImport | undefined>;
  deletePendingSocialAccountImport(id: string): Promise<boolean>;
  deleteAllPendingSocialAccountImports(options?: PendingImportFilter): Promise<number>;

  // Insights
  createInsight(data: InsertInsight): Promise<Insight>;
  getInsightsForSocialAccount(socialAccountId: string): Promise<Insight[]>;
  getInsightsForPerson(personId: string): Promise<Insight[]>;
  deleteInsight(id: string): Promise<boolean>;

  // OSINT scan queue
  getMeOwnedSocialAccountIds(): Promise<string[]>;
  getSocialAccountIdsAtLevels(levels?: string[]): Promise<string[]>;
  enqueueOsintScans(targetIds: string[], tools: string[], skipIfScannedWithinDays: number): Promise<number>;
  createOsintScan(scan: Pick<OsintScan, "tool" | "target" | "targetType" | "options"> & Partial<Pick<OsintScan, "socialAccountId" | "personId">>): Promise<OsintScan | undefined>;
  getLatestOsintScans(owner: { socialAccountIds: string[] } | { personId: string }): Promise<Pick<OsintScan, "socialAccountId" | "target" | "targetType" | "tool" | "completedAt" | "result">[]>;
  getOsintScan(id: string): Promise<OsintScan | undefined>;
  resetRunningOsintScans(): Promise<void>;
  claimNextOsintScan(): Promise<OsintScan | undefined>;
  getRunningOsintScans(): Promise<OsintScan[]>;
  updateOsintScan(id: string, patch: Partial<Pick<OsintScan, "status" | "computeJobId" | "error" | "result" | "completedAt">>): Promise<boolean>;
  cancelOsintScan(id: string): Promise<OsintScan | undefined>;
  getOsintScans(status?: string): Promise<{ counts: Record<string, number>; rows: Omit<OsintScan, "result">[] }>;
  deleteOsintScans(status: string): Promise<number>;

  // Session store
  sessionStore: session.Store;
}

/**
 * Compare two pending import records/payloads for exact equality, excluding timestamps and IDs.
 */
export function isDuplicatePendingImport(
  a: Partial<InsertPendingSocialAccountImport | PendingSocialAccountImport>,
  b: Partial<InsertPendingSocialAccountImport | PendingSocialAccountImport>,
): boolean {
  const normStr = (s?: string | null) => {
    if (s === undefined || s === null) return null;
    const trimmed = String(s).trim();
    return trimmed.length > 0 ? trimmed : null;
  };
  const normUser = (s?: string | null) => {
    if (s === undefined || s === null) return "";
    return String(s).replace(/^@/, "").trim().toLowerCase();
  };
  const normCount = (n?: number | null) => {
    if (n === undefined || n === null || !Number.isFinite(Number(n))) return null;
    return Math.round(Number(n));
  };
  const normType = (t?: string | null) => {
    const trimmed = normStr(t);
    return trimmed ? trimmed.toLowerCase() : "full";
  };

  const isBulkUsername = (u: string) => /^bulk_import_\d+$/i.test(u);
  const userA = normUser(a.accountUsername);
  const userB = normUser(b.accountUsername);
  const usernamesMatch = (isBulkUsername(userA) && isBulkUsername(userB)) || userA === userB;

  if (!usernamesMatch) return false;
  if (normStr(a.accountDisplayName) !== normStr(b.accountDisplayName)) return false;
  if (normStr(a.accountBio) !== normStr(b.accountBio)) return false;
  if (normStr(a.accountWebsite) !== normStr(b.accountWebsite)) return false;
  if (normStr(a.accountEmail) !== normStr(b.accountEmail)) return false;
  if (normStr(a.accountPhone) !== normStr(b.accountPhone)) return false;
  if (normStr(a.accountLocationArea) !== normStr(b.accountLocationArea)) return false;
  if (normStr(a.accountFollowers) !== normStr(b.accountFollowers)) return false;
  if (normStr(a.accountFollowing) !== normStr(b.accountFollowing)) return false;
  if (normStr(a.accountImageUrl) !== normStr(b.accountImageUrl)) return false;
  if (normCount(a.accountFollowersCount) !== normCount(b.accountFollowersCount)) return false;
  if (normCount(a.accountFollowingCount) !== normCount(b.accountFollowingCount)) return false;
  if (normType(a.importType) !== normType(b.importType)) return false;

  return true;
}

/**
 * How many accounts a pending import actually captured.
 *
 * A "full" import carries a CSV (header row + one row per account); a
 * profile-only ("account") import carries no CSV at all, just the totals the
 * profile page reported, which are stored in the *_count columns. Falls back to
 * the stored count whenever there is no CSV to measure.
 */
export function countPendingImportEntries(
  csv: string | null | undefined,
  storedCount: number | null | undefined,
): number {
  if (csv && csv.trim()) {
    const lines = csv.split("\n").map(l => l.trim()).filter(l => l.length > 0);
    // arrayToCsv() writes a header row — don't count it as an account.
    const firstField = (lines[0] || "").split(",")[0].replace(/"/g, "").toLowerCase();
    const hasHeader = firstField === "id" || firstField === "username";
    return Math.max(0, lines.length - (hasHeader ? 1 : 0));
  }
  return typeof storedCount === "number" && Number.isFinite(storedCount) ? storedCount : 0;
}

export interface PendingImportFilter {
  status?: "pending" | "imported" | "all";
  search?: string;
}

/**
 * The WHERE clause behind the pending-imports list.
 *
 * Shared with the bulk delete so "delete everything shown" means exactly the
 * rows the list would show, rather than a second filter that has to be kept in
 * step by hand. `undefined` means no restriction — every row.
 */
function pendingImportFilter(options: PendingImportFilter) {
  const conditions: any[] = [];

  if (options.status === "pending") {
    conditions.push(eq(pendingSocialAccountImports.alreadyAdded, false));
  } else if (options.status === "imported") {
    conditions.push(eq(pendingSocialAccountImports.alreadyAdded, true));
  }

  if (options.search && options.search.trim()) {
    const q = `%${options.search.trim()}%`;
    conditions.push(or(
      ilike(pendingSocialAccountImports.accountUsername, q),
      ilike(pendingSocialAccountImports.accountDisplayName, q),
      ilike(pendingSocialAccountImports.accountBio, q)
    ));
  }

  return conditions.length > 0 ? and(...conditions) : undefined;
}

/** Posts an account is on: as the primary poster or as a coauthor of a collab post. */
export const postedBy = (socialAccountId: string) =>
  or(eq(socialAccountPosts.socialAccountId, socialAccountId), sql`${socialAccountPosts.coauthorAccountIds} @> ${JSON.stringify([socialAccountId])}::jsonb`)!;

export class DatabaseStorage implements IStorage {
  sessionStore: session.Store;
  private settingsCache = new TTLCache<string | null>(600);

  constructor() {
    this.sessionStore = new PostgresSessionStore({
      pool,
      createTableIfMissing: true,
      disableTouch: true, // Eliminates PostgreSQL UPDATE write on every HTTP request
      pruneSessionInterval: 60 * 15, // Prune expired sessions every 15 minutes
    });
  }

  // Graph operations
  async getGraphData(): Promise<{
    people: Array<{ id: string; firstName: string; lastName: string; company: string | null; imageUrl: string | null; socialAccountUuids: string[] }>;
    relationships: Array<{ id: string; fromPersonId: string; toPersonId: string; typeColor: string | null }>;
    groups: Array<{ id: string; name: string; color: string; members: string[] }>;
  }> {
    // Fetch minimal people data, relationships, lineages, partnerships, and groups in parallel
    const [peopleData, relationshipsData, groupsData, lineageData, partnershipData] = await Promise.all([
      db
        .select({
          id: people.id,
          firstName: people.firstName,
          lastName: people.lastName,
          company: people.company,
          imageUrl: people.imageUrl,
          socialAccountUuids: people.socialAccountUuids,
        })
        .from(people),
      db
        .select({
          id: relationships.id,
          fromPersonId: relationships.fromPersonId,
          toPersonId: relationships.toPersonId,
          typeColor: relationshipTypes.color,
        })
        .from(relationships)
        .leftJoin(relationshipTypes, eq(relationships.typeId, relationshipTypes.id)),
      db
        .select({
          id: groups.id,
          name: groups.name,
          color: groups.color,
          members: groups.members,
          centerAccountId: groups.centerAccountId,
          crowdMembers: groups.crowdMembers,
          crowdLastCalculatedAt: groups.crowdLastCalculatedAt,
          crowdMode: groups.crowdMode,
          crowdFollowThreshold: groups.crowdFollowThreshold,
        })
        .from(groups),
      db.select().from(lineage),
      db.select().from(partnerships),
    ]);

    const familyEdges: Array<{ id: string; fromPersonId: string; toPersonId: string; typeColor: string | null }> = [];

    // Map lineages as child -> parent edges in red
    for (const lin of lineageData) {
      familyEdges.push({
        id: `family_lin_${lin.id}`,
        fromPersonId: lin.childId,
        toPersonId: lin.parentId,
        typeColor: "#ef4444",
      });
    }

    // Map partnerships as person1 -> person2 edges in red
    for (const part of partnershipData) {
      familyEdges.push({
        id: `family_part_${part.id}`,
        fromPersonId: part.person1Id,
        toPersonId: part.person2Id,
        typeColor: "#ef4444",
      });
    }

    return {
      people: peopleData.map(p => ({
        id: p.id,
        firstName: p.firstName,
        lastName: p.lastName,
        company: p.company,
        imageUrl: p.imageUrl,
        socialAccountUuids: p.socialAccountUuids || [],
      })),
      relationships: [
        ...relationshipsData.map(rel => ({
          id: rel.id,
          fromPersonId: rel.fromPersonId,
          toPersonId: rel.toPersonId,
          typeColor: rel.typeColor || null,
        })),
        ...familyEdges,
      ],
      groups: groupsData.map(g => ({
        id: g.id,
        name: g.name,
        color: g.color,
        members: g.members || [],
        centerAccountId: g.centerAccountId || null,
        crowdMembers: g.crowdMembers || [],
        crowdLastCalculatedAt: g.crowdLastCalculatedAt ? g.crowdLastCalculatedAt.toISOString() : null,
        crowdMode: g.crowdMode || "social_accounts",
        crowdFollowThreshold: g.crowdFollowThreshold ?? 5,
      })),
    };
  }

  async getPersonGraph(): Promise<PersonGraphData> {
    const base = await this.getGraphData();

    const accountIdSet = new Set<string>();
    base.people.forEach(p => {
      (p.socialAccountUuids || []).forEach(id => accountIdSet.add(id));
    });

    const accountIds = Array.from(accountIdSet);

    const [accounts, types] = await Promise.all([
      accountIds.length
        ? db.select({ id: socialAccounts.id, username: socialAccounts.username, typeId: socialAccounts.typeId, imageUrl: socialAccounts.imageUrl })
            .from(socialAccounts)
            .where(inArray(socialAccounts.id, accountIds))
        : Promise.resolve([] as Array<{ id: string; username: string; typeId: string | null; imageUrl: string | null }>),
      db.select({ id: socialAccountTypes.id, color: socialAccountTypes.color }).from(socialAccountTypes),
    ]);

    const typeColorById = new Map<string, string | null>();
    types.forEach(t => typeColorById.set(t.id, t.color || null));

    const briefById = new Map<string, { id: string; username: string; typeColor: string | null; imageUrl: string | null }>();
    accounts.forEach(a => {
      briefById.set(a.id, {
        id: a.id,
        username: a.username,
        typeColor: a.typeId ? (typeColorById.get(a.typeId) ?? null) : null,
        imageUrl: a.imageUrl ?? null,
      });
    });

    const people: PersonGraphPerson[] = base.people.map(p => ({
      id: p.id,
      firstName: p.firstName,
      lastName: p.lastName,
      company: p.company,
      imageUrl: p.imageUrl,
      socialAccountBriefs: (p.socialAccountUuids || [])
        .map(uuid => briefById.get(uuid))
        .filter((b): b is { id: string; username: string; typeColor: string | null; imageUrl: string | null } => !!b),
    }));

    return {
      view: "person",
      people,
      relationships: base.relationships,
      groups: base.groups,
    };
  }

  // People operations
  async getAllPeople(searchQuery?: string): Promise<Person[]> {
    if (searchQuery) {
      // Low-value (bulk-imported) people are only searched when nobody else matches.
      const standard = await this.searchPeople(searchQuery, false);
      return standard.length > 0 ? standard : this.searchPeople(searchQuery, true);
    }
    return await db
      .select()
      .from(people)
      ;
  }

  private async searchPeople(searchQuery: string, lowValue: boolean): Promise<Person[]> {
    const query = `%${escapeLike(searchQuery)}%`;
    const startQuery = `${escapeLike(searchQuery)}%`;
    
    return await db
      .select()
      .from(people)
      .where(
        and(
          eq(people.isLowValue, lowValue ? 1 : 0),
          sql`(
            ${people.firstName} ILIKE ${query} OR
            ${people.lastName} ILIKE ${query} OR
            CONCAT(${people.firstName}, ' ', ${people.lastName}) ILIKE ${query} OR
            CONCAT(${people.lastName}, ' ', ${people.firstName}) ILIKE ${query} OR
            ${people.nickname} ILIKE ${query} OR
            ${people.maidenName} ILIKE ${query} OR
            CONCAT(${people.nickname}, ' ', ${people.lastName}) ILIKE ${query} OR
            CONCAT(${people.firstName}, ' ', ${people.maidenName}) ILIKE ${query} OR
            ${people.email} ILIKE ${query} OR
            ${people.company} ILIKE ${query} OR
            EXISTS (
              SELECT 1 FROM unnest(${people.tags}) AS tag
              WHERE tag ILIKE ${query}
            )
          )`,
        )
      )
      .orderBy(
        sql`CASE
          WHEN ${people.firstName} ILIKE ${startQuery} OR ${people.nickname} ILIKE ${startQuery} THEN 0
          WHEN ${people.lastName} ILIKE ${startQuery} THEN 1
          ELSE 2
        END`,
        sql`CASE
          WHEN ${people.firstName} ILIKE ${startQuery} THEN ${people.firstName}
          WHEN ${people.lastName} ILIKE ${startQuery} THEN ${people.lastName}
          ELSE ${people.firstName}
        END`,
        sql`CASE
          WHEN ${people.firstName} ILIKE ${startQuery} THEN ${people.lastName}
          WHEN ${people.lastName} ILIKE ${startQuery} THEN ${people.firstName}
          ELSE ${people.lastName}
        END`
      );
  }

  async getAllPeopleWithRelationships(): Promise<Array<Person & { relationships: RelationshipWithPerson[] }>> {
    // Fetch all people and all relationships in just 2 queries (instead of N+1)
    const [allPeople, allRelationshipsData] = await Promise.all([
      db.select().from(people),
      db
        .select({
          id: relationships.id,
          fromPersonId: relationships.fromPersonId,
          toPersonId: relationships.toPersonId,
          typeId: relationships.typeId,
          notes: relationships.notes,
          createdAt: relationships.createdAt,
          relatedPerson: people,
          type: relationshipTypes,
          direction: sql<string>`'from'`.as('direction'),
        })
        .from(relationships)
        // §2.4: an edge is only visible when its other endpoint is. Filtering in
        // the join keeps a private person from leaking through `relatedPerson`.
        .innerJoin(
          people,
          and(
            eq(relationships.toPersonId, people.id),
          ),
        )
        .leftJoin(relationshipTypes, eq(relationships.typeId, relationshipTypes.id))
        .unionAll(
          db
            .select({
              id: relationships.id,
              fromPersonId: relationships.fromPersonId,
              toPersonId: relationships.toPersonId,
              typeId: relationships.typeId,
              notes: relationships.notes,
              createdAt: relationships.createdAt,
              relatedPerson: people,
              type: relationshipTypes,
              direction: sql<string>`'to'`.as('direction'),
            })
            .from(relationships)
            .innerJoin(
              people,
              and(
                eq(relationships.fromPersonId, people.id),
              ),
            )
            .leftJoin(relationshipTypes, eq(relationships.typeId, relationshipTypes.id))
        ),
    ]);

    // Group relationships by person ID in memory
    const relationshipsByPersonId = new Map<string, any[]>();
    for (const rel of allRelationshipsData) {
      const personId = rel.direction === 'from' ? rel.fromPersonId : rel.toPersonId;
      if (!relationshipsByPersonId.has(personId)) {
        relationshipsByPersonId.set(personId, []);
      }
      relationshipsByPersonId.get(personId)!.push({
        id: rel.id,
        fromPersonId: rel.fromPersonId,
        toPersonId: rel.toPersonId,
        typeId: rel.typeId,
        notes: rel.notes,
        createdAt: rel.createdAt,
        toPerson: rel.relatedPerson,
        type: rel.type || undefined,
      });
    }

    // Map people with their relationships
    return allPeople.map(person => ({
      ...person,
      relationships: relationshipsByPersonId.get(person.id) || [],
    }));
  }

  async getPeoplePaginated(
    offset: number,
    limit: number,
    mePersonId?: string,
    sortBy?: string,
    includeTps = false,
    starredOnly = false,
    hasPhoneOnly = false
  ): Promise<Array<Person & { maxRelationshipValue: number | null; relationshipTypeName: string | null; relationshipTypeColor: string | null; groupCount: number; hasTps: boolean }>> {
    const listFilter = and(
      starredOnly ? eq(people.isStarred, 1) : undefined,
      hasPhoneOnly
        ? sql`(NULLIF(TRIM(${people.phone}), '') IS NOT NULL OR COALESCE(jsonb_array_length(${people.additionalPhones}), 0) > 0)`
        : undefined,
    );
    // Fetch ME user's family tree labels to calculate dynamic family relation badges
    let familyLabels = new Map<string, string>();
    if (mePersonId) {
      const cached = meFamilyLabelsCache.get(mePersonId);
      if (cached) {
        familyLabels = cached;
      } else {
        try {
          const familyTree = await this.getFamilyTree(mePersonId, FAMILY_LABEL_DEPTH);
          familyLabels = computeFamilyLabels(mePersonId, familyTree);
          meFamilyLabelsCache.set(mePersonId, familyLabels);
        } catch (err) {
          console.error("Error fetching family tree in getPeoplePaginated:", err);
        }
      }
    }
    const familyIds: string[] = Array.from(familyLabels.keys());

    type Row = { person: Person; maxValue: number | null; typeName: string | null; typeColor: string | null; groupCount: number; hasTps: boolean };
    const finalize = (rows: Row[]) => rows.map(row => {
      let typeName = row.typeName;
      let typeColor = row.typeColor;
      let maxValue = row.maxValue;

      if (mePersonId && familyLabels.has(row.person.id)) {
        const familyLabel = familyLabels.get(row.person.id)!;
        if (!maxValue || maxValue <= 90) {
          typeName = familyLabel;
          typeColor = "#ef4444";
          maxValue = 90;
        }
      }

      return {
        ...row.person,
        maxRelationshipValue: maxValue,
        relationshipTypeName: typeName,
        relationshipTypeColor: typeColor,
        groupCount: row.groupCount,
        hasTps: row.hasTps,
      };
    });

    const groupCountExpr = sql<number>`(
      SELECT COUNT(*)::int
      FROM ${groups}
      WHERE ${people.id} = ANY(members)
    )`;
    // Only the details view shows the TPS check, so skip the lookup otherwise.
    const hasTpsExpr = includeTps
      ? sql<boolean>`EXISTS (
          SELECT 1 FROM ${truePersonSearch} WHERE ${truePersonSearch.personId} = ${people.id}
        )`
      : sql<boolean>`false`;

    if (mePersonId) {
      // Fast path: resolve each person's single highest-value relationship with ME
      // once (DISTINCT ON over ME's relationships only), then join it to people.
      // Avoids the per-person correlated subqueries + GROUP BY over every person.
      const otherIdExpr = sql<string>`CASE WHEN ${relationships.fromPersonId} = ${mePersonId} THEN ${relationships.toPersonId} ELSE ${relationships.fromPersonId} END`;
      const meEdges = db
        .select({
          otherId: otherIdExpr.as("other_id"),
          relValue: sql<number>`${relationshipTypes.value}`.as("rel_value"),
          relName: sql<string>`${relationshipTypes.name}`.as("rel_name"),
          relColor: sql<string | null>`${relationshipTypes.color}`.as("rel_color"),
        })
        .from(relationships)
        .innerJoin(relationshipTypes, eq(relationships.typeId, relationshipTypes.id))
        .where(or(eq(relationships.fromPersonId, mePersonId), eq(relationships.toPersonId, mePersonId)))
        .as("me_edges");

      const meRel = db
        .selectDistinctOn([meEdges.otherId], {
          otherId: meEdges.otherId,
          relValue: meEdges.relValue,
          relName: meEdges.relName,
          relColor: meEdges.relColor,
        })
        .from(meEdges)
        .orderBy(meEdges.otherId, sql`${meEdges.relValue} DESC`, sql`${meEdges.relName} DESC`)
        .as("me_rel");

      const fastMaxValue = familyIds.length > 0
        ? sql<number | null>`COALESCE(CASE WHEN ${inArray(people.id, familyIds)} THEN 90 END, ${meRel.relValue})`
        : sql<number | null>`${meRel.relValue}`;

      const rows = await db
        .select({
          person: people,
          maxValue: fastMaxValue,
          typeName: sql<string | null>`${meRel.relName}`,
          typeColor: sql<string | null>`${meRel.relColor}`,
          groupCount: groupCountExpr,
          hasTps: hasTpsExpr,
        })
        .from(people)
        .leftJoin(meRel, eq(meRel.otherId, people.id))
        .where(and(ne(people.id, mePersonId), eq(people.isLowValue, 0), listFilter))
        .orderBy(
          ...(sortBy === 'elo_high'
            ? [sql`${people.eloScore} DESC`, people.firstName, people.lastName]
            : sortBy === 'elo_low'
            ? [sql`${people.eloScore} ASC`, people.firstName, people.lastName]
            : sortBy === 'added'
            ? [sql`${people.createdAt} DESC`, people.firstName, people.lastName]
            : sortBy === 'starred'
            ? [sql`${people.isStarred} DESC NULLS LAST`, sql`${fastMaxValue} DESC NULLS LAST`, people.firstName, people.lastName]
            : [sql`${fastMaxValue} DESC NULLS LAST`, people.firstName, people.lastName]
          )
        )
        .limit(limit)
        .offset(offset);

      return finalize(rows);
    }

    const maxValueExpr = familyIds.length > 0
      ? sql<number | null>`COALESCE(
          CASE WHEN ${inArray(people.id, familyIds)} THEN 90 END,
          MAX(${relationshipTypes.value})
        )`
      : sql<number | null>`MAX(${relationshipTypes.value})`;

    // Get all people (excluding ME user) with their highest-value relationship WITH THE ME USER
    const result = await db
      .select({
        person: people,
        maxValue: maxValueExpr.as('max_value'),
        typeName: sql<string | null>`MAX(CASE WHEN ${relationshipTypes.value} = (
          SELECT MAX(rt2.value) 
          FROM ${relationshipTypes} rt2 
          INNER JOIN ${relationships} r2 ON rt2.id = r2.type_id 
          WHERE ${mePersonId ? sql`(
            (r2.from_person_id = ${people.id} AND r2.to_person_id = ${mePersonId}) OR 
            (r2.to_person_id = ${people.id} AND r2.from_person_id = ${mePersonId})
          )` : sql`(r2.from_person_id = ${people.id} OR r2.to_person_id = ${people.id})`}
        ) THEN ${relationshipTypes.name} ELSE NULL END)`.as('type_name'),
        typeColor: sql<string | null>`MAX(CASE WHEN ${relationshipTypes.value} = (
          SELECT MAX(rt2.value) 
          FROM ${relationshipTypes} rt2 
          INNER JOIN ${relationships} r2 ON rt2.id = r2.type_id 
          WHERE ${mePersonId ? sql`(
            (r2.from_person_id = ${people.id} AND r2.to_person_id = ${mePersonId}) OR 
            (r2.to_person_id = ${people.id} AND r2.from_person_id = ${mePersonId})
          )` : sql`(r2.from_person_id = ${people.id} OR r2.to_person_id = ${people.id})`}
        ) THEN ${relationshipTypes.color} ELSE NULL END)`.as('type_color'),
        groupCount: sql<number>`(
          SELECT COUNT(*)::int 
          FROM ${groups} 
          WHERE ${people.id} = ANY(members)
        )`.as('group_count'),
        hasTps: hasTpsExpr.as('has_tps'),
      })
      .from(people)
      .leftJoin(
        relationships,
        mePersonId 
          ? or(
              and(eq(relationships.fromPersonId, people.id), eq(relationships.toPersonId, mePersonId)),
              and(eq(relationships.toPersonId, people.id), eq(relationships.fromPersonId, mePersonId))
            )
          : or(
              eq(relationships.fromPersonId, people.id),
              eq(relationships.toPersonId, people.id)
            )
      )
      .leftJoin(relationshipTypes, eq(relationships.typeId, relationshipTypes.id))
      // Hide the "Me" row and low-value (bulk-imported) people.
      .where(
        and(
          mePersonId ? sql`${people.id} <> ${mePersonId}` : undefined,
          eq(people.isLowValue, 0),
          listFilter,
        )
      )
      .groupBy(people.id)
      .orderBy(
        ...(sortBy === 'elo_high'
          ? [sql`${people.eloScore} DESC`, people.firstName, people.lastName]
          : sortBy === 'elo_low'
          ? [sql`${people.eloScore} ASC`, people.firstName, people.lastName]
          : sortBy === 'added'
          ? [sql`${people.createdAt} DESC`, people.firstName, people.lastName]
          : sortBy === 'starred'
          ? [sql`${people.isStarred} DESC NULLS LAST`, sql`${maxValueExpr} DESC NULLS LAST`, people.firstName, people.lastName]
          : [sql`${maxValueExpr} DESC NULLS LAST`, people.firstName, people.lastName]
        )
      )
      .limit(limit)
      .offset(offset);

    return finalize(result);
  }

  async getPersonById(id: string): Promise<PersonWithRelations | undefined> {
    const [person] = await db
      .select()
      .from(people)
      .where(eq(people.id, id));
    if (!person) return undefined;

    // Build list of identifiers for this person (email, phone, social account UUIDs)
    const identifiers: string[] = [];
    if (person.email) identifiers.push(person.email);
    if (person.phone) identifiers.push(person.phone);
    if (person.socialAccountUuids && person.socialAccountUuids.length > 0) {
      identifiers.push(...person.socialAccountUuids);
    }

    // Run all independent queries in parallel
    const [personNotes, personInteractions, personGroups, personSubGroups, relationshipsFrom, relationshipsTo, personSchooling, personSocialAccounts] = await Promise.all([
      db.select().from(notes).where(eq(notes.personId, id)),
      db
        .select()
        .from(interactions)
        .where(
          and(
            sql`${id} = ANY(${interactions.peopleIds})`,
          )
        ),
      db
        .select()
        .from(groups)
        .where(
          and(
            arrayContains(groups.members, [id]),
          )
        ),
      db
        .select({
          id: subGroups.id,
          groupId: subGroups.groupId,
          name: subGroups.name,
          color: subGroups.color,
          members: subGroups.members,
          createdAt: subGroups.createdAt,
        })
        .from(subGroups)
        .innerJoin(groups, eq(subGroups.groupId, groups.id))
        .where(
          and(
            arrayContains(subGroups.members, [id]),
          )
        ),
      db
        .select({
          id: relationships.id,
          fromPersonId: relationships.fromPersonId,
          toPersonId: relationships.toPersonId,
          typeId: relationships.typeId,
          notes: relationships.notes,
          familyRelationshipType: relationships.familyRelationshipType,

          createdAt: relationships.createdAt,
          toPerson: people,
          type: relationshipTypes,
        })
        .from(relationships)
        .innerJoin(
          people,
          and(
            eq(relationships.toPersonId, people.id),
          ),
        )
        .leftJoin(relationshipTypes, eq(relationships.typeId, relationshipTypes.id))
        .where(eq(relationships.fromPersonId, id)),
      db
        .select({
          id: relationships.id,
          fromPersonId: relationships.fromPersonId,
          toPersonId: relationships.toPersonId,
          typeId: relationships.typeId,
          notes: relationships.notes,
          familyRelationshipType: relationships.familyRelationshipType,

          createdAt: relationships.createdAt,
          toPerson: people,
          type: relationshipTypes,
        })
        .from(relationships)
        .innerJoin(
          people,
          and(
            eq(relationships.fromPersonId, people.id),
          ),
        )
        .leftJoin(relationshipTypes, eq(relationships.typeId, relationshipTypes.id))
        .where(eq(relationships.toPersonId, id)),
      db.select().from(schooling).where(eq(schooling.personId, id)),
      person.socialAccountUuids && person.socialAccountUuids.length > 0
        ? this.getSocialAccountsByIds(person.socialAccountUuids)
        : Promise.resolve([]),
    ]);

    // Combine both directions
    const allRelationships = [
      ...relationshipsFrom.map(rel => ({
        ...rel,
        type: rel.type || undefined,
      })),
      ...relationshipsTo.map(rel => ({
        ...rel,
        type: rel.type || undefined,
      }))
    ];

    return {
      ...person,
      notes: personNotes,
      interactions: personInteractions,
      groups: personGroups,
      subGroups: personSubGroups,
      relationships: allRelationships,
      schooling: personSchooling[0] || null,
      socialAccounts: personSocialAccounts || [],
    };
  }

  async createPerson(insertPerson: InsertPerson): Promise<Person> {
    const data = { ...insertPerson };
    if (data.phone !== undefined) {
      data.phone = cleanPhoneNumberForStorage(data.phone);
    }
    const [person] = await db.insert(people).values(data).returning();
    syncEntityInBackground("person", person.id);
    return person;
  }

  async updatePerson(
    id: string,
    personData: Partial<InsertPerson>
  ): Promise<Person | undefined> {
    const data = { ...personData };
    if (data.phone !== undefined) {
      data.phone = cleanPhoneNumberForStorage(data.phone);
    }
    const [person] = await db
      .update(people)
      .set(data)
      .where(eq(people.id, id))
      .returning();
    if (personData.socialAccountUuids !== undefined) {
      meSocialAccountIdsCache.invalidate(id);
    }
    if (person) syncEntityInBackground("person", id);
    return person || undefined;
  }

  async deletePerson(id: string): Promise<void> {
    // Remove person from all interactions
    await this.removePersonFromInteractions(id);
    
    // Remove person from all groups and sub_groups atomically
    await Promise.all([
      db.execute(sql`UPDATE groups SET members = array_remove(members, ${id}) WHERE ${id} = ANY(members)`),
      db.execute(sql`UPDATE sub_groups SET members = array_remove(members, ${id}) WHERE ${id} = ANY(members)`),
    ]);
    
    // Delete person (cascade will handle notes, relationships)
    const childNotes = await db.select({ id: notes.id }).from(notes).where(eq(notes.personId, id));
    await db.delete(people).where(eq(people.id, id));
    syncEntityInBackground("person", id);
    for (const n of childNotes) syncEntityInBackground("note", n.id);
  }

  async deletePeopleCreatedSince(cutoff: Date): Promise<{ deleted: number }> {
    // Select people created on or after cutoff, strictly excluding the "Me" record
    const meId = await this.getMePersonId();

    const { targetPeople, childNotes } = await db.transaction(async (tx) => {
      const targetPeople = await tx
        .select({ id: people.id, vectorId: people.vectorId })
        .from(people)
        .where(and(gte(people.createdAt, cutoff), meId ? ne(people.id, meId) : undefined));

      if (targetPeople.length === 0) {
        return { targetPeople, childNotes: [] as Array<{ vectorId: string | null }> };
      }

      const targetIds = targetPeople.map((p) => p.id);

      // Unlink any social accounts referencing these people to prevent cascade deletion of social accounts
      await tx
        .update(socialAccounts)
        .set({ ownerUuid: null })
        .where(inArray(socialAccounts.ownerUuid, targetIds));

      // Remove from interactions
      for (const personId of targetIds) {
        await this.removePersonFromInteractions(personId, tx);
      }

      // Remove from all groups in a single SQL UPDATE
      const targetIdsSql = sql`ARRAY[${sql.join(targetIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;
      await tx.execute(sql`
        UPDATE groups
        SET members = ARRAY(
          SELECT m FROM unnest(members) AS m
          WHERE NOT (m = ANY(${targetIdsSql}))
        )
        WHERE members && ${targetIdsSql}
      `);

      // Fetch child note vector IDs
      const childNotes = await tx
        .select({ vectorId: notes.vectorId })
        .from(notes)
        .where(inArray(notes.personId, targetIds));

      // Delete people (DB cascade handles notes, relationships, schooling)
      await tx.delete(people).where(inArray(people.id, targetIds));

      return { targetPeople, childNotes };
    });

    if (targetPeople.length === 0) {
      return { deleted: 0 };
    }

    // Async vector cleanup
    const personVectorIds = targetPeople.map((p) => p.vectorId).filter(Boolean) as string[];
    if (personVectorIds.length > 0) {
      void deleteEntityVector("person", personVectorIds);
    }
    const noteVectorIds = childNotes.map((n) => n.vectorId).filter(Boolean) as string[];
    if (noteVectorIds.length > 0) {
      void deleteEntityVector("note", noteVectorIds);
    }

    return { deleted: targetPeople.length };
  }

  async getSchoolingByPersonId(personId: string): Promise<Schooling | undefined> {
    const [result] = await db.select().from(schooling).where(eq(schooling.personId, personId));
    return result || undefined;
  }

  async upsertSchooling(schoolingData: InsertSchooling): Promise<Schooling> {
    const existing = await this.getSchoolingByPersonId(schoolingData.personId);
    if (existing) {
      const [updated] = await db
        .update(schooling)
        .set({
          highSchool: schoolingData.highSchool,
          colleges: schoolingData.colleges,
          additionalSchooling: schoolingData.additionalSchooling,
        })
        .where(eq(schooling.personId, schoolingData.personId))
        .returning();
      return updated;
    } else {
      const [inserted] = await db.insert(schooling).values(schoolingData).returning();
      return inserted;
    }
  }

  async updateEloScores(winnerId: string, loserId: string): Promise<{ winner: Person; loser: Person }> {
    const K = 32;
    const [winnerPerson] = await db.select().from(people).where(eq(people.id, winnerId));
    const [loserPerson] = await db.select().from(people).where(eq(people.id, loserId));

    if (!winnerPerson || !loserPerson) {
      throw new Error("One or both people not found");
    }

    const rA = winnerPerson.eloScore;
    const rB = loserPerson.eloScore;

    const expectedA = 1 / (1 + Math.pow(10, (rB - rA) / 400));
    const expectedB = 1 / (1 + Math.pow(10, (rA - rB) / 400));

    const newRatingA = Math.round(rA + K * (1 - expectedA));
    const newRatingB = Math.round(rB + K * (0 - expectedB));

    const [updatedWinner] = await db.update(people).set({ eloScore: newRatingA }).where(eq(people.id, winnerId)).returning();
    const [updatedLoser] = await db.update(people).set({ eloScore: newRatingB }).where(eq(people.id, loserId)).returning();

    return { winner: updatedWinner, loser: updatedLoser };
  }

  async getRandomPeoplePair(): Promise<Person[]> {
    // You don't rank yourself.
    const meId = await this.getMePersonId();
    const result = await db
      .select()
      .from(people)
      .where(
        and(
          sql`${people.eloRankable} = 1`,
          meId ? ne(people.id, meId) : undefined,
        )
      )
      .orderBy(sql`RANDOM()`)
      .limit(2);
    return result;
  }

  /**
   * Random person for the Describe Me game: not described in the last 90 days,
   * not "Me", and not one skipped this session.
   */
  async getRandomDescribablePerson(excludeIds: string[]): Promise<Person | undefined> {
    const meId = await this.getMePersonId();
    const [person] = await db
      .select()
      .from(people)
      .where(
        and(
          sql`(${people.lastDescribedAt} IS NULL OR ${people.lastDescribedAt} < NOW() - INTERVAL '90 days')`,
          meId ? ne(people.id, meId) : undefined,
          excludeIds.length ? notInArray(people.id, excludeIds) : undefined,
        )
      )
      .orderBy(sql`RANDOM()`)
      .limit(1);
    return person;
  }

  async getRandomPersonWithoutPoliticalLeaning(excludeIds: string[]): Promise<{ person?: Person; remainingCount: number }> {
    const baseConditions = and(
      sql`(${people.politicalLeftRight} IS NULL OR ${people.politicalLibAuth} IS NULL)`,
      excludeIds.length ? notInArray(people.id, excludeIds) : undefined,
    );

    const [countResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(people)
      .where(baseConditions);

    const [person] = await db
      .select()
      .from(people)
      .where(baseConditions)
      .orderBy(sql`RANDOM()`)
      .limit(1);

    return { person: person || undefined, remainingCount: countResult?.count ?? 0 };
  }

  private async removePersonFromInteractions(personId: string, executor: Pick<typeof db, "select" | "delete" | "update"> = db): Promise<void> {
    // Get all interactions that include this person
    const affectedInteractions = await executor
      .select()
      .from(interactions)
      .where(sql`${personId} = ANY(${interactions.peopleIds})`);

    for (const interaction of affectedInteractions) {
      const updatedPeopleIds = interaction.peopleIds.filter((id) => id !== personId);
      
      // If less than 2 people remain, delete the interaction
      if (updatedPeopleIds.length < 2) {
        await executor.delete(interactions).where(eq(interactions.id, interaction.id));
      } else {
        // Otherwise update with removed person
        await executor
          .update(interactions)
          .set({ peopleIds: updatedPeopleIds })
          .where(eq(interactions.id, interaction.id));
      }
    }
  }

  private async removeGroupFromInteractions(groupId: string): Promise<void> {
    // Get all interactions that include this group
    const affectedInteractions = await db
      .select()
      .from(interactions)
      .where(sql`${groupId} = ANY(${interactions.groupIds})`);

    for (const interaction of affectedInteractions) {
      const updatedGroupIds = (interaction.groupIds || []).filter((id) => id !== groupId);
      
      await db
        .update(interactions)
        .set({ groupIds: updatedGroupIds })
        .where(eq(interactions.id, interaction.id));
    }
  }

  // Note operations
  async createNote(insertNote: InsertNote): Promise<Note> {
    const [note] = await db.insert(notes).values(insertNote).returning();
    syncEntityInBackground("note", note.id);
    return note;
  }

  async deleteNote(id: string): Promise<void> {
    await db.delete(notes).where(eq(notes.id, id));
    syncEntityInBackground("note", id);
  }

  async getNoteById(id: string): Promise<Note | undefined> {
    const [note] = await db
      .select()
      .from(notes)
      .where(eq(notes.id, id));
    return note || undefined;
  }

  // Interaction operations
  async createInteraction(
    insertInteraction: InsertInteraction
  ): Promise<Interaction> {
    const [interaction] = await db
      .insert(interactions)
      .values(insertInteraction)
      .returning();
    syncEntityInBackground("interaction", interaction.id);
    return interaction;
  }

  async updateInteraction(
    id: string,
    interactionData: Partial<InsertInteraction>
  ): Promise<Interaction | undefined> {
    const [interaction] = await db
      .update(interactions)
      .set(interactionData)
      .where(eq(interactions.id, id))
      .returning();
    if (interaction) syncEntityInBackground("interaction", id);
    return interaction || undefined;
  }

  async deleteInteraction(id: string): Promise<void> {
    await db.delete(interactions).where(eq(interactions.id, id));
    syncEntityInBackground("interaction", id);
  }

  // Relationship operations
  async createRelationship(insertRelationship: InsertRelationship): Promise<Relationship> {
    const [relationship] = await db
      .insert(relationships)
      .values(insertRelationship)
      .returning();
    return relationship;
  }

  async updateRelationship(
    id: string,
    relationshipData: Partial<InsertRelationship>
  ): Promise<Relationship | undefined> {
    const [relationship] = await db
      .update(relationships)
      .set(relationshipData)
      .where(eq(relationships.id, id))
      .returning();
    return relationship || undefined;
  }

  async deleteRelationship(id: string): Promise<void> {
    await db.delete(relationships).where(eq(relationships.id, id));
  }

  // Family tree operations

  async getRelationshipById(id: string): Promise<Relationship | undefined> {
    const [rel] = await db.select().from(relationships).where(eq(relationships.id, id));
    return rel || undefined;
  }

  async getFamilyRelationshipsForPerson(personId: string): Promise<Relationship[]> {
    const lineageRels = await db.select().from(lineage).where(
      or(eq(lineage.childId, personId), eq(lineage.parentId, personId))
    );
    const partnerRels = await db.select().from(partnerships).where(
      or(eq(partnerships.person1Id, personId), eq(partnerships.person2Id, personId))
    );

    const result: Relationship[] = [];

    const personSex = await db.select({ sex: people.sex }).from(people).where(eq(people.id, personId)).then(r => r[0]?.sex);

    // Map lineage to relationships format
    for (const rel of lineageRels) {
      const isChild = rel.childId === personId;
      const otherId = isChild ? rel.parentId : rel.childId;
      const isParent = rel.parentId === personId;
      const type = deriveLineageRole(isParent, personSex, rel.lineageType);

      result.push({
        id: rel.id,
        fromPersonId: personId,
        toPersonId: otherId,
        typeId: null,

        notes: null,
        familyRelationshipType: type as any,
        createdAt: rel.createdAt,
      });
    }

    // Map partnerships to relationships format
    for (const rel of partnerRels) {
      const isPerson1 = rel.person1Id === personId;
      const otherId = isPerson1 ? rel.person2Id : rel.person1Id;
      
      let type = "spouse";
      if (rel.status === "divorced" || rel.status === "ex_partner") {
        type = "ex_spouse";
      }

      result.push({
        id: rel.id,
        fromPersonId: personId,
        toPersonId: otherId,
        typeId: null,

        notes: null,
        familyRelationshipType: type as any,
        createdAt: rel.createdAt,
      });
    }

    return result;
  }

  async findFamilyRelationship(fromPersonId: string, toPersonId: string): Promise<Relationship | undefined> {
    // Check lineage
    const [lin] = await db
      .select()
      .from(lineage)
      .where(
        or(
          and(eq(lineage.childId, fromPersonId), eq(lineage.parentId, toPersonId)),
          and(eq(lineage.childId, toPersonId), eq(lineage.parentId, fromPersonId))
        )
      );

    if (lin) {
      const isFromParent = lin.parentId === fromPersonId;
      const fromSex = await db.select({ sex: people.sex }).from(people).where(eq(people.id, fromPersonId)).then(r => r[0]?.sex);
      const type = deriveLineageRole(isFromParent, fromSex, lin.lineageType);

      return {
        id: lin.id,
        fromPersonId,
        toPersonId,
        typeId: null,

        notes: null,
        familyRelationshipType: type as any,
        createdAt: lin.createdAt,
      };
    }

    // Check partnerships
    const [part] = await db
      .select()
      .from(partnerships)
      .where(
        or(
          and(eq(partnerships.person1Id, fromPersonId), eq(partnerships.person2Id, toPersonId)),
          and(eq(partnerships.person1Id, toPersonId), eq(partnerships.person2Id, fromPersonId))
        )
      );

    if (part) {
      let type = "spouse";
      if (part.status === "divorced" || part.status === "ex_partner") {
        type = "ex_spouse";
      }

      return {
        id: part.id,
        fromPersonId,
        toPersonId,
        typeId: null,

        notes: null,
        familyRelationshipType: type as any,
        createdAt: part.createdAt,
      };
    }

    return undefined;
  }

  async deleteAllFamilyRelationships(): Promise<number> {
    const linDeleted = await db.delete(lineage).returning();
    const partDeleted = await db.delete(partnerships).returning();
    meFamilyLabelsCache.clear();
    return linDeleted.length + partDeleted.length;
  }

  async getFamilyTree(personId: string, maxDepth: number): Promise<FamilyTreeResult> {
    const visitedPeople = new Map<string, number>(); // personId -> depth
    visitedPeople.set(personId, 0);
    let frontier = [personId];

    const lineageList: Array<{ id: string; childId: string; parentId: string; lineageType: string }> = [];
    const partnershipsList: Array<{ id: string; person1Id: string; person2Id: string; status: string }> = [];

    const seenLineageIds = new Set<string>();
    const seenPartnershipIds = new Set<string>();

    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
      const nextFrontier: string[] = [];

      // Query lineage where childId or parentId is in frontier
      const lineageRels = frontier.length > 0
        ? await db
            .select()
            .from(lineage)
            .where(
              or(
                inArray(lineage.childId, frontier),
                inArray(lineage.parentId, frontier)
              )
            )
        : [];

      // Query partnerships where person1Id or person2Id is in frontier
      const partnerRels = frontier.length > 0
        ? await db
            .select()
            .from(partnerships)
            .where(
              or(
                inArray(partnerships.person1Id, frontier),
                inArray(partnerships.person2Id, frontier)
              )
            )
        : [];

      for (const rel of lineageRels) {
        if (!seenLineageIds.has(rel.id)) {
          seenLineageIds.add(rel.id);
          lineageList.push({
            id: rel.id,
            childId: rel.childId,
            parentId: rel.parentId,
            lineageType: rel.lineageType,
          });
        }
        for (const otherId of [rel.childId, rel.parentId]) {
          if (!visitedPeople.has(otherId)) {
            visitedPeople.set(otherId, depth + 1);
            nextFrontier.push(otherId);
          }
        }
      }

      for (const rel of partnerRels) {
        if (!seenPartnershipIds.has(rel.id)) {
          seenPartnershipIds.add(rel.id);
          partnershipsList.push({
            id: rel.id,
            person1Id: rel.person1Id,
            person2Id: rel.person2Id,
            status: rel.status,
          });
        }
        for (const otherId of [rel.person1Id, rel.person2Id]) {
          if (!visitedPeople.has(otherId)) {
            visitedPeople.set(otherId, depth + 1);
            nextFrontier.push(otherId);
          }
        }
      }

      frontier = nextFrontier;
    }

    const personIds = Array.from(visitedPeople.keys());
    const peopleRows = personIds.length > 0
      ? await db.select().from(people).where(inArray(people.id, personIds))
      : [];

    const peopleMap = new Map<string, typeof peopleRows[0]>();
    for (const p of peopleRows) {
      peopleMap.set(p.id, p);
    }

    const treePeople: FamilyTreePersonEntry[] = peopleRows.map(p => ({
      id: p.id,
      firstName: p.firstName,
      lastName: p.lastName ?? "",
      avatarUrl: p.imageUrl ?? null,
      depth: visitedPeople.get(p.id) ?? 0,
      sex: p.sex,
    }));

    const treeRelationships: Array<{ id: string; fromPersonId: string; toPersonId: string; familyRelationshipType: string }> = [];

    // Synthesize edges:
    // 1. Direct parent/child edges
    for (const rel of lineageList) {
      const { id, childId, parentId, lineageType } = rel;

      // Subject is child, relative is parent
      const parentRole = deriveLineageRole(true, peopleMap.get(parentId)?.sex, lineageType);
      treeRelationships.push({
        id: `${id}_p`,
        fromPersonId: parentId,
        toPersonId: childId,
        familyRelationshipType: parentRole,
      });

      // Subject is parent, relative is child
      const childRole = deriveLineageRole(false, peopleMap.get(childId)?.sex, lineageType);
      treeRelationships.push({
        id: `${id}_c`,
        fromPersonId: childId,
        toPersonId: parentId,
        familyRelationshipType: childRole,
      });
    }

    // 2. Partnerships (spouses)
    for (const rel of partnershipsList) {
      const { id, person1Id, person2Id, status } = rel;
      let role = "spouse";
      if (status === "divorced" || status === "ex_partner") {
        role = "ex_spouse";
      }

      // Add spousal edges in both directions
      treeRelationships.push(
        {
          id: `${id}_s1`,
          fromPersonId: person1Id,
          toPersonId: person2Id,
          familyRelationshipType: role,
        },
        {
          id: `${id}_s2`,
          fromPersonId: person2Id,
          toPersonId: person1Id,
          familyRelationshipType: role,
        }
      );
    }

    // 3. Synthesize siblings/half-siblings
    const parentsMap = new Map<string, string[]>();
    for (const rel of lineageList) {
      if (!parentsMap.has(rel.childId)) {
        parentsMap.set(rel.childId, []);
      }
      parentsMap.get(rel.childId)!.push(rel.parentId);
    }

    for (let i = 0; i < peopleRows.length; i++) {
      const A = peopleRows[i];
      const parentsA = parentsMap.get(A.id) || [];
      if (parentsA.length === 0) continue;

      for (let j = i + 1; j < peopleRows.length; j++) {
        const B = peopleRows[j];
        const parentsB = parentsMap.get(B.id) || [];
        const sharedParents = parentsA.filter(p => parentsB.includes(p));

        if (sharedParents.length > 0) {
          const isFull = sharedParents.length >= 2;

          let roleAB = isFull ? "sibling" : "half_sibling";
          if (B.sex === "male") roleAB = isFull ? "brother" : "half_brother";
          else if (B.sex === "female") roleAB = isFull ? "sister" : "half_sister";

          let roleBA = isFull ? "sibling" : "half_sibling";
          if (A.sex === "male") roleBA = isFull ? "brother" : "half_brother";
          else if (A.sex === "female") roleBA = isFull ? "sister" : "half_sister";

          treeRelationships.push(
            { id: `sib_${A.id}_${B.id}`, fromPersonId: A.id, toPersonId: B.id, familyRelationshipType: roleAB },
            { id: `sib_${B.id}_${A.id}`, fromPersonId: B.id, toPersonId: A.id, familyRelationshipType: roleBA }
          );
        }
      }
    }

    const missingLinks = this.detectMissingFamilyLinks(personIds, treeRelationships, personId);

    return { people: treePeople, relationships: treeRelationships, missingLinks };
  }

  detectMissingFamilyLinks(personIds: string[], rels: Array<{ fromPersonId: string; toPersonId: string; familyRelationshipType: string | null }>, rootPersonId?: string): MissingLink[] {
    const missing: MissingLink[] = [];
    const seen = new Set<string>();

    const personIdSet = new Set(personIds);

    // Determine which people are "central" enough to warrant sibling/parent
    // suggestions: the root, the root's parents, the root's spouse(s), and
    // the root's children. This keeps suggestions focused on the immediate
    // family without flooding the tree with placeholders.
    const centralPeople = new Set<string>();
    if (rootPersonId && personIdSet.has(rootPersonId)) {
      centralPeople.add(rootPersonId);
      for (const r of rels) {
        if (!r.familyRelationshipType) continue;
        const t = r.familyRelationshipType;
        // root's parents
        if (r.toPersonId === rootPersonId && (t === "father" || t === "mother" || t === "parent")) {
          centralPeople.add(r.fromPersonId);
        }
        // root's children (root is parent of the other)
        if (r.fromPersonId === rootPersonId && (t === "father" || t === "mother" || t === "parent")) {
          centralPeople.add(r.toPersonId);
        }
        // root's spouse
        if (t === "spouse") {
          if (r.fromPersonId === rootPersonId) centralPeople.add(r.toPersonId);
          if (r.toPersonId === rootPersonId) centralPeople.add(r.fromPersonId);
        }
      }
    }

    for (const pid of personIds) {
      const personRels = rels.filter(r =>
        (r.fromPersonId === pid || r.toPersonId === pid) && r.familyRelationshipType
      );

      // asToTypes: relationship types where this person is the "to" person
      // meaning "fromPerson is [type] of this person"
      const asToTypes = personRels.filter(r => r.toPersonId === pid).map(r => r.familyRelationshipType!);
      const asFromTypes = personRels.filter(r => r.fromPersonId === pid).map(r => r.familyRelationshipType!);

      const hasFather = asToTypes.includes("father") || asToTypes.includes("parent");
      const hasMother = asToTypes.includes("mother") || asToTypes.includes("parent");
      const hasAnyParent = hasFather || hasMother;
      const hasGrandparent = asToTypes.some(t => t === "grandfather" || t === "grandmother" || t === "grandparent");
      const hasChildren = asFromTypes.some(t => t === "father" || t === "mother" || t === "parent") ||
        asToTypes.some(t => t === "child" || t === "son" || t === "daughter");
      const hasSpouse = asFromTypes.includes("spouse") || asToTypes.includes("spouse");
      const hasSibling = personRels.some(r =>
        ["sibling", "brother", "sister", "half_sibling", "half_brother", "half_sister"].includes(r.familyRelationshipType!)
      );

      const isCentral = centralPeople.has(pid);
      const isParentInTree = hasChildren;

      // Suggest missing parents (e.g., Sarah/Wyatt's parents = grandparents of root)
      // for the root and anyone who is a parent in the tree. Previously we only
      // flagged a missing parent when the OTHER parent existed; now we also
      // surface them when neither parent is recorded so the user can fill them in.
      const shouldSuggestParents = pid === rootPersonId;
      if (shouldSuggestParents && !hasFather) {
        const key = `${pid}:father`;
        if (!seen.has(key) && personIdSet.has(pid)) {
          seen.add(key);
          missing.push({ personId: pid, missingRole: "father", context: `Father of person ${pid}`, relatedPersonId: pid });
        }
      }
      if (shouldSuggestParents && !hasMother) {
        const key = `${pid}:mother`;
        if (!seen.has(key) && personIdSet.has(pid)) {
          seen.add(key);
          missing.push({ personId: pid, missingRole: "mother", context: `Mother of person ${pid}`, relatedPersonId: pid });
        }
      }

      // Generation gap: grandparent exists but no intermediate parent
      if (hasGrandparent && !hasAnyParent) {
        const key = `${pid}:parent_gap`;
        if (!seen.has(key)) {
          seen.add(key);
          missing.push({ personId: pid, missingRole: "parent", context: `Missing parent between grandparent and person ${pid}`, relatedPersonId: pid });
        }
      }

      // Spouse missing: has children but no spouse
      if (hasChildren && !hasSpouse) {
        const key = `${pid}:spouse`;
        if (!seen.has(key)) {
          seen.add(key);
          missing.push({ personId: pid, missingRole: "spouse", context: `Spouse of person with children ${pid}`, relatedPersonId: pid });
        }
      }

      // Suggest siblings only for the root/selected person so the button is
      // always available (even after siblings already exist) and doesn't clutter
      // the tree for non-selected people.
      if (pid === rootPersonId) {
        const key = `${pid}:sibling`;
        if (!seen.has(key)) {
          seen.add(key);
          missing.push({ personId: pid, missingRole: "sibling", context: `Sibling of person ${pid}`, relatedPersonId: pid });
        }
      }
    }

    return missing;
  }

  // Lineage operations
  async createLineage(data: InsertLineage): Promise<Lineage> {
    const [inserted] = await db.insert(lineage).values(data).returning();
    meFamilyLabelsCache.clear();
    return inserted;
  }

  async deleteLineage(id: string): Promise<void> {
    await db.delete(lineage).where(eq(lineage.id, id));
    meFamilyLabelsCache.clear();
  }

  async updateLineage(id: string, data: Partial<InsertLineage>): Promise<Lineage | undefined> {
    const [updated] = await db
      .update(lineage)
      .set(data)
      .where(eq(lineage.id, id))
      .returning();
    meFamilyLabelsCache.clear();
    return updated || undefined;
  }

  async getLineageForPerson(personId: string): Promise<Lineage[]> {
    return db
      .select()
      .from(lineage)
      .where(
        or(
          eq(lineage.childId, personId),
          eq(lineage.parentId, personId)
        )
      );
  }

  async getAllLineage(): Promise<Lineage[]> {
    return db.select().from(lineage);
  }

  // Partnership operations
  async createPartnership(data: InsertPartnership): Promise<Partnership> {
    const person1Id = data.person1Id < data.person2Id ? data.person1Id : data.person2Id;
    const person2Id = data.person1Id < data.person2Id ? data.person2Id : data.person1Id;
    const [inserted] = await db
      .insert(partnerships)
      .values({ ...data, person1Id, person2Id })
      .returning();
    meFamilyLabelsCache.clear();
    return inserted;
  }

  async deletePartnership(id: string): Promise<void> {
    await db.delete(partnerships).where(eq(partnerships.id, id));
    meFamilyLabelsCache.clear();
  }

  async updatePartnership(id: string, data: Partial<InsertPartnership>): Promise<Partnership | undefined> {
    let updateData = { ...data };
    if (data.person1Id && data.person2Id) {
      const person1Id = data.person1Id < data.person2Id ? data.person1Id : data.person2Id;
      const person2Id = data.person1Id < data.person2Id ? data.person2Id : data.person1Id;
      updateData.person1Id = person1Id;
      updateData.person2Id = person2Id;
    }
    const [updated] = await db
      .update(partnerships)
      .set(updateData)
      .where(eq(partnerships.id, id))
      .returning();
    meFamilyLabelsCache.clear();
    return updated || undefined;
  }

  async getPartnershipsForPerson(personId: string): Promise<Partnership[]> {
    return db
      .select()
      .from(partnerships)
      .where(
        or(
          eq(partnerships.person1Id, personId),
          eq(partnerships.person2Id, personId)
        )
      );
  }

  async getAllPartnerships(): Promise<Partnership[]> {
    return db.select().from(partnerships);
  }

  async getPeopleByLastName(lastName: string): Promise<Person[]> {
    // Escape ILIKE special characters: backslash first, then wildcards
    const escapedName = lastName
      .replace(/\\/g, '\\\\')
      .replace(/%/g, '\\%')
      .replace(/_/g, '\\_');
    return db.select().from(people).where(ilike(people.lastName, escapedName));
  }

  async getSuggestedFamilyConnections(personId: string): Promise<SuggestedFamilyConnection[]> {
    const person = await db.select().from(people).where(eq(people.id, personId)).then(r => r[0]);
    if (!person) return [];

    const existingRels = await db
      .select()
      .from(relationships)
      .where(or(eq(relationships.fromPersonId, personId), eq(relationships.toPersonId, personId)));

    const connectedIds = new Set(existingRels.map(r =>
      r.fromPersonId === personId ? r.toPersonId : r.fromPersonId
    ));
    connectedIds.add(personId);

    const suggestions: SuggestedFamilyConnection[] = [];

    if (person.lastName) {
      const sameLastName = await this.getPeopleByLastName(person.lastName);
      for (const p of sameLastName) {
        if (connectedIds.has(p.id)) continue;

        const confidence: "high" | "medium" | "low" = "low";
        const reason = `Same last name: ${person.lastName}`;

        suggestions.push({
          personId: p.id,
          firstName: p.firstName,
          lastName: p.lastName ?? "",
          suggestedRelationship: "sibling",
          confidence,
          reason,
        });
      }
    }

    return suggestions.slice(0, 20);
  }

  // Relationship type operations
  async getAllRelationshipTypes(): Promise<RelationshipType[]> {
    const cached = relationshipTypesCache.get('all');
    if (cached) return cached;
    
    const result = await db.select().from(relationshipTypes);
    relationshipTypesCache.set('all', result);
    return result;
  }

  async getRelationshipTypeById(id: string): Promise<RelationshipType | undefined> {
    const all = await this.getAllRelationshipTypes();
    return all.find((t) => t.id === id);
  }

  async createRelationshipType(relationshipType: InsertRelationshipType): Promise<RelationshipType> {
    const [created] = await db
      .insert(relationshipTypes)
      .values(relationshipType)
      .returning();
    relationshipTypesCache.invalidate('all');
    return created;
  }

  async updateRelationshipType(
    id: string,
    relationshipType: Partial<InsertRelationshipType>
  ): Promise<RelationshipType | undefined> {
    const [updated] = await db
      .update(relationshipTypes)
      .set(relationshipType)
      .where(eq(relationshipTypes.id, id))
      .returning();
    relationshipTypesCache.invalidate('all');
    return updated || undefined;
  }

  async deleteRelationshipType(id: string): Promise<void> {
    await db.delete(relationshipTypes).where(eq(relationshipTypes.id, id));
    relationshipTypesCache.invalidate('all');
  }

  // Interaction type operations
  async getAllInteractionTypes(): Promise<InteractionType[]> {
    const cached = interactionTypesCache.get('all');
    if (cached) return cached;
    
    const result = await db.select().from(interactionTypes);
    interactionTypesCache.set('all', result);
    return result;
  }

  async getInteractionTypeById(id: string): Promise<InteractionType | undefined> {
    const all = await this.getAllInteractionTypes();
    return all.find((t) => t.id === id);
  }

  async createInteractionType(interactionType: InsertInteractionType): Promise<InteractionType> {
    const [created] = await db
      .insert(interactionTypes)
      .values(interactionType)
      .returning();
    interactionTypesCache.invalidate('all');
    return created;
  }

  async updateInteractionType(
    id: string,
    interactionType: Partial<InsertInteractionType>
  ): Promise<InteractionType | undefined> {
    const [updated] = await db
      .update(interactionTypes)
      .set(interactionType)
      .where(eq(interactionTypes.id, id))
      .returning();
    interactionTypesCache.invalidate('all');
    return updated || undefined;
  }

  async deleteInteractionType(id: string): Promise<void> {
    await db.delete(interactionTypes).where(eq(interactionTypes.id, id));
    interactionTypesCache.invalidate('all');
  }

  async removeDuplicateRelationshipAndInteractionTypes(): Promise<{ deletedRelationshipTypes: number; deletedInteractionTypes: number }> {
    // Shared helper: group types by lowercase name, keep oldest, reassign refs, delete dupes
    async function dedup<T extends { id: string; name: string; createdAt: Date | null }>(
      allTypes: T[],
      typeTable: any,
      refTable: any,
      refColumn: any,
    ): Promise<number> {
      const groups = new Map<string, T[]>();
      for (const t of allTypes) {
        const key = t.name.trim().toLowerCase();
        (groups.get(key) ?? (groups.set(key, []), groups.get(key)!)).push(t);
      }
      let deleted = 0;
      for (const group of groups.values()) {
        if (group.length <= 1) continue;
        group.sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
        const keptId = group[0].id;
        const dupeIds = group.slice(1).map(t => t.id);
        // Reassign all references to the kept type
        await db.update(refTable).set({ typeId: keptId }).where(inArray(refColumn, dupeIds));
        // Delete duplicate types
        await db.delete(typeTable).where(inArray(typeTable.id, dupeIds));
        deleted += dupeIds.length;
      }
      return deleted;
    }

    const [allRelTypes, allIntTypes] = await Promise.all([
      db.select().from(relationshipTypes),
      db.select().from(interactionTypes),
    ]);

    const deletedRelationshipTypes = await dedup(allRelTypes, relationshipTypes, relationships, relationships.typeId);
    const deletedInteractionTypes = await dedup(allIntTypes, interactionTypes, interactions, interactions.typeId);

    if (deletedRelationshipTypes > 0) relationshipTypesCache.invalidate('all');
    if (deletedInteractionTypes > 0) interactionTypesCache.invalidate('all');

    return { deletedRelationshipTypes, deletedInteractionTypes };
  }

  async correctPhoneNumberSchema(): Promise<{ corrected: number }> {
    const allPeople = await db.select().from(people);
    let corrected = 0;
    for (const p of allPeople) {
      if (p.phone) {
        const cleaned = cleanPhoneNumberForStorage(p.phone);
        if (cleaned !== p.phone) {
          await db
            .update(people)
            .set({ phone: cleaned })
            .where(eq(people.id, p.id));
          corrected++;
          void syncEntityInBackground("person", p.id);
        }
      }
    }
    return { corrected };
  }

  // User operations
  async getUser(id: number): Promise<User | undefined> {
    const key = String(id);
    const cached = userCache.get(key);
    if (cached) return cached;

    const [user] = await db.select().from(users).where(eq(users.id, id));
    if (user) {
      userCache.set(key, user);
      userByUsernameCache.set(user.username.toLowerCase(), user);
    }
    return user || undefined;
  }

  async getUserByUsername(username: string): Promise<User | undefined> {
    const key = username.toLowerCase();
    const cached = userByUsernameCache.get(key);
    if (cached) return cached;

    const [user] = await db.select().from(users).where(eq(users.username, username));
    if (user) {
      userCache.set(String(user.id), user);
      userByUsernameCache.set(key, user);
    }
    return user || undefined;
  }

  async getAllUsers(): Promise<User[]> {
    return await db.select().from(users);
  }

  async createUser(insertUser: InsertUser): Promise<User> {
    const [user] = await db.insert(users).values(insertUser).returning();
    if (user) {
      userCache.set(String(user.id), user);
      userByUsernameCache.set(user.username.toLowerCase(), user);
    }
    return user;
  }

  async updateUser(id: number, userData: Partial<InsertUser>): Promise<User | undefined> {
    // Drop the pre-update username entry too, or a renamed user stays
    // reachable under the old name until the TTL lapses.
    const previous = userCache.get(String(id));
    const [user] = await db
      .update(users)
      .set(userData)
      .where(eq(users.id, id))
      .returning();

    userCache.invalidate(String(id));
    if (previous) userByUsernameCache.invalidate(previous.username.toLowerCase());
    if (user) {
      userByUsernameCache.invalidate(user.username.toLowerCase());
      userCache.set(String(user.id), user);
      userByUsernameCache.set(user.username.toLowerCase(), user);
    }
    return user || undefined;
  }

  /** Removes an account (only used to roll back a failed setup). */
  async deleteUser(id: number): Promise<void> {
    const user = userCache.get(String(id));
    if (user) {
      userByUsernameCache.invalidate(user.username.toLowerCase());
    }
    userCache.invalidate(String(id));
    await db.delete(users).where(eq(users.id, id));
  }

  async getUserCount(): Promise<number> {
    const result = await db.select({ count: sql<number>`count(*)` }).from(users);
    return Number(result[0].count);
  }

  async getMePersonId(): Promise<string | null> {
    return this.getAppSetting(ME_PERSON_ID_KEY);
  }

  async setMePersonId(personId: string): Promise<void> {
    await this.setAppSetting(ME_PERSON_ID_KEY, personId);
    meFamilyLabelsCache.clear();
    meSocialAccountIdsCache.clear();
  }

  async updateMePerson(personData: Partial<InsertPerson>): Promise<void> {
    const meId = await this.getMePersonId();
    if (!meId) return;
    const data = { ...personData };
    if (data.phone !== undefined) {
      data.phone = cleanPhoneNumberForStorage(data.phone);
    }
    await db.update(people).set(data).where(eq(people.id, meId));
    meSocialAccountIdsCache.invalidate(meId);
  }

  async getMePerson(): Promise<PersonWithRelations | undefined> {
    const meId = await this.getMePersonId();
    return meId ? this.getPersonById(meId) : undefined;
  }

  async getMeSocialAccountIds(): Promise<string[]> {
    const meId = await this.getMePersonId();
    if (!meId) return [];
    const cached = meSocialAccountIdsCache.get(meId);
    if (cached) return cached;
    const [row] = await db
      .select({ socialAccountUuids: people.socialAccountUuids })
      .from(people)
      .where(eq(people.id, meId));
    const ids = row?.socialAccountUuids ?? [];
    meSocialAccountIdsCache.set(meId, ids);
    return ids;
  }

  async getAllImageUrls(): Promise<Array<{ table: string; id: string; column: string; url: string }>> {
    const results: Array<{ table: string; id: string; column: string; url: string }> = [];

    const [
      peopleRows,
      noteRows,
      interactionRows,
      groupRows,
      socialAccountRows,
      versionRows,
      historyRows,
      faceRows,
      postRows,
    ] = await Promise.all([
      db.select({ id: people.id, imageUrl: people.imageUrl }).from(people),
      db.select({ id: notes.id, imageUrl: notes.imageUrl }).from(notes),
      db.select({ id: interactions.id, imageUrl: interactions.imageUrl }).from(interactions),
      db.select({ id: groups.id, imageUrl: groups.imageUrl }).from(groups),
      db.select({ id: socialAccounts.id, imageUrl: socialAccounts.imageUrl }).from(socialAccounts),
      db.select({ id: socialProfileVersions.id, imageUrl: socialProfileVersions.imageUrl }).from(socialProfileVersions),
      db.select({ id: socialAccountHistory.id, previousImageUrl: socialAccountHistory.previousImageUrl }).from(socialAccountHistory),
      db.select({ id: faces.id, s3Url: faces.s3Url }).from(faces),
      db.select({ id: socialAccountPosts.id, content: socialAccountPosts.content, videoUrl: sql<string | null>`${socialAccountPosts.metadata}->>'videoUrl'`, videoUrls: sql<(string | null)[] | null>`${socialAccountPosts.metadata}->'videoUrls'` }).from(socialAccountPosts),
    ]);

    for (const row of peopleRows) {
      if (row.imageUrl) results.push({ table: "people", id: row.id, column: "imageUrl", url: row.imageUrl });
    }

    for (const row of noteRows) {
      if (row.imageUrl) results.push({ table: "notes", id: row.id, column: "imageUrl", url: row.imageUrl });
    }

    for (const row of interactionRows) {
      if (row.imageUrl) results.push({ table: "interactions", id: row.id, column: "imageUrl", url: row.imageUrl });
    }

    for (const row of groupRows) {
      if (row.imageUrl) results.push({ table: "groups", id: row.id, column: "imageUrl", url: row.imageUrl });
    }

    for (const row of socialAccountRows) {
      if (row.imageUrl) results.push({ table: "social_accounts", id: row.id, column: "imageUrl", url: row.imageUrl });
    }

    for (const row of versionRows) {
      if (row.imageUrl) results.push({ table: "social_profile_versions", id: row.id, column: "imageUrl", url: row.imageUrl });
    }

    for (const row of historyRows) {
      if (row.previousImageUrl) results.push({ table: "social_account_history", id: row.id, column: "previousImageUrl", url: row.previousImageUrl });
    }

    for (const row of faceRows) {
      if (row.s3Url) results.push({ table: "faces", id: row.id, column: "s3Url", url: row.s3Url });
    }

    // Posts hold a JSON array of image urls in `content` and an optional
    // video urls under metadata.videoUrls (per slide) and videoUrl (the first slide's); report one entry per url.
    for (const row of postRows) {
      if (row.content) {
        try {
          const urls = JSON.parse(row.content);
          if (Array.isArray(urls)) {
            for (const url of urls) {
              if (typeof url === "string" && url) results.push({ table: "social_account_posts", id: row.id, column: "content", url });
            }
          }
        } catch {
          // Not a JSON array; nothing to transfer.
        }
      }
      const videoUrls = new Set([row.videoUrl, ...(Array.isArray(row.videoUrls) ? row.videoUrls : [])]);
      for (const url of videoUrls) {
        if (typeof url === "string" && url) results.push({ table: "social_account_posts", id: row.id, column: "videoUrl", url });
      }
    }

    return results;
  }

  async updateImageUrl(table: string, id: string, column: string, oldUrl: string, newUrl: string | null): Promise<void> {
    if (newUrl === null && (table === "faces" || table === "social_account_posts")) {
      throw new Error(`${table}.${column} cannot be cleared`);
    }
    switch (table) {
      case "people":
        await db.update(people).set({ imageUrl: newUrl }).where(eq(people.id, id));
        break;
      case "notes":
        await db.update(notes).set({ imageUrl: newUrl }).where(eq(notes.id, id));
        break;
      case "interactions":
        await db.update(interactions).set({ imageUrl: newUrl }).where(eq(interactions.id, id));
        break;
      case "groups":
        await db.update(groups).set({ imageUrl: newUrl }).where(eq(groups.id, id));
        break;
      case "social_accounts":
        await db.update(socialAccounts).set({ imageUrl: newUrl }).where(eq(socialAccounts.id, id));
        break;
      case "social_profile_versions":
        await db.update(socialProfileVersions).set({ imageUrl: newUrl }).where(eq(socialProfileVersions.id, id));
        break;
      case "social_account_history":
        await db.update(socialAccountHistory).set({ previousImageUrl: newUrl }).where(eq(socialAccountHistory.id, id));
        break;
      case "faces":
        await db.update(faces).set({ s3Url: newUrl! }).where(eq(faces.id, id));
        break;
      case "social_account_posts":
        // A post can hold several urls that transfer concurrently, so rewrite
        // in SQL rather than read-modify-write to avoid losing updates.
        if (column === "videoUrl") {
          await db
            .update(socialAccountPosts)
            // The url may be in videoUrl and videoUrls both; rewrite every occurrence.
            .set({ metadata: sql`replace(${socialAccountPosts.metadata}::text, to_json(${oldUrl}::text)::text, to_json(${newUrl!}::text)::text)::jsonb` })
            .where(eq(socialAccountPosts.id, id));
        } else {
          await db
            .update(socialAccountPosts)
            .set({ content: sql`replace(${socialAccountPosts.content}, ${oldUrl}, ${newUrl!})` })
            .where(eq(socialAccountPosts.id, id));
        }
        break;
    }
  }

  // API Key operations
  async getAllApiKeys(userId: number): Promise<ApiKey[]> {
    return await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.userId, userId));
  }

  async getApiKeyByKey(key: string): Promise<ApiKey | undefined> {
    const [apiKey] = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.key, key));
    return apiKey || undefined;
  }

  async createApiKey(insertApiKey: InsertApiKey): Promise<ApiKey> {
    const [apiKey] = await db
      .insert(apiKeys)
      .values(insertApiKey)
      .returning();
    return apiKey;
  }

  async deleteApiKey(id: string, userId: number): Promise<boolean> {
    const result = await db
      .delete(apiKeys)
      .where(and(eq(apiKeys.id, id), eq(apiKeys.userId, userId)))
      .returning({ id: apiKeys.id });
    return result.length > 0;
  }

  async updateApiKeyLastUsed(id: string): Promise<void> {
    await db
      .update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(apiKeys.id, id));
  }

  // SSO Config operations
  async getSsoConfig(userId: number): Promise<SsoConfig | undefined> {
    const [config] = await db
      .select()
      .from(ssoConfig)
      .where(eq(ssoConfig.userId, userId));
    return config || undefined;
  }

  async createSsoConfig(insertConfig: InsertSsoConfig): Promise<SsoConfig> {
    const [config] = await db
      .insert(ssoConfig)
      .values(insertConfig)
      .returning();
    return config;
  }

  async updateSsoConfig(userId: number, updateData: Partial<InsertSsoConfig>): Promise<SsoConfig | undefined> {
    const [config] = await db
      .update(ssoConfig)
      .set({ ...updateData, updatedAt: new Date() })
      .where(eq(ssoConfig.userId, userId))
      .returning();
    return config || undefined;
  }

  async deleteSsoConfig(userId: number): Promise<void> {
    await db.delete(ssoConfig).where(eq(ssoConfig.userId, userId));
  }

  async getUserBySsoEmail(ssoEmail: string): Promise<User | undefined> {
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.ssoEmail, ssoEmail));
    return user || undefined;
  }

  // Extension session operations
  async getExtensionSessionByToken(tokenHash: string): Promise<ExtensionSession | undefined> {
    const [session] = await db
      .select()
      .from(extensionSessions)
      .where(eq(extensionSessions.sessionToken, tokenHash));
    return session || undefined;
  }

  async createExtensionSession(insertSession: InsertExtensionSession): Promise<ExtensionSession> {
    const [session] = await db
      .insert(extensionSessions)
      .values(insertSession)
      .returning();
    return session;
  }

  async deleteExtensionSession(id: string, userId: number): Promise<boolean> {
    const result = await db
      .delete(extensionSessions)
      .where(and(eq(extensionSessions.id, id), eq(extensionSessions.userId, userId)))
      .returning({ id: extensionSessions.id });
    return result.length > 0;
  }

  async updateExtensionSessionLastAccessed(id: string): Promise<void> {
    await db
      .update(extensionSessions)
      .set({ lastAccessedAt: new Date() })
      .where(eq(extensionSessions.id, id));
  }

  async updateExtensionSessionToken(id: string, tokenHash: string): Promise<void> {
    await db
      .update(extensionSessions)
      .set({ sessionToken: tokenHash })
      .where(eq(extensionSessions.id, id));
  }

  // Extension auth code operations
  async getExtensionAuthCode(userId: number): Promise<ExtensionAuthCode | undefined> {
    const [code] = await db
      .select()
      .from(extensionAuthCodes)
      .where(eq(extensionAuthCodes.userId, userId));
    return code || undefined;
  }

  async upsertExtensionAuthCode(insertCode: InsertExtensionAuthCode): Promise<ExtensionAuthCode> {
    const [code] = await db
      .insert(extensionAuthCodes)
      .values(insertCode)
      .onConflictDoUpdate({
        target: extensionAuthCodes.userId,
        set: {
          code: insertCode.code,
          expiresAt: insertCode.expiresAt,
        },
      })
      .returning();
    return code;
  }

  async deleteExpiredExtensionAuthCodes(): Promise<void> {
    await db
      .delete(extensionAuthCodes)
      .where(lt(extensionAuthCodes.expiresAt, new Date()));
  }

  async getExtensionAuthCodeByCode(code: string): Promise<ExtensionAuthCode | undefined> {
    const [authCode] = await db
      .select()
      .from(extensionAuthCodes)
      .where(eq(extensionAuthCodes.code, code));
    return authCode || undefined;
  }

  async deleteExtensionAuthCodeByUserId(userId: number): Promise<void> {
    await db
      .delete(extensionAuthCodes)
      .where(eq(extensionAuthCodes.userId, userId));
  }

  async getAllExtensionSessions(): Promise<ExtensionSession[]> {
    return await db.select().from(extensionSessions);
  }

  async getExtensionSessionsByUserId(userId: number): Promise<ExtensionSession[]> {
    return await db
      .select()
      .from(extensionSessions)
      .where(eq(extensionSessions.userId, userId));
  }

  // Group operations
  async getAllGroups(searchQuery?: string): Promise<any[]> {
    const groupsList = await (searchQuery
      ? db.select().from(groups).where(ilike(groups.name, `%${escapeLike(searchQuery)}%`))
      : db.select().from(groups));

    // Fetch social accounts counts for all groups
    const saCounts = await db
      .select({
        groupId: socialAccounts.groupId,
        count: sql<number>`count(*)::int`,
      })
      .from(socialAccounts)
      .where(isNotNull(socialAccounts.groupId))
      .groupBy(socialAccounts.groupId);

    const countMap = new Map<string, number>();
    for (const row of saCounts) {
      if (row.groupId) countMap.set(row.groupId, row.count);
    }

    return groupsList.map(g => ({
      ...g,
      socialAccountCount: countMap.get(g.id) || 0,
    }));
  }

  async getGroupById(id: string): Promise<any> {
    const [group] = await db
      .select()
      .from(groups)
      .where(eq(groups.id, id));
    if (!group) return undefined;

    // Run all independent queries in parallel
    const [groupNotesList, memberDetails, groupInteractions, groupSubGroups, groupSocialAccounts] = await Promise.all([
      db.select().from(groupNotes).where(eq(groupNotes.groupId, id)),
      group.members && group.members.length > 0
        ? db
            .select()
            .from(people)
            .where(
              and(
                inArray(people.id, group.members),
              )
            )
        : Promise.resolve([]),
      db
        .select()
        .from(interactions)
        .where(
          and(
            arrayContains(interactions.groupIds, [id]),
          )
        ),
      db.select().from(subGroups).where(eq(subGroups.groupId, id)),
      this.getSocialAccountsByGroup(id),
    ]);

    return {
      ...group,
      notes: groupNotesList,
      memberDetails,
      interactions: groupInteractions,
      subGroups: groupSubGroups,
      socialAccountCount: groupSocialAccounts.length,
      socialAccounts: groupSocialAccounts,
    };
  }

  async createGroup(insertGroup: InsertGroup): Promise<Group> {
    const [group] = await db.insert(groups).values(insertGroup).returning();
    return group;
  }

  async updateGroup(
    id: string,
    groupData: Partial<InsertGroup>
  ): Promise<Group | undefined> {
    const [group] = await db
      .update(groups)
      .set(groupData)
      .where(eq(groups.id, id))
      .returning();
    return group || undefined;
  }

  async deleteGroup(id: string): Promise<void> {
    // Remove group from all interactions
    await this.removeGroupFromInteractions(id);
    
    // Delete group (cascade will handle group notes and sub groups)
    await db.delete(groups).where(eq(groups.id, id));
  }

  // Sub group operations
  async getAllSubGroups(): Promise<SubGroup[]> {
    return await db
      .select({
        id: subGroups.id,
        groupId: subGroups.groupId,
        name: subGroups.name,
        color: subGroups.color,
        members: subGroups.members,
        createdAt: subGroups.createdAt,
      })
      .from(subGroups)
      .innerJoin(groups, eq(subGroups.groupId, groups.id))
      ;
  }

  async getSubGroupsByGroupId(groupId: string): Promise<SubGroup[]> {
    const parent = await this.getGroupById(groupId);
    if (!parent) return [];
    return await db.select().from(subGroups).where(eq(subGroups.groupId, groupId));
  }

  async getSubGroupById(id: string): Promise<(SubGroup & { parentGroup?: Group; memberDetails?: Person[] }) | undefined> {
    const [subGroup] = await db.select().from(subGroups).where(eq(subGroups.id, id));
    if (!subGroup) return undefined;

    const parentGroup = await this.getGroupById(subGroup.groupId);
    if (!parentGroup) return undefined;

    let memberDetails: Person[] = [];
    if (subGroup.members && subGroup.members.length > 0) {
      memberDetails = await db
        .select()
        .from(people)
        .where(
          and(
            inArray(people.id, subGroup.members),
          )
        );
    }

    return {
      ...subGroup,
      parentGroup,
      memberDetails,
    };
  }

  async createSubGroup(insertSubGroup: InsertSubGroup): Promise<SubGroup> {
    const [subGroup] = await db.insert(subGroups).values(insertSubGroup).returning();
    return subGroup;
  }

  async updateSubGroup(
    id: string,
    subGroupData: Partial<InsertSubGroup>
  ): Promise<SubGroup | undefined> {
    const [subGroup] = await db
      .update(subGroups)
      .set(subGroupData)
      .where(eq(subGroups.id, id))
      .returning();
    return subGroup || undefined;
  }

  async deleteSubGroup(id: string): Promise<void> {
    await db.delete(subGroups).where(eq(subGroups.id, id));
  }

  async getSubGroupsByPersonId(personId: string): Promise<SubGroup[]> {
    const targetPerson = await this.getPersonById(personId);
    if (!targetPerson) return [];
    return await db
      .select({
        id: subGroups.id,
        groupId: subGroups.groupId,
        name: subGroups.name,
        color: subGroups.color,
        members: subGroups.members,
        createdAt: subGroups.createdAt,
      })
      .from(subGroups)
      .innerJoin(groups, eq(subGroups.groupId, groups.id))
      .where(
        and(
          sql`${personId} = ANY(${subGroups.members})`,
        )
      );
  }

  // Group note operations
  async createGroupNote(insertGroupNote: InsertGroupNote): Promise<GroupNote> {
    const [groupNote] = await db.insert(groupNotes).values(insertGroupNote).returning();
    return groupNote;
  }

  async deleteGroupNote(id: string): Promise<void> {
    await db.delete(groupNotes).where(eq(groupNotes.id, id));
  }

  // Social graph operations
  /**
   * With `connectionPairs` (the Connections view) the graph is built from who
   * interacts instead of who follows: each pair stands in as a mutual follow, so
   * every filter and mode below works unchanged, and the links come back
   * carrying each direction's strength.
   */
  async getSocialGraph(settings: SocialGraphSettings, connectionPairs?: ConnectionPair[]): Promise<SocialGraphData> {
    const [allAccounts, allTypes, realFollows] = await Promise.all([
      db
        .select({
          id: socialAccounts.id,
          username: socialAccounts.username,
          nickname: socialAccounts.nickname,
          typeId: socialAccounts.typeId,
          ownerUuid: socialAccounts.ownerUuid,
        })
        .from(socialAccounts)
        .where(visibleAccount),
      db
        .select({
          id: socialAccountTypes.id,
          color: socialAccountTypes.color,
        })
        .from(socialAccountTypes),
      connectionPairs
        ? Promise.resolve([])
        : db
            .select({
              followerId: socialFollows.followerId,
              followedId: socialFollows.followedId,
            })
            .from(socialFollows),
    ]);
    const allFollows: { followerId: string; followedId: string }[] = connectionPairs
      ? connectionPairs.flatMap(p => [{ followerId: p.a, followedId: p.b }, { followerId: p.b, followedId: p.a }])
      : realFollows;

    const typeColorMap = new Map<string, string>();
    allTypes.forEach(t => {
      if (t.color) typeColorMap.set(t.id, t.color);
    });

    const followingMap = new Map<string, string[]>();
    allFollows.forEach(edge => {
      const list = followingMap.get(edge.followerId);
      if (list) list.push(edge.followedId);
      else followingMap.set(edge.followerId, [edge.followedId]);
    });

    const allAccountIds = new Set(allAccounts.map(a => a.id));

    type AccountWithFollowing = (typeof allAccounts)[number] & { following: string[] | null };
    const accountsWithFollowing: AccountWithFollowing[] = allAccounts.map(a => ({
      ...a,
      following: followingMap.get(a.id) || null,
    }));

    const directConnectionsMap = new Map<string, Set<string>>();
    accountsWithFollowing.forEach(a => directConnectionsMap.set(a.id, new Set()));

    accountsWithFollowing.forEach(account => {
      if (account.following) {
        account.following.forEach(followedId => {
          if (allAccountIds.has(followedId)) {
            directConnectionsMap.get(account.id)!.add(followedId);
            directConnectionsMap.get(followedId)!.add(account.id);
          }
        });
      }
    });

    const uniqueConnectionCounts = new Map<string, number>();
    directConnectionsMap.forEach((peers, id) => {
      uniqueConnectionCounts.set(id, peers.size);
    });

    let filtered = accountsWithFollowing;

    const isSingleHighlightActive = settings.mode === 'single-highlight' && !!settings.singleHighlightAccountId;

    if (!isSingleHighlightActive) {
      if (settings.hideOrphans) {
        filtered = filtered.filter(a => (uniqueConnectionCounts.get(a.id) || 0) > 0);
      }

      if (settings.minConnections > 0) {
        filtered = filtered.filter(a => (uniqueConnectionCounts.get(a.id) || 0) >= settings.minConnections);
      }
    }

    if (!isSingleHighlightActive && settings.limitExtras && settings.minConnections < 2) {
      const safeIds = new Set<string>();
      const extraIds = new Set<string>();
      filtered.forEach(a => {
        if ((uniqueConnectionCounts.get(a.id) || 0) >= 2) {
          safeIds.add(a.id);
        } else {
          extraIds.add(a.id);
        }
      });

      const filteredIds = new Set(filtered.map(a => a.id));
      const claimedExtras = new Set<string>();

      const sortedSafeIds = Array.from(safeIds).sort();
      sortedSafeIds.forEach(safeId => {
        const peers = directConnectionsMap.get(safeId) || new Set();
        const sortedPeers = Array.from(peers).filter(id => filteredIds.has(id)).sort();
        let claimed = 0;
        sortedPeers.forEach(peerId => {
          if (claimed >= settings.maxExtras) return;
          if (extraIds.has(peerId) && !claimedExtras.has(peerId)) {
            claimedExtras.add(peerId);
            claimed++;
          }
        });
      });

      filtered = filtered.filter(a => safeIds.has(a.id) || claimedExtras.has(a.id));
    }

    if (settings.highlightedAccountId && settings.mode !== 'single-highlight' && settings.mode !== 'multi-highlight') {
      const connectedIds = new Set<string>([settings.highlightedAccountId]);
      const highlightedAccount = filtered.find(a => a.id === settings.highlightedAccountId);

      filtered.forEach(a => {
        if (a.following?.includes(settings.highlightedAccountId!)) {
          connectedIds.add(a.id);
        }
      });

      if (highlightedAccount?.following) {
        const filteredIds = new Set(filtered.map(a => a.id));
        highlightedAccount.following.forEach(id => {
          if (filteredIds.has(id)) connectedIds.add(id);
        });
      }

      filtered = filtered.filter(a => connectedIds.has(a.id));
    }

    if (settings.mode === 'single-highlight' && settings.singleHighlightAccountId) {
      const targetId = settings.singleHighlightAccountId;
      const connectedIds = new Set<string>([targetId]);
      const filteredIds = new Set(filtered.map(a => a.id));

      const targetAccount = filtered.find(a => a.id === targetId);
      if (targetAccount?.following) {
        targetAccount.following.forEach(id => {
          if (filteredIds.has(id)) connectedIds.add(id);
        });
      }
      filtered.forEach(a => {
        if (a.following?.includes(targetId)) {
          connectedIds.add(a.id);
        }
      });

      filtered = filtered.filter(a => connectedIds.has(a.id));

      if (settings.singleRemoveExtras) {
        const neighborIds = new Set(connectedIds);
        neighborIds.delete(targetId);
        const neighborLinkCount = new Map<string, number>();
        neighborIds.forEach(id => neighborLinkCount.set(id, 0));

        filtered.forEach(account => {
          if (account.id === targetId) return;
          if (account.following) {
            account.following.forEach(followedId => {
              if (neighborIds.has(account.id) && connectedIds.has(followedId) && followedId !== targetId) {
                neighborLinkCount.set(account.id, (neighborLinkCount.get(account.id) || 0) + 1);
              }
              if (neighborIds.has(followedId) && connectedIds.has(account.id) && account.id !== targetId) {
                neighborLinkCount.set(followedId, (neighborLinkCount.get(followedId) || 0) + 1);
              }
            });
          }
        });

        filtered = filtered.filter(a => {
          if (a.id === targetId) return true;
          return (neighborLinkCount.get(a.id) || 0) > 0;
        });
      }
    }

    if (settings.mode === 'multi-highlight' && settings.multiHighlightAccountIds && settings.multiHighlightAccountIds.length >= 2) {
      const selectedIds = new Set(settings.multiHighlightAccountIds);
      const filteredIds = new Set(filtered.map(a => a.id));
      const relevantIds = new Set<string>(selectedIds);

      selectedIds.forEach(selectedId => {
        const account = filtered.find(a => a.id === selectedId);
        if (account?.following) {
          account.following.forEach(followedId => {
            if (filteredIds.has(followedId)) {
              const followedAccount = filtered.find(a => a.id === followedId);
              if (followedAccount?.following) {
                for (const otherId of Array.from(selectedIds)) {
                  if (otherId !== selectedId && followedAccount.following.includes(otherId)) {
                    relevantIds.add(followedId);
                    break;
                  }
                }
              }
              if (selectedIds.has(followedId)) {
                relevantIds.add(followedId);
              }
            }
          });
        }
        filtered.forEach(a => {
          if (a.following?.includes(selectedId) && selectedIds.has(a.id)) {
            relevantIds.add(a.id);
          }
        });
      });

      selectedIds.forEach(selectedId => {
        const account = filtered.find(a => a.id === selectedId);
        if (account?.following) {
          account.following.forEach(followedId => {
            if (filteredIds.has(followedId)) relevantIds.add(followedId);
          });
        }
        filtered.forEach(a => {
          if (a.following?.includes(selectedId)) relevantIds.add(a.id);
        });
      });

      filtered = filtered.filter(a => relevantIds.has(a.id));
    }

    const accountIds = new Set(filtered.map(a => a.id));
    const filteredMap = new Map(filtered.map(a => [a.id, a]));

    const ownerIds = Array.from(new Set(filtered.map(a => a.ownerUuid).filter((u): u is string => !!u)));
    const ownerRows = ownerIds.length
      ? await db
          .select({ id: people.id, firstName: people.firstName, lastName: people.lastName, imageUrl: people.imageUrl })
          .from(people)
          .where(inArray(people.id, ownerIds))
      : [];
    const ownerMap = new Map<string, { id: string; firstName: string; lastName: string; imageUrl: string | null }>();
    ownerRows.forEach(o => ownerMap.set(o.id, o));

    let nodes: SocialGraphNode[] = filtered.map(a => {
      const owner = a.ownerUuid ? ownerMap.get(a.ownerUuid) : undefined;
      return {
        id: a.id,
        name: a.nickname || a.username,
        typeColor: (a.typeId ? typeColorMap.get(a.typeId) : null) || '#10b981',
        connectionCount: uniqueConnectionCounts.get(a.id) || 0,
        val: 10,
        size: 50,
        ownerPersonId: owner?.id ?? null,
        ownerName: owner ? `${owner.firstName} ${owner.lastName}` : null,
        ownerImageUrl: owner?.imageUrl ?? null,
      };
    });

    let links: SocialGraphLink[] = [];
    const mutualPairs = new Set<string>();

    filtered.forEach(account => {
      if (account.following) {
        account.following.forEach(followedId => {
          if (!accountIds.has(followedId)) return;

          const followedAccount = filteredMap.get(followedId);
          const isMutual = followedAccount?.following?.includes(account.id) || false;

          if (isMutual) {
            const pairKey = [account.id, followedId].sort().join('-');
            if (mutualPairs.has(pairKey)) return;
            mutualPairs.add(pairKey);
            links.push({ source: account.id, target: followedId, mutual: true });
          } else {
            links.push({ source: account.id, target: followedId, mutual: false });
          }
        });
      }
    });

    if (settings.mode === 'blob') {
      const nodeLinkCount = new Map<string, number>();
      nodes.forEach(n => nodeLinkCount.set(n.id, 0));
      links.forEach(l => {
        const src = typeof l.source === 'string' ? l.source : (l.source as any).id;
        const tgt = typeof l.target === 'string' ? l.target : (l.target as any).id;
        nodeLinkCount.set(src, (nodeLinkCount.get(src) || 0) + 1);
        nodeLinkCount.set(tgt, (nodeLinkCount.get(tgt) || 0) + 1);
      });

      const singleConnectionNodes = nodes.filter(n => (nodeLinkCount.get(n.id) || 0) === 1);
      const mergedInto = new Map<string, string>();

      const nodeLinkIndex = new Map<string, SocialGraphLink>();
      links.forEach(l => {
        const src = typeof l.source === 'string' ? l.source : (l.source as any).id;
        const tgt = typeof l.target === 'string' ? l.target : (l.target as any).id;
        if (!nodeLinkIndex.has(src)) nodeLinkIndex.set(src, l);
        if (!nodeLinkIndex.has(tgt)) nodeLinkIndex.set(tgt, l);
      });

      for (const singleNode of singleConnectionNodes) {
        const connectedLink = nodeLinkIndex.get(singleNode.id);
        if (!connectedLink) continue;

        const src = typeof connectedLink.source === 'string' ? connectedLink.source : (connectedLink.source as any).id;
        const tgt = typeof connectedLink.target === 'string' ? connectedLink.target : (connectedLink.target as any).id;
        const partnerId = src === singleNode.id ? tgt : src;
        const partnerLinkCount = nodeLinkCount.get(partnerId) || 0;

        if (partnerLinkCount > 1) {
          mergedInto.set(singleNode.id, partnerId);
        }
      }

      const removedIds = new Set(mergedInto.keys());

      const nodeMap = new Map(nodes.map(n => [n.id, n]));
      for (const [removedId, absorberId] of Array.from(mergedInto.entries())) {
        const absorber = nodeMap.get(absorberId);
        if (absorber) {
          absorber.size += (settings.blobMergeMultiplier ?? 0.5);
          const removedNode = nodeMap.get(removedId);
          if (removedNode) {
            if (!absorber.mergedNames) absorber.mergedNames = [];
            absorber.mergedNames.push(removedNode.name);
          }
        }
      }

      nodes = nodes.filter(n => !removedIds.has(n.id));
      links = links.filter(l => {
        const src = typeof l.source === 'string' ? l.source : (l.source as any).id;
        const tgt = typeof l.target === 'string' ? l.target : (l.target as any).id;
        return !removedIds.has(src) && !removedIds.has(tgt);
      });
    }

    if (connectionPairs) {
      const pairByKey = new Map(connectionPairs.map(p => [`${p.a}|${p.b}`, p]));
      for (const l of links) {
        const forwardPair = pairByKey.get(`${l.source}|${l.target}`);
        const pair = forwardPair ?? pairByKey.get(`${l.target}|${l.source}`);
        if (!pair) continue;
        l.forward = forwardPair ? pair.ab : pair.ba;
        l.back = forwardPair ? pair.ba : pair.ab;
      }
    }

    return { nodes, links };
  }

  /**
   * Projects an account row into the shape every reader consumes.
   *
   * `currentProfile` used to be a row from social_profile_versions. Nothing writes
   * that table any more — applySnapshot, resolveScrapedAccounts and the image
   * pipeline all write these fields onto social_accounts directly — so it is derived
   * here instead. That keeps ~110 call sites across the client working unchanged
   * while leaving exactly one source of truth underneath them.
   *
   * The synthetic id is deliberately not a uuid: nothing reads it, and anything that
   * starts to should fail loudly rather than address a row that no longer exists.
   */
  private buildSocialAccountWithProfile(
    account: SocialAccount,
    state: SocialNetworkState | null
  ): SocialAccountWithCurrentProfile {
    return {
      ...account,
      currentProfile: {
        id: `derived:${account.id}`,
        socialAccountId: account.id,
        nickname: account.nickname,
        bio: account.bio,
        accountUrl: account.accountUrl,
        imageUrl: account.imageUrl,
        isHqImage: account.isHqImage ?? false,
        externalImageUrl: account.externalImageUrl,
        detectedAt: account.lastScrapedAt ?? account.internalAccountCreationDate,
        isCurrent: true,
      },
      latestState: state || null,
    };
  }

  // Social account operations
  async getAllSocialAccounts(searchQuery?: string, typeId?: string): Promise<SocialAccountWithCurrentProfile[]> {
    const conditions: (SQL | undefined)[] = [visibleAccount];
    
    if (searchQuery) {
      const query = `%${searchQuery}%`;
      conditions.push(
        or(
          ilike(socialAccounts.username, query),
          ilike(socialAccounts.nickname, query),
          ilike(socialAccounts.accountUrl, query)
        )
      );
    }
    
    if (typeId) {
      conditions.push(eq(socialAccounts.typeId, typeId));
    }


    const startQuery = searchQuery ? `${searchQuery}%` : null;

    let rows;
    if (conditions.length === 0) {
      rows = await db
        .select({
          account: socialAccounts,
        })
        .from(socialAccounts)
        .orderBy(socialAccounts.username);
    } else {
      const whereClause = conditions.length === 1 ? conditions[0] : and(...conditions);
      rows = await db
        .select({
          account: socialAccounts,
        })
        .from(socialAccounts)
        .where(whereClause)
        .orderBy(
          startQuery 
            ? sql`CASE WHEN ${socialAccounts.username} ILIKE ${startQuery} THEN 0 ELSE 1 END`
            : socialAccounts.username,
          socialAccounts.username
        );
    }

    return rows.map(row => this.buildSocialAccountWithProfile(row.account, null));
  }

  async getSocialAccountsPaginated(options: {
    offset: number;
    limit: number;
    searchQuery?: string;
    typeId?: string;
    followsAccountIds?: string[];
    interestLevel?: string;
    starredOnly?: boolean;
    sortBy?: string;
  }): Promise<SocialAccountWithCurrentProfile[]> {
    const { offset, limit, searchQuery, typeId, followsAccountIds, interestLevel, starredOnly, sortBy } = options;
    const conditions: (SQL | undefined)[] = [visibleAccount];

    if (starredOnly) {
      conditions.push(eq(socialAccounts.isStarred, true));
    }

    if (interestLevel) {
      conditions.push(eq(socialAccounts.interestLevel, interestLevel));
    }

    if (searchQuery) {
      const query = `%${searchQuery}%`;
      conditions.push(
        or(
          ilike(socialAccounts.username, query),
          ilike(socialAccounts.nickname, query),
          ilike(socialAccounts.accountUrl, query)
        )
      );
    }

    if (typeId) {
      conditions.push(eq(socialAccounts.typeId, typeId));
    }

    if (followsAccountIds && followsAccountIds.length > 0) {
      const followedFilter =
        followsAccountIds.length === 1
          ? sql`sf.followed_id = ${followsAccountIds[0]}`
          : sql`sf.followed_id IN (${sql.join(followsAccountIds.map(id => sql`${id}`), sql`, `)})`;
      conditions.push(
        sql`${socialAccounts.id} IN (
          SELECT DISTINCT sf.follower_id
          FROM social_follows sf
          WHERE ${followedFilter}
          OFFSET 0
        )`
      );
    }

    const whereClause = conditions.length === 0
      ? undefined
      : conditions.length === 1
        ? conditions[0]
        : and(...conditions);

    const startQuery = searchQuery ? `${searchQuery}%` : null;

    let orderByClause: any[];
    if (sortBy === "recent" || sortBy === "added") {
      orderByClause = [desc(socialAccounts.createdAt)];
    } else if (startQuery) {
      orderByClause = [
        sql`CASE WHEN ${socialAccounts.username} ILIKE ${startQuery} THEN 0 ELSE 1 END`,
        socialAccounts.username,
      ];
    } else {
      orderByClause = [socialAccounts.username];
    }

    // Grid posts PRM holds for the account, comparable to Instagram's reported count.
    const capturedPostsCount = sql<number>`(
      SELECT count(*)::int FROM social_account_posts sap
      WHERE sap.social_account_id = social_accounts.id
        AND sap.post_type <> 'story' AND sap.is_deleted = false
    )`;

    const query = db
      .select({ account: socialAccounts, capturedPostsCount })
      .from(socialAccounts)
      .orderBy(...orderByClause)
      .offset(offset)
      .limit(limit);

    const rows = whereClause ? await query.where(whereClause) : await query;

    return rows.map(row => {
      const state: SocialNetworkState = {
        socialAccountId: row.account.id,
        followerCount: Number(row.account.followersCount) || 0,
        followingCount: Number(row.account.followingCount) || 0,
        updatedAt: null,
      };
      return { ...this.buildSocialAccountWithProfile(row.account, state), capturedPostsCount: row.capturedPostsCount };
    });
  }

  async getSocialAccountsCount(searchQuery?: string, typeId?: string): Promise<number> {
    const conditions: (SQL | undefined)[] = [visibleAccount];
    if (searchQuery && searchQuery.trim() !== "") {
      const searchPattern = `%${searchQuery.trim()}%`;
      conditions.push(
        or(
          ilike(socialAccounts.username, searchPattern),
          ilike(socialAccounts.nickname, searchPattern),
          ilike(socialAccounts.accountUrl, searchPattern),
        ),
      );
    }
    if (typeId) {
      conditions.push(eq(socialAccounts.typeId, typeId));
    }
    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;
    const [res] = await db
      .select({ count: sql<number>`count(*)` })
      .from(socialAccounts)
      .where(whereCondition);
    return Number(res?.count ?? 0);
  }

  async getSocialAccountById(id: string): Promise<SocialAccountWithCurrentProfile | undefined> {
    const [row] = await db
      .select({
        account: socialAccounts,
      })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, id));

    if (!row) return undefined;

    const currentState = await this.getNetworkState(id);

    return this.buildSocialAccountWithProfile(row.account, currentState);
  }

  async getSocialAccountByUsername(username: string): Promise<SocialAccountWithCurrentProfile | undefined> {
    const [row] = await db
      .select({
        account: socialAccounts,
      })
      .from(socialAccounts)
      .where(sql`LOWER(${socialAccounts.username}) = LOWER(${username})`)
      .limit(1);

    if (!row) return undefined;

    const currentState = await this.getNetworkState(row.account.id);

    return this.buildSocialAccountWithProfile(row.account, currentState);
  }

  async getSocialAccountsByUsernames(usernames: string[]): Promise<SocialAccountWithCurrentProfile[]> {
    if (usernames.length === 0) return [];
    const lowerUsernames = Array.from(new Set(usernames.map((u) => u.toLowerCase())));
    const rows = await db
      .select({
        account: socialAccounts,
      })
      .from(socialAccounts)
      .where(inArray(sql`LOWER(${socialAccounts.username})`, lowerUsernames));

    return rows.map((row) => this.buildSocialAccountWithProfile(row.account, null));
  }

  async getSocialAccountsByIds(ids: string[]): Promise<SocialAccountWithCurrentProfile[]> {
    if (ids.length === 0) return [];

    const rows = await db
      .select({
        account: socialAccounts,
      })
      .from(socialAccounts)
      .where(inArray(socialAccounts.id, ids));

    return rows.map(row => this.buildSocialAccountWithProfile(row.account, null));
  }

  async getSocialAccountsByOwner(ownerUuid: string): Promise<SocialAccountWithCurrentProfile[]> {
    const rows = await db
      .select({
        account: socialAccounts,
      })
      .from(socialAccounts)
      .where(eq(socialAccounts.ownerUuid, ownerUuid));

    return rows.map(row => this.buildSocialAccountWithProfile(row.account, null));
  }

  async getSocialAccountsByGroup(groupId: string): Promise<SocialAccountWithCurrentProfile[]> {
    const rows = await db
      .select({
        account: socialAccounts,
      })
      .from(socialAccounts)
      .where(eq(socialAccounts.groupId, groupId));

    return rows.map(row => this.buildSocialAccountWithProfile(row.account, null));
  }

  async createSocialAccount(insertAccount: InsertSocialAccount): Promise<SocialAccountWithCurrentProfile> {
    const [account] = await db.insert(socialAccounts).values({
      ...insertAccount,
      internalAccountCreationDate: new Date(),
      internalAccountCreationType: insertAccount.internalAccountCreationType || "User",
    }).returning();
    await afterAccountInsert(account, "manual");

    return this.buildSocialAccountWithProfile(account, null);
  }

  /**
   * Fields a caller is allowed to set on an account.
   *
   * Deliberately an explicit list rather than a spread of the caller's object: this
   * takes request bodies, and a spread would let one set internal columns.
   * The profile fields are on it because they live on this row now —
   * the get-or-create dance against social_profile_versions that used to carry them
   * is gone, along with the table.
   */
  private static readonly UPDATABLE_ACCOUNT_FIELDS = [
    "username", "ownerUuid", "groupId", "typeId", "internalAccountCreationType",
    "lastScrapedAt", "isSimple",
    "nickname", "bio", "accountUrl", "imageUrl", "externalImageUrl", "location",
    "skipStories", "isStarred",
  ] as const;

  async updateSocialAccount(
    id: string,
    accountData: Partial<InsertSocialAccount>
  ): Promise<SocialAccount | undefined> {
    const updateFields: Record<string, any> = {};
    for (const field of DatabaseStorage.UPDATABLE_ACCOUNT_FIELDS) {
      const value = (accountData as any)[field];
      if (value !== undefined) updateFields[field] = value;
    }

    if (Object.keys(updateFields).length === 0) return undefined;

    const [account] = await db
      .update(socialAccounts)
      .set(updateFields)
      .where(eq(socialAccounts.id, id))
      .returning();
    if (account) syncEntityInBackground("social_account", id);
    // An account just given to the me person brings its existing edges under the "me" rule.
    // Rare, so the whole-graph pass the boot runs. Dynamic import: tracking imports storage.
    if (account && updateFields.ownerUuid && updateFields.ownerUuid === (await this.getMePersonId())) {
      void import("./tracking")
        .then((t) => t.applyMeRule())
        .catch((err) => console.error("applyMeRule after owner change failed:", err));
    }
    return account || undefined;
  }

  async deleteSocialAccount(id: string): Promise<void> {
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select({
          id: socialAccounts.id,
          centrifugeId: socialAccounts.centrifugeId,
          typeId: socialAccounts.typeId,
          instagramUserId: socialAccounts.instagramUserId,
          username: socialAccounts.username,
        })
        .from(socialAccounts)
        .where(eq(socialAccounts.id, id))
        .limit(1);

      // Remove this social account ID from all people's socialAccountUuids arrays in a single SQL query
      await tx.execute(sql`
        UPDATE people
        SET social_account_uuids = array_remove(social_account_uuids, ${id})
        WHERE ${id} = ANY(social_account_uuids)
      `);

      await tx.delete(socialAccounts).where(eq(socialAccounts.id, id));
      if (row) {
        await onLocalAccountsDeleted([row]);
      }
    });
    meSocialAccountIdsCache.clear();
    syncEntityInBackground("social_account", id);
    removeAccountPostVectorsInBackground(id);
  }

  async deleteAllSocialAccounts(options: { deleteMedia?: boolean } = {}): Promise<{
    deleted: number;
    deletedPosts?: number;
    deletedPhotos?: number;
    deletedFiles?: number;
  }> {
    const { deleteMedia = false } = options;

    const allAccounts = await db.select().from(socialAccounts);
    const count = allAccounts.length;
    if (count === 0) {
      return { deleted: 0, deletedPosts: 0, deletedPhotos: 0, deletedFiles: 0 };
    }

    const allPosts = await db.select().from(socialAccountPosts);
    const postIds = allPosts.map(p => p.id);

    let deletedPhotos = 0;
    let deletedFiles = 0;

    if (deleteMedia) {
      const urlsToDelete = new Set<string>();

      // 1. Current profile image URLs
      for (const acc of allAccounts) {
        if (acc.imageUrl) urlsToDelete.add(acc.imageUrl);
      }

      // 2. Past profile image URLs from history
      const historyRows = await db
        .select({ previousImageUrl: socialAccountHistory.previousImageUrl })
        .from(socialAccountHistory)
        .where(isNotNull(socialAccountHistory.previousImageUrl));
      for (const h of historyRows) {
        if (h.previousImageUrl) urlsToDelete.add(h.previousImageUrl);
      }

      // 3. Post images and videos from all posts (posts, carousels, reels, stories, deleted posts)
      for (const post of allPosts) {
        if (post.content) {
          try {
            const parsed = JSON.parse(post.content);
            if (Array.isArray(parsed)) {
              for (const u of parsed) {
                if (typeof u === "string" && u) urlsToDelete.add(u);
              }
            } else if (typeof parsed === "string") {
              urlsToDelete.add(parsed);
            }
          } catch {
            urlsToDelete.add(post.content);
          }
        }
        if (post.metadata && typeof post.metadata === "object") {
          const meta = post.metadata as Record<string, unknown>;
          if (typeof meta.videoUrl === "string" && meta.videoUrl) {
            urlsToDelete.add(meta.videoUrl);
          }
          if (Array.isArray(meta.videoUrls)) {
            for (const u of meta.videoUrls) if (typeof u === "string" && u) urlsToDelete.add(u);
          }
        }
      }

      // 4. Find all photos rows associated with these social accounts and posts
      const accountIds = allAccounts.map(a => a.id);
      const profileLocations = accountIds.map(id => `profile_image:${id}`);
      const socialProfileLocations = accountIds.map(id => `social_profile_image:${id}`);
      const postLocations = postIds.map(id => `post:${id}`);
      const allTargetLocations = [...profileLocations, ...socialProfileLocations, ...postLocations];

      const photosToDelete: Photo[] = [];
      const batchSize = 500;
      for (let i = 0; i < allTargetLocations.length; i += batchSize) {
        const batch = allTargetLocations.slice(i, i + batchSize);
        const found = await db.select().from(photos).where(inArray(photos.prmLocation, batch));
        photosToDelete.push(...found);
      }

      // Also grab any photos with instagram sources that might not have matched exact post/profile location
      const igPhotos = await db.select().from(photos).where(
        sql`${photos.ogMetadata}->>'source' IN ('instagram-post', 'instagram-story')`
      );
      for (const p of igPhotos) {
        if (!photosToDelete.some(existing => existing.id === p.id)) {
          photosToDelete.push(p);
        }
      }

      for (const photo of photosToDelete) {
        if (photo.location) urlsToDelete.add(photo.location);
      }

      // 5. Delete all collected URLs from PRM-S3
      for (const rawUrl of urlsToDelete) {
        if (isPrmS3ImageUrl(rawUrl)) {
          try {
            const key = normalizePrmS3Key(rawUrl);
            await deletePrmS3ObjectKey(key);
            deletedFiles++;
          } catch (err: any) {
            console.warn(`[storage] deleteAllSocialAccounts: error deleting file ${rawUrl}:`, err?.message || err);
          }
        }
      }

      // 6. Delete photos rows from DB (faces & image_questions cascade automatically)
      if (photosToDelete.length > 0) {
        const photoIds = photosToDelete.map(p => p.id);
        for (let i = 0; i < photoIds.length; i += batchSize) {
          const idBatch = photoIds.slice(i, i + batchSize);
          await db.delete(photos).where(inArray(photos.id, idBatch));
        }
        deletedPhotos = photosToDelete.length;
      }
    }

    // 7. Delete vector points for deleted social accounts
    for (const acc of allAccounts) {
      if (acc.vectorId) {
        void deleteEntityVector("social_account", acc.vectorId);
      }
    }

    // 8-9. Clear people social account links, delete social accounts, and record blocklist entries atomically
    await db.transaction(async (tx) => {
      await tx.update(people).set({ socialAccountUuids: [] });
      await tx.delete(socialAccounts);
      await onLocalAccountsDeleted(allAccounts);
    });
    meSocialAccountIdsCache.clear();

    return {
      deleted: count,
      deletedPosts: allPosts.length,
      deletedPhotos,
      deletedFiles,
    };
  }

  async removeDuplicateSocialAccounts(): Promise<number> {
    const allAccounts = await db.select().from(socialAccounts);
    
    // Group by username (lowercase) and typeId (nullable string)
    const groups = new Map<string, typeof allAccounts>();
    for (const acc of allAccounts) {
      const key = `${acc.username.toLowerCase()}::${acc.typeId || "null"}`;
      if (!groups.has(key)) {
        groups.set(key, []);
      }
      groups.get(key)!.push(acc);
    }
    
    let deletedCount = 0;
    
    for (const [key, group] of groups.entries()) {
      if (group.length <= 1) continue;
      
      // Sort: oldest first (by createdAt or internalAccountCreationDate)
      const sorted = group.sort((a, b) => {
        const timeA = a.createdAt ? a.createdAt.getTime() : 0;
        const timeB = b.createdAt ? b.createdAt.getTime() : 0;
        return timeA - timeB;
      });
      
      const keptAccount = sorted[0];
      const duplicates = sorted.slice(1);
      
      for (const dup of duplicates) {
        // 1. Update posts, as primary poster and as coauthor
        await db
          .update(socialAccountPosts)
          .set({ socialAccountId: keptAccount.id })
          .where(eq(socialAccountPosts.socialAccountId, dup.id));
        await db
          .update(socialAccountPosts)
          .set({ coauthorAccountIds: sql`(${socialAccountPosts.coauthorAccountIds} - ${dup.id}) || ${JSON.stringify([keptAccount.id])}::jsonb` })
          .where(sql`${socialAccountPosts.coauthorAccountIds} @> ${JSON.stringify([dup.id])}::jsonb`);
          
        // 2. Re-point the journal. social_account_history cascades on delete, so
        //    without this the duplicate's history would be destroyed rather than
        //    merged — including the entries that recorded how it got its edges.
        await db
          .update(socialAccountHistory)
          .set({ socialAccountId: keptAccount.id })
          .where(eq(socialAccountHistory.socialAccountId, dup.id));
        await db
          .update(socialAccountHistory)
          .set({ observedViaAccountId: keptAccount.id })
          .where(eq(socialAccountHistory.observedViaAccountId, dup.id));

        // 3. Re-point follow edges from the duplicate to the kept account
        //    (the duplicate's own edges are removed by cascade when it is deleted)
        await db.execute(sql`
          INSERT INTO social_follows (follower_id, followed_id, source)
          SELECT ${keptAccount.id}, followed_id, source FROM social_follows
          WHERE follower_id = ${dup.id} AND followed_id <> ${keptAccount.id}
          ON CONFLICT DO NOTHING
        `);
        await db.execute(sql`
          INSERT INTO social_follows (follower_id, followed_id, source)
          SELECT follower_id, ${keptAccount.id}, source FROM social_follows
          WHERE followed_id = ${dup.id} AND follower_id <> ${keptAccount.id}
          ON CONFLICT DO NOTHING
        `);
          
        // 4. Update network changes
        await db
          .update(socialNetworkChanges)
          .set({ socialAccountId: keptAccount.id })
          .where(eq(socialNetworkChanges.socialAccountId, dup.id));
          
        // 5. Update people
        await db.execute(sql`
          UPDATE people
          SET social_account_uuids = array_replace(social_account_uuids, ${dup.id}, ${keptAccount.id})
          WHERE ${dup.id} = ANY(social_account_uuids)
        `);
        
        // 6. Delete duplicate account
        await db
          .delete(socialAccounts)
          .where(eq(socialAccounts.id, dup.id));
          
        deletedCount++;
      }
    }
    if (deletedCount > 0) {
      meSocialAccountIdsCache.clear();
    }
    return deletedCount;
  }

  // V1 Social account search by username with fuzzy matching and pagination
  async searchSocialAccountsByUsername(options: {
    username: string;
    platform?: string;
    page: number;
    perPage: number;
  }): Promise<{ results: SocialAccountWithCurrentProfile[]; total: number }> {
    const { username, platform, page, perPage } = options;
    const offset = (page - 1) * perPage;
    const fuzzyQuery = `%${username}%`;

    const conditions = [
      visibleAccount,
      ilike(socialAccounts.username, fuzzyQuery),
    ];

    // If platform is specified, filter by social account type name
    if (platform) {
      conditions.push(
        sql`EXISTS (
          SELECT 1 FROM ${socialAccountTypes} sat
          WHERE sat.id = ${socialAccounts.typeId}
          AND LOWER(sat.name) = LOWER(${platform})
        )`
      );
    }


    const whereClause = conditions.length === 1 ? conditions[0]! : and(...conditions);

    // Get total count
    const [countResult] = await db
      .select({ count: sql<number>`COUNT(*)` })
      .from(socialAccounts)
      .where(whereClause);
    const total = Number(countResult?.count || 0);

    // Prioritize exact username match, then prefix, then fuzzy
    const startQuery = `${username}%`;
    const rows = await db
      .select({
        account: socialAccounts,
        followerCount: sql<number>`(SELECT COUNT(*)::int FROM social_follows sf WHERE sf.followed_id = ${socialAccounts.id})`,
        followingCount: sql<number>`(SELECT COUNT(*)::int FROM social_follows sf WHERE sf.follower_id = ${socialAccounts.id})`,
      })
      .from(socialAccounts)
      .where(whereClause)
      .orderBy(
        sql`CASE
          WHEN LOWER(${socialAccounts.username}) = LOWER(${username}) THEN 0
          WHEN ${socialAccounts.username} ILIKE ${startQuery} THEN 1
          ELSE 2
        END`,
        socialAccounts.username
      )
      .offset(offset)
      .limit(perPage);

    const results = rows.map(row => {
      const state: SocialNetworkState = {
        socialAccountId: row.account.id,
        followerCount: Number(row.followerCount) || 0,
        followingCount: Number(row.followingCount) || 0,
        updatedAt: null,
      };
      return this.buildSocialAccountWithProfile(row.account, state);
    });

    return { results, total };
  }

  // V1 Bulk lookup social accounts by username+platform pairs
  async bulkLookupSocialAccounts(
    lookups: Array<{ username: string; platform: string }>
  ): Promise<{ results: Record<string, SocialAccountWithCurrentProfile>; not_found: string[] }> {
    const results: Record<string, SocialAccountWithCurrentProfile> = {};
    const notFound: string[] = [];

    if (lookups.length === 0) {
      return { results, not_found: notFound };
    }

    const uniqueUsernames = Array.from(new Set(lookups.map((l) => l.username)));
    const uniquePlatforms = Array.from(new Set(lookups.map((l) => l.platform.toLowerCase())));

    const matchedRows = await db
      .select({
        account: socialAccounts,
        platformName: socialAccountTypes.name,
      })
      .from(socialAccounts)
      .innerJoin(socialAccountTypes, eq(socialAccounts.typeId, socialAccountTypes.id))
      .where(
        and(
          visibleAccount,
          inArray(socialAccounts.username, uniqueUsernames),
          inArray(sql`LOWER(${socialAccountTypes.name})`, uniquePlatforms)
        )
      );

    if (matchedRows.length === 0) {
      return {
        results,
        not_found: lookups.map((l) => l.username),
      };
    }

    const accountByKey = new Map<string, (typeof matchedRows)[number]>();
    const accountIdsSet = new Set<string>();
    for (const row of matchedRows) {
      const key = `${row.account.username}\0${row.platformName.toLowerCase()}`;
      if (!accountByKey.has(key)) {
        accountByKey.set(key, row);
      }
      accountIdsSet.add(row.account.id);
    }

    const accountIds = Array.from(accountIdsSet);
    const [followerCounts, followingCounts] = await Promise.all([
      db
        .select({
          accountId: socialFollows.followedId,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(socialFollows)
        .where(inArray(socialFollows.followedId, accountIds))
        .groupBy(socialFollows.followedId),
      db
        .select({
          accountId: socialFollows.followerId,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(socialFollows)
        .where(inArray(socialFollows.followerId, accountIds))
        .groupBy(socialFollows.followerId),
    ]);

    const followerCountMap = new Map<string, number>();
    for (const row of followerCounts) {
      followerCountMap.set(row.accountId, Number(row.count) || 0);
    }

    const followingCountMap = new Map<string, number>();
    for (const row of followingCounts) {
      followingCountMap.set(row.accountId, Number(row.count) || 0);
    }

    for (const lookup of lookups) {
      const key = `${lookup.username}\0${lookup.platform.toLowerCase()}`;
      const row = accountByKey.get(key);
      if (row) {
        const state: SocialNetworkState = {
          socialAccountId: row.account.id,
          followerCount: followerCountMap.get(row.account.id) ?? 0,
          followingCount: followingCountMap.get(row.account.id) ?? 0,
          updatedAt: null,
        };
        results[lookup.username] = this.buildSocialAccountWithProfile(row.account, state);
      } else {
        notFound.push(lookup.username);
      }
    }

    return { results, not_found: notFound };
  }

  // Social profile version operations





  // Social follow operations. A follow is a single directed edge in
  // social_follows; "network state" (follower/following counts) is derived.
  async getNetworkState(socialAccountId: string): Promise<SocialNetworkState | null> {
    const [row] = await db
      .select({
        followerCount: sql<number>`(SELECT COUNT(*)::int FROM ${socialFollows} WHERE ${socialFollows.followedId} = ${socialAccounts.id})`,
        followingCount: sql<number>`(SELECT COUNT(*)::int FROM ${socialFollows} WHERE ${socialFollows.followerId} = ${socialAccounts.id})`,
        updatedAt: sql<Date | null>`(SELECT MAX(${socialFollows.detectedAt}) FROM ${socialFollows} WHERE ${socialFollows.followedId} = ${socialAccounts.id} OR ${socialFollows.followerId} = ${socialAccounts.id})`,
      })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, socialAccountId));
    if (!row) return null;

    const [followers, following] = await Promise.all([
      this.getFollowerIds(socialAccountId),
      this.getFollowingIds(socialAccountId),
    ]);

    return {
      socialAccountId,
      followerCount: Number(row.followerCount) || 0,
      followingCount: Number(row.followingCount) || 0,
      updatedAt: row.updatedAt ? new Date(row.updatedAt) : null,
      followers,
      following,
    };
  }

  async upsertNetworkState(state: {
    socialAccountId: string;
    followerCount?: number;
    followingCount?: number;
    followers?: string[] | null;
    following?: string[] | null;
  }): Promise<SocialNetworkState> {
    const { socialAccountId, followers, following } = state;

    if (followers !== undefined) {
      await db.delete(socialFollows).where(eq(socialFollows.followedId, socialAccountId));
      if (followers && followers.length > 0) {
        const edges = followers.map(f => ({
          followerId: f,
          followedId: socialAccountId,
          source: "sync"
        }));
        await this.addFollows(edges);
      }
    }

    if (following !== undefined) {
      await db.delete(socialFollows).where(eq(socialFollows.followerId, socialAccountId));
      if (following && following.length > 0) {
        const edges = following.map(f => ({
          followerId: socialAccountId,
          followedId: f,
          source: "sync"
        }));
        await this.addFollows(edges);
      }
    }

    const updated = await this.getNetworkState(socialAccountId);
    return updated || {
      socialAccountId,
      followerCount: 0,
      followingCount: 0,
      updatedAt: new Date(),
      followers: [],
      following: [],
    };
  }

  async getAllNetworkStates(): Promise<SocialNetworkState[]> {
    const rows = await db
      .select({
        socialAccountId: socialAccounts.id,
        followerCount: sql<number>`(SELECT COUNT(*)::int FROM ${socialFollows} WHERE ${socialFollows.followedId} = ${socialAccounts.id})`,
        followingCount: sql<number>`(SELECT COUNT(*)::int FROM ${socialFollows} WHERE ${socialFollows.followerId} = ${socialAccounts.id})`,
        updatedAt: sql<Date | null>`(SELECT MAX(${socialFollows.detectedAt}) FROM ${socialFollows} WHERE ${socialFollows.followedId} = ${socialAccounts.id} OR ${socialFollows.followerId} = ${socialAccounts.id})`,
      })
      .from(socialAccounts);
    return rows.map(r => ({
      socialAccountId: r.socialAccountId,
      followerCount: Number(r.followerCount) || 0,
      followingCount: Number(r.followingCount) || 0,
      updatedAt: r.updatedAt ? new Date(r.updatedAt) : null,
      followers: [],
      following: [],
    }));
  }

  async syncReciprocalNetworkStates(): Promise<number> {
    return 0;
  }

  async getFollowerIds(socialAccountId: string): Promise<string[]> {
    const rows = await db
      .select({ id: socialFollows.followerId })
      .from(socialFollows)
      .where(eq(socialFollows.followedId, socialAccountId))
      .orderBy(socialFollows.followerId);
    return rows.map(r => r.id);
  }

  async getFollowingIds(socialAccountId: string): Promise<string[]> {
    const rows = await db
      .select({ id: socialFollows.followedId })
      .from(socialFollows)
      .where(eq(socialFollows.followerId, socialAccountId))
      .orderBy(socialFollows.followedId);
    return rows.map(r => r.id);
  }

  // One JOIN with LIMIT/OFFSET and a window count, instead of pulling every
  // edge id and hydrating the page one account at a time.
  private async getFollowEdgePage(
    edgeColumn: typeof socialFollows.followerId | typeof socialFollows.followedId,
    whereColumn: typeof socialFollows.followerId | typeof socialFollows.followedId,
    socialAccountId: string,
    offset: number,
    limit: number,
    search?: string,
  ): Promise<{ items: SocialAccountWithCurrentProfile[]; total: number }> {
    const pattern = search?.trim() ? `%${escapeLike(search.trim())}%` : null;
    const rows = await db
      .select({ account: socialAccounts, total: sql<number>`count(*) over()` })
      .from(socialFollows)
      .innerJoin(socialAccounts, eq(socialAccounts.id, edgeColumn))
      .where(and(
        eq(whereColumn, socialAccountId),
        pattern ? or(ilike(socialAccounts.username, pattern), ilike(socialAccounts.nickname, pattern)) : undefined,
      ))
      .orderBy(socialAccounts.username)
      .limit(limit)
      .offset(offset);
    return {
      items: rows.map((r) => this.buildSocialAccountWithProfile(r.account, null)),
      total: Number(rows[0]?.total ?? 0),
    };
  }

  async getFollowersPage(socialAccountId: string, offset: number, limit: number, search?: string) {
    return this.getFollowEdgePage(socialFollows.followerId, socialFollows.followedId, socialAccountId, offset, limit, search);
  }

  async getFollowingPage(socialAccountId: string, offset: number, limit: number, search?: string) {
    return this.getFollowEdgePage(socialFollows.followedId, socialFollows.followerId, socialAccountId, offset, limit, search);
  }

  async addFollows(edges: InsertSocialFollow[]): Promise<number> {
    const cleaned = edges.filter(e => e.followerId && e.followedId && e.followerId !== e.followedId);
    if (cleaned.length === 0) return 0;
    let inserted = 0;
    const CHUNK = 500;
    for (let i = 0; i < cleaned.length; i += CHUNK) {
      const chunk = cleaned.slice(i, i + CHUNK);
      const result = await db
        .insert(socialFollows)
        .values(chunk)
        .onConflictDoNothing()
        .returning({ followerId: socialFollows.followerId });
      inserted += result.length;
    }
    return inserted;
  }

  async removeFollow(followerId: string, followedId: string): Promise<boolean> {
    const result = await db
      .delete(socialFollows)
      .where(and(eq(socialFollows.followerId, followerId), eq(socialFollows.followedId, followedId)))
      .returning({ followerId: socialFollows.followerId });
    return result.length > 0;
  }

  async hasFollow(followerId: string, followedId: string): Promise<boolean> {
    const [row] = await db
      .select({ followerId: socialFollows.followerId })
      .from(socialFollows)
      .where(and(eq(socialFollows.followerId, followerId), eq(socialFollows.followedId, followedId)))
      .limit(1);
    return !!row;
  }

  async getAllFollows(): Promise<SocialFollow[]> {
    return await db.select().from(socialFollows);
  }

  // Social network change operations
  async recordNetworkChanges(changes: InsertSocialNetworkChange[]): Promise<SocialNetworkChange[]> {
    if (changes.length === 0) return [];
    const created = await db.insert(socialNetworkChanges).values(changes).returning();
    return created;
  }

  async getNetworkChanges(socialAccountId: string, limit?: number): Promise<SocialNetworkChange[]> {
    let query = db
      .select()
      .from(socialNetworkChanges)
      .where(eq(socialNetworkChanges.socialAccountId, socialAccountId))
      .orderBy(desc(socialNetworkChanges.detectedAt));
    if (limit) {
      return await query.limit(limit);
    }
    return await query;
  }

  async getAllNetworkChanges(): Promise<SocialNetworkChange[]> {
    return await db.select().from(socialNetworkChanges).orderBy(socialNetworkChanges.detectedAt);
  }

  // Social account history operations (the reverse-delta journal)

  /**
   * Resolves account ids to renderable chips, in the order asked for and skipping
   * anything the caller cannot see. One query, however many ids.
   */
  private async hydrateAccountRefs(ids: string[]): Promise<HistoryAccountRef[]> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return [];

    const rows = await db
      .select({
        id: socialAccounts.id,
        username: socialAccounts.username,
        nickname: socialAccounts.nickname,
        imageUrl: socialAccounts.imageUrl,
        isHqImage: socialAccounts.isHqImage,
      })
      .from(socialAccounts)
      .where(inArray(socialAccounts.id, unique));

    const byId = new Map(rows.map(r => [r.id, r]));
    return ids.map(id => byId.get(id)).filter((r): r is HistoryAccountRef => !!r);
  }

  /** Thumbnails for a delta's post ids, in the delta's order; posts the caller cannot see drop out. */
  private async hydratePostRefs(ids: string[]): Promise<HistoryPostRef[]> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return [];

    const rows = await db
      .select({
        id: socialAccountPosts.id,
        socialAccountId: socialAccountPosts.socialAccountId,
        content: socialAccountPosts.content,
        description: socialAccountPosts.description,
        postedAt: socialAccountPosts.postedAt,
      })
      .from(socialAccountPosts)
      .innerJoin(socialAccounts, eq(socialAccounts.id, socialAccountPosts.socialAccountId))
      .where(inArray(socialAccountPosts.id, unique));

    const byId = new Map<string, HistoryPostRef>(rows.map(r => {
      let thumbnailUrl: string | null = null;
      try { thumbnailUrl = (JSON.parse(r.content ?? "[]") as string[])[0] ?? null; } catch { /* not a url list */ }
      return [r.id, { id: r.id, socialAccountId: r.socialAccountId, thumbnailUrl, description: r.description, postedAt: r.postedAt }];
    }));
    return ids.map(id => byId.get(id)).filter((r): r is HistoryPostRef => !!r);
  }

  async getSocialAccountHistory(
    socialAccountId: string,
    options: { kind?: SocialAccountHistoryKind; page?: number; limit?: number } = {}
  ): Promise<{ items: SocialAccountHistoryEntry[]; total: number; page: number; totalPages: number }> {
    const page = Math.max(1, options.page || 1);
    const limit = Math.min(100, Math.max(1, options.limit || 25));
    const kind = options.kind || "all";

    const whereClause = and(
      eq(socialAccountHistory.socialAccountId, socialAccountId),
      kind === "all" ? undefined : eq(socialAccountHistory.entryKind, kind),
    );

    const [countResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(socialAccountHistory)
      .where(whereClause);
    const total = Number(countResult?.count || 0);

    // Every column except `delta`, which is TOASTed and holds up to 10,000 ids —
    // the count columns and profileFieldsChanged exist so the list never reads it.
    const rows = await db
      .select({
        id: socialAccountHistory.id,
        socialAccountId: socialAccountHistory.socialAccountId,
        batchId: socialAccountHistory.batchId,
        entryKind: socialAccountHistory.entryKind,
        changeSource: socialAccountHistory.changeSource,
        captureScope: socialAccountHistory.captureScope,
        isInitialCapture: socialAccountHistory.isInitialCapture,
        pendingImportId: socialAccountHistory.pendingImportId,
        observedViaAccountId: socialAccountHistory.observedViaAccountId,
        detectedAt: socialAccountHistory.detectedAt,
        followersAfter: socialAccountHistory.followersAfter,
        followersAdded: socialAccountHistory.followersAdded,
        followersLost: socialAccountHistory.followersLost,
        followingAfter: socialAccountHistory.followingAfter,
        followingAdded: socialAccountHistory.followingAdded,
        followingLost: socialAccountHistory.followingLost,
        reportedFollowersAfter: socialAccountHistory.reportedFollowersAfter,
        reportedFollowingAfter: socialAccountHistory.reportedFollowingAfter,
        postsAdded: socialAccountHistory.postsAdded,
        postsDeleted: socialAccountHistory.postsDeleted,
        profileFieldsChanged: socialAccountHistory.profileFieldsChanged,
        previousNickname: socialAccountHistory.previousNickname,
        previousUsername: socialAccountHistory.previousUsername,
        previousBio: socialAccountHistory.previousBio,
        previousLocation: socialAccountHistory.previousLocation,
        previousImageUrl: socialAccountHistory.previousImageUrl,
        imageChange: socialAccountHistory.imageChange,
        commitHash: socialAccountHistory.commitHash,
        authorInstance: socialAccountHistory.authorInstance,
        // The author's current nickname; the one frozen on the row is the fallback.
        authorNickname: sql<string | null>`coalesce(${centrifugeInstances.nickname}, ${socialAccountHistory.authorNickname})`,
        origin: socialAccountHistory.origin,
      })
      .from(socialAccountHistory)
      .leftJoin(centrifugeInstances, eq(centrifugeInstances.uuid, socialAccountHistory.authorInstance))
      .where(whereClause)
      .orderBy(desc(socialAccountHistory.detectedAt))
      .limit(limit)
      .offset((page - 1) * limit);

    return {
      items: await this.attachObservedVia(rows),
      total,
      page,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  /** Hydrates observedVia for a page of rows in one lookup, not one per row. */
  private async attachObservedVia(
    rows: Omit<SocialAccountHistoryEntry, "observedVia">[]
  ): Promise<SocialAccountHistoryEntry[]> {
    const refs = await this.hydrateAccountRefs(
      rows.map(r => r.observedViaAccountId).filter((id): id is string => !!id)
    );
    const byId = new Map(refs.map(r => [r.id, r]));
    return rows.map(row => ({
      ...row,
      observedVia: row.observedViaAccountId ? byId.get(row.observedViaAccountId) ?? null : null,
    }));
  }

  async getSocialAccountHistoryEntry(
    entryId: string,
    options: { listLimit?: number; listOffset?: number } = {}
  ): Promise<SocialAccountHistoryDetail | undefined> {
    const listLimit = Math.min(500, Math.max(1, options.listLimit || 100));
    const listOffset = Math.max(0, options.listOffset || 0);

    // The one place `delta` is read. Joined to the account so an entry the caller
    // cannot see is never loaded — authorization belongs in the query, not only in
    // the route that happens to call it today.
    const [row] = await db
      .select({ entry: socialAccountHistory })
      .from(socialAccountHistory)
      .innerJoin(socialAccounts, eq(socialAccounts.id, socialAccountHistory.socialAccountId))
      .where(and(
        eq(socialAccountHistory.id, entryId),
      ));
    if (!row) return undefined;

    const { delta, ...rest } = row.entry;
    const [entry] = await this.attachObservedVia([rest]);

    const ids = (delta ?? {}) as SocialAccountHistoryDelta;
    // Resolve the visible subset first, then page over that. Slicing the raw ids and
    // filtering afterwards made `total` count accounts the caller never receives, so
    // the list read "showing 87 of 100" with no further page to fetch.
    const list = async (key: keyof SocialAccountHistoryDelta) => {
      const visible = await this.hydrateAccountRefs(ids[key] ?? []);
      return { total: visible.length, items: visible.slice(listOffset, listOffset + listLimit) };
    };

    const posts = async (key: "postsAdded" | "postsDeleted") => {
      const visible = await this.hydratePostRefs(ids[key] ?? []);
      return { total: visible.length, items: visible.slice(listOffset, listOffset + listLimit) };
    };

    return {
      ...entry,
      followersAddedList: await list("followersAdded"),
      followersLostList: await list("followersLost"),
      followingAddedList: await list("followingAdded"),
      followingLostList: await list("followingLost"),
      postsAddedList: await posts("postsAdded"),
      postsDeletedList: await posts("postsDeleted"),
    };
  }

  async getSocialAccountHistorySummary(socialAccountId: string): Promise<SocialAccountHistorySummary> {
    const rows = await db
      .select({
        entryKind: socialAccountHistory.entryKind,
        count: sql<number>`count(*)::int`,
        firstAt: sql<Date | null>`min(${socialAccountHistory.detectedAt})`,
        lastAt: sql<Date | null>`max(${socialAccountHistory.detectedAt})`,
      })
      .from(socialAccountHistory)
      .innerJoin(socialAccounts, eq(socialAccounts.id, socialAccountHistory.socialAccountId))
      .where(and(
        eq(socialAccountHistory.socialAccountId, socialAccountId),
      ))
      .groupBy(socialAccountHistory.entryKind);

    const summary: SocialAccountHistorySummary = {
      direct: 0,
      neighbour: 0,
      baseline: 0,
      firstEntryAt: null,
      lastEntryAt: null,
    };
    const ms = (v: Date | string | null) => (v ? new Date(v).getTime() : null);
    for (const row of rows) {
      if (row.entryKind === "direct" || row.entryKind === "neighbour" || row.entryKind === "baseline") {
        summary[row.entryKind] = row.count;
      }
      const first = ms(row.firstAt), last = ms(row.lastAt);
      if (first !== null && (summary.firstEntryAt === null || first < ms(summary.firstEntryAt)!)) summary.firstEntryAt = row.firstAt;
      if (last !== null && (summary.lastEntryAt === null || last > ms(summary.lastEntryAt)!)) summary.lastEntryAt = row.lastAt;
    }
    return summary;
  }

  // Accounts per join month (joined_at is already the first of the month), oldest first.
  async getSocialAccountJoinedHistogram(): Promise<{ month: string; count: number }[]> {
    const month = sql<string>`to_char(date_trunc('month', ${socialAccounts.joinedAt}), 'YYYY-MM')`;
    const conditions = [isNotNull(socialAccounts.joinedAt)];
    return db
      .select({ month, count: sql<number>`count(*)::int` })
      .from(socialAccounts)
      .where(and(...conditions))
      .groupBy(month)
      .orderBy(month);
  }

  // Today's totals; re-running the same day just refreshes the row.
  async recordSocialAccountDailyStats(): Promise<void> {
    await db.execute(sql`
      INSERT INTO social_account_daily_stats (day, total_accounts, checked_accounts, posts_checked_accounts)
      SELECT CURRENT_DATE,
        count(*)::int,
        (count(*) FILTER (WHERE scan_checked_at IS NOT NULL OR info_checked_at IS NOT NULL))::int,
        (count(*) FILTER (WHERE posts_checked_at IS NOT NULL))::int
      FROM social_accounts
      ON CONFLICT (day) DO UPDATE SET
        total_accounts = EXCLUDED.total_accounts,
        checked_accounts = EXCLUDED.checked_accounts,
        posts_checked_accounts = EXCLUDED.posts_checked_accounts`);
  }

  // The last `days` days of snapshots (all of them when omitted), oldest first.
  async getSocialAccountDailyStats(days?: number): Promise<SocialAccountDailyStat[]> {
    return db
      .select({
        day: socialAccountDailyStats.day,
        total: socialAccountDailyStats.totalAccounts,
        checked: socialAccountDailyStats.checkedAccounts,
        postsChecked: socialAccountDailyStats.postsCheckedAccounts,
      })
      .from(socialAccountDailyStats)
      .where(days ? sql`${socialAccountDailyStats.day} > CURRENT_DATE - ${days}::int` : undefined)
      .orderBy(socialAccountDailyStats.day);
  }

  // Social account type operations
  async getAllSocialAccountTypes(): Promise<SocialAccountType[]> {
    const cached = socialAccountTypesCache.get('all');
    if (cached) return cached;
    
    const result = await db.select().from(socialAccountTypes);
    socialAccountTypesCache.set('all', result);
    return result;
  }

  async getSocialAccountTypeById(id: string): Promise<SocialAccountType | undefined> {
    const all = await this.getAllSocialAccountTypes();
    return all.find((t) => t.id === id);
  }

  async getSocialAccountTypeByName(name: string): Promise<SocialAccountType | undefined> {
    const all = await this.getAllSocialAccountTypes();
    return all.find((t) => t.name.toLowerCase() === name.toLowerCase());
  }

  async createSocialAccountType(type: InsertSocialAccountType): Promise<SocialAccountType> {
    const [created] = await db
      .insert(socialAccountTypes)
      .values(type)
      .returning();
    socialAccountTypesCache.invalidate('all');
    return created;
  }

  async createSocialAccountTypeWithId(type: InsertSocialAccountType & { id: string }): Promise<SocialAccountType> {
    const [created] = await db
      .insert(socialAccountTypes)
      .values(type)
      .onConflictDoNothing()
      .returning();
    socialAccountTypesCache.invalidate('all');
    return created;
  }

  async updateSocialAccountType(
    id: string,
    type: Partial<InsertSocialAccountType>
  ): Promise<SocialAccountType | undefined> {
    const [updated] = await db
      .update(socialAccountTypes)
      .set(type)
      .where(eq(socialAccountTypes.id, id))
      .returning();
    socialAccountTypesCache.invalidate('all');
    return updated || undefined;
  }

  async deleteSocialAccountType(id: string): Promise<void> {
    await db.delete(socialAccountTypes).where(eq(socialAccountTypes.id, id));
    socialAccountTypesCache.invalidate('all');
  }

  // Export helper methods
  async getAllRelationships(): Promise<Relationship[]> {
    return await db.select().from(relationships);
  }

  async getAllInteractions(): Promise<Interaction[]> {
    return await db
      .select()
      .from(interactions)
      ;
  }

  async getAllNotes(): Promise<Note[]> {
    return await db.select().from(notes);
  }

  async getAllGroupNotes(): Promise<GroupNote[]> {
    return await db.select().from(groupNotes);
  }

  // Import helper methods (with ID specification)
  async createPersonWithId(person: InsertPerson & { id: string }): Promise<Person> {
    const data = { ...person };
    if (data.phone !== undefined) {
      data.phone = cleanPhoneNumberForStorage(data.phone);
    }
    const [newPerson] = await db.insert(people).values(data).returning();
    return newPerson;
  }

  async createGroupWithId(group: InsertGroup & { id: string }): Promise<Group> {
    const [newGroup] = await db.insert(groups).values(group).returning();
    return newGroup;
  }

  async createRelationshipWithId(relationship: InsertRelationship & { id: string }): Promise<Relationship> {
    const [newRelationship] = await db.insert(relationships).values(relationship).returning();
    return newRelationship;
  }

  async createInteractionWithId(interaction: InsertInteraction & { id: string }): Promise<Interaction> {
    const [newInteraction] = await db.insert(interactions).values(interaction).returning();
    return newInteraction;
  }

  async createNoteWithId(note: InsertNote & { id: string }): Promise<Note> {
    const [newNote] = await db.insert(notes).values(note).returning();
    return newNote;
  }

  async createGroupNoteWithId(groupNote: InsertGroupNote & { id: string }): Promise<GroupNote> {
    const [newGroupNote] = await db.insert(groupNotes).values(groupNote).returning();
    return newGroupNote;
  }

  async createSocialAccountWithId(account: InsertSocialAccount & { id: string }): Promise<SocialAccountWithCurrentProfile> {
    const [newAccount] = await db.insert(socialAccounts).values({
      ...account,
      internalAccountCreationDate: account.internalAccountCreationDate || new Date(),
      internalAccountCreationType: account.internalAccountCreationType || "User",
    }).returning();
    await afterAccountInsert(newAccount, "manual");

    return this.buildSocialAccountWithProfile(newAccount, null);
  }

  async getFlowData(personId: string, limit: number, cursor?: string): Promise<FlowResponse> {
    const cursorDate = cursor ? new Date(cursor) : new Date();
    
    // Fetch notes and interactions in parallel
    const [personNotes, personInteractions] = await Promise.all([
      db
        .select()
        .from(notes)
        .where(and(
          eq(notes.personId, personId),
          lt(notes.createdAt, cursorDate),
        ))
        .orderBy(sql`${notes.createdAt} DESC`)
        .limit(limit + 1),
      db
        .select({
          id: interactions.id,
          peopleIds: interactions.peopleIds,
          groupIds: interactions.groupIds,
          typeId: interactions.typeId,
          title: interactions.title,
          date: interactions.date,
          description: interactions.description,
          imageUrl: interactions.imageUrl,
          imageUuid: interactions.imageUuid,
          createdAt: interactions.createdAt,

          type: interactionTypes,
        })
        .from(interactions)
        .leftJoin(interactionTypes, eq(interactions.typeId, interactionTypes.id))
        .where(and(
          sql`${personId} = ANY(${interactions.peopleIds})`,
          lt(interactions.date, cursorDate),
        ))
        .orderBy(sql`${interactions.date} DESC`)
        .limit(limit + 1),
    ]);

    // Transform each type into FlowItem format
    const noteItems: FlowItem[] = personNotes.map(note => ({
      id: note.id,
      type: 'note' as const,
      date: note.createdAt,
      content: note.content,
      imageUrl: note.imageUrl,
      imageUuid: note.imageUuid,
    }));

    const interactionItems: FlowItem[] = personInteractions.map(interaction => ({
      id: interaction.id,
      type: 'interaction' as const,
      date: interaction.date,
      content: interaction.description || '',

      title: interaction.title,
      description: interaction.description,
      interactionType: interaction.type || undefined,
      peopleIds: interaction.peopleIds || [],
      groupIds: interaction.groupIds || [],
      imageUrl: interaction.imageUrl,
      imageUuid: interaction.imageUuid,
    }));

    // Merge and sort all items by date descending
    const allItems = [...noteItems, ...interactionItems]
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    // Check if there are more items
    const hasMore = allItems.length > limit;
    const items = allItems.slice(0, limit);

    // Calculate next cursor from the oldest item
    const nextCursor = hasMore && items.length > 0
      ? items[items.length - 1].date.toISOString()
      : null;

    return {
      items,
      nextCursor,
      hasMore,
    };
  }

  async megaSearch(query: string, options: {
    includePeople?: boolean;
    includeGroups?: boolean;
    includeInteractions?: boolean;
    includeNotes?: boolean;
    includeSocialProfiles?: boolean;
    includeInstagramNotes?: boolean;
    includeDailyNotes?: boolean;
    includeChats?: boolean;
  }): Promise<MegaSearchResult> {
    const results: MegaSearchResult = {
      people: [],
      groups: [],
      interactions: [],
      notes: [],
      socialProfiles: [],
      instagramNotes: [],
      dailyNotes: [],
      chats: [],
    };

    // A leading "@" means "find a social handle": match usernames only (stored without "@").
    const isHandleQuery = query.startsWith("@");
    if (isHandleQuery) {
      query = query.replace(/^@+/, "").trim();
      if (!query) return results;
      options = { includeSocialProfiles: true, includePeople: false, includeGroups: false, includeInteractions: false, includeNotes: false, includeInstagramNotes: false, includeDailyNotes: false, includeChats: false };
    }

    const searchPattern = `%${query}%`;
    const startPattern = `${query}%`;

    const searchPromises: Promise<void>[] = [];

    if (options.includePeople !== false) {
      searchPromises.push(
        db.select().from(people)
          .where(or(
            ilike(people.firstName, searchPattern),
            ilike(people.lastName, searchPattern),
            sql`CONCAT(${people.firstName}, ' ', ${people.lastName}) ILIKE ${searchPattern}`,
            sql`CONCAT(${people.lastName}, ' ', ${people.firstName}) ILIKE ${searchPattern}`,
            ilike(people.nickname, searchPattern),
            ilike(people.maidenName, searchPattern),
            sql`CONCAT(${people.nickname}, ' ', ${people.lastName}) ILIKE ${searchPattern}`,
            ilike(people.company, searchPattern),
            ilike(people.title, searchPattern),
            ilike(people.email, searchPattern),
            ilike(people.phone, searchPattern),
            sql`EXISTS (SELECT 1 FROM unnest(${people.tags}) AS t WHERE t ILIKE ${searchPattern})`
          ))
          .orderBy(
            sql`CASE WHEN ${people.firstName} ILIKE ${startPattern} OR ${people.nickname} ILIKE ${startPattern} OR ${people.lastName} ILIKE ${startPattern} THEN 0 ELSE 1 END`,
            people.firstName,
            people.lastName
          )
          .limit(10)
          .then(res => { results.people = res; })
      );
    }

    if (options.includeGroups !== false) {
      searchPromises.push(
        db.select().from(groups)
          .where(ilike(groups.name, searchPattern))
          .orderBy(
            sql`CASE WHEN ${groups.name} ILIKE ${startPattern} THEN 0 ELSE 1 END`,
            groups.name
          )
          .limit(10)
          .then(res => { results.groups = res; })
      );
    }

    if (options.includeInteractions !== false) {
      searchPromises.push(
        db.select().from(interactions)
          .where(or(
            ilike(interactions.title, searchPattern),
            ilike(interactions.description, searchPattern)
          ))
          .orderBy(interactions.date)
          .limit(10)
          .then(res => { results.interactions = res; })
      );
    }

    if (options.includeNotes !== false) {
      searchPromises.push(
        db.select().from(notes)
          .where(ilike(notes.content, searchPattern))
          .orderBy(notes.createdAt)
          .limit(10)
          .then(res => { results.notes = res; })
      );
    }

    if (options.includeSocialProfiles !== false) {
      searchPromises.push(
        db.select({
            account: socialAccounts,
          })
          .from(socialAccounts)
          .where(and(
            visibleAccount,
            isHandleQuery ? ilike(socialAccounts.username, searchPattern) : or(
              ilike(socialAccounts.username, searchPattern),
              ilike(socialAccounts.nickname, searchPattern),
              ilike(socialAccounts.bio, searchPattern),
              ilike(socialAccounts.accountUrl, searchPattern)
            )
          ))
          .orderBy(
            // Accounts linked to a person or tracked come first, then prefix matches.
            sql`CASE WHEN ${socialAccounts.ownerUuid} IS NOT NULL OR ${socialAccounts.interestLevel} <> 'none' THEN 0 ELSE 1 END`,
            sql`CASE WHEN ${socialAccounts.username} ILIKE ${startPattern} THEN 0 ELSE 1 END`,
            socialAccounts.username
          )
          .limit(10)
          .then(rows => {
            results.socialProfiles = rows.map(row => this.buildSocialAccountWithProfile(row.account, null));
          })
      );
    }

    if (options.includeInstagramNotes !== false) {
      searchPromises.push(searchInstagramNotes(query, 10).then(res => { results.instagramNotes = res; }));
    }

    if (options.includeDailyNotes !== false) {
      searchPromises.push(
        db.select().from(dailyNotes)
          .where(or(
            ilike(dailyNotes.userTitle, searchPattern),
            ilike(dailyNotes.body, searchPattern)
          ))
          .orderBy(desc(dailyNotes.date))
          .limit(10)
          .then(res => { results.dailyNotes = res; })
      );
    }

    if (options.includeChats !== false) {
      searchPromises.push(
        db.select().from(aiChats)
          .where(ilike(aiChats.title, searchPattern))
          .orderBy(desc(aiChats.updatedAt))
          .limit(10)
          .then(res => { results.chats = res; })
      );
    }

    await Promise.all(searchPromises);

    return results;
  }

  async lookupUuid(uuid: string): Promise<UuidLookupResult | null> {
    // Check social accounts first
    const [socialAccount] = await db.select({ id: socialAccounts.id })
      .from(socialAccounts)
      .where(eq(socialAccounts.id, uuid))
      .limit(1);
    if (socialAccount) {
      return { type: 'social_account', id: uuid, route: `/social-accounts/${uuid}` };
    }

    // Check people
    const [person] = await db.select({ id: people.id })
      .from(people)
      .where(eq(people.id, uuid))
      .limit(1);
    if (person) {
      return { type: 'person', id: uuid, route: `/person/${uuid}` };
    }

    // Check photos/images
    const [photo] = await db.select({ id: photos.id })
      .from(photos)
      .where(eq(photos.id, uuid))
      .limit(1);
    if (photo) {
      return { type: 'photo', id: uuid, route: `/image/${uuid}` };
    }

    return null;
  }

  // Task operations
  async createTask(insertTask: InsertTask): Promise<Task> {
    const [task] = await db.insert(tasks).values(insertTask).returning();
    sseManager.broadcast("task.updated", {
      id: task.id,
      type: task.type,
      status: task.status,
      title: task.title,
      progress: task.progress,
      action: "created",
    });
    return task;
  }

  async getNextPendingTask(): Promise<Task | undefined> {
    const [task] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.status, "pending"))
      .orderBy(tasks.createdAt)
      .limit(1);
    return task || undefined;
  }

  async claimNextPendingTask(): Promise<Task | undefined> {
    const [task] = await db
      .update(tasks)
      .set({ status: "in_progress", startedAt: new Date() })
      .where(
        eq(
          tasks.id,
          sql`(SELECT id FROM tasks WHERE status = 'pending' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)`
        )
      )
      .returning();
    if (task) {
      sseManager.broadcast("task.updated", {
        id: task.id,
        type: task.type,
        status: task.status,
        title: task.title,
        progress: task.progress,
        message: task.progressMessage,
        result: task.result,
      });
    }
    return task || undefined;
  }

  async updateTaskStatus(id: string, status: string, result?: string): Promise<Task | undefined> {
    const updates: Partial<typeof tasks.$inferInsert> & { startedAt?: Date; completedAt?: Date } = { status };
    if (status === "in_progress") {
      updates.startedAt = new Date();
    }
    if (status === "completed" || status === "failed" || status === "cancelled") {
      updates.completedAt = new Date();
      updates.progress = 100;
    }
    if (result !== undefined) {
      updates.result = result;
    }
    const [task] = await db
      .update(tasks)
      .set(updates)
      .where(eq(tasks.id, id))
      .returning();
    if (task) {
      sseManager.broadcast("task.updated", {
        id: task.id,
        type: task.type,
        status: task.status,
        title: task.title,
        progress: task.progress,
        result: task.result ? task.result.slice(0, 2000) : null,
        action: "status",
      });
    }
    return task || undefined;
  }

  async updateTaskProgress(id: string, progress: number, message?: string): Promise<void> {
    const updates: Partial<typeof tasks.$inferInsert> = { progress };
    if (message !== undefined) {
      updates.progressMessage = message;
    }
    await db.update(tasks).set(updates).where(eq(tasks.id, id));
    sseManager.broadcast("task.updated", {
      id,
      progress,
      progressMessage: message ?? null,
      action: "progress",
    });
  }

  async getCurrentTasks(recentWindowSeconds: number = 60): Promise<Task[]> {
    const cutoff = new Date(Date.now() - recentWindowSeconds * 1000);
    const activeOrRecent = or(
      inArray(tasks.status, ["pending", "in_progress"]),
      gte(tasks.completedAt, cutoff)
    );
    const whereClause = activeOrRecent;

    const rows = await db
      .select({
        id: tasks.id,

        type: tasks.type,
        status: tasks.status,
        title: tasks.title,
        payload: tasks.payload,
        result: sql<string | null>`LEFT(${tasks.result}, 2000)`,
        progress: tasks.progress,
        progressMessage: tasks.progressMessage,
        createdAt: tasks.createdAt,
        startedAt: tasks.startedAt,
        completedAt: tasks.completedAt,
      })
      .from(tasks)
      .where(whereClause)
      .orderBy(desc(tasks.createdAt));
    return rows as Task[];
  }

  async getTasksByStatus(status: string): Promise<Task[]> {
    const rows = await db
      .select({
        id: tasks.id,

        type: tasks.type,
        status: tasks.status,
        title: tasks.title,
        payload: tasks.payload,
        result: sql<string | null>`LEFT(${tasks.result}, 2000)`,
        progress: tasks.progress,
        progressMessage: tasks.progressMessage,
        createdAt: tasks.createdAt,
        startedAt: tasks.startedAt,
        completedAt: tasks.completedAt,
      })
      .from(tasks)
      .where(eq(tasks.status, status))
      .orderBy(tasks.createdAt);
    return rows as Task[];
  }

  async getAllTasks(limit: number = 100): Promise<Task[]> {
    const rows = await db
      .select({
        id: tasks.id,

        type: tasks.type,
        status: tasks.status,
        title: tasks.title,
        payload: tasks.payload,
        result: sql<string | null>`LEFT(${tasks.result}, 2000)`,
        progress: tasks.progress,
        progressMessage: tasks.progressMessage,
        createdAt: tasks.createdAt,
        startedAt: tasks.startedAt,
        completedAt: tasks.completedAt,
      })
      .from(tasks)
      .orderBy(desc(tasks.createdAt))
      .limit(limit);
    return rows as Task[];
  }

  async getTaskById(id: string): Promise<Task | undefined> {
    const [task] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, id));
    return task || undefined;
  }

  async getLatestTaskByType(type: string): Promise<Task | undefined> {
    const [task] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.type, type))
      .orderBy(desc(tasks.createdAt))
      .limit(1);
    return task || undefined;
  }

  async deleteAllTasks(): Promise<void> {
    await db.delete(tasks);
    sseManager.broadcast("task.updated", { action: "cleared" });
  }

  // Social account post operations
  async getPostsBySocialAccountId(socialAccountId: string, includeDeleted: boolean = false, postType?: string, limit?: number, cursorDate?: Date): Promise<SocialAccountPost[]> {
    const conditions = [postedBy(socialAccountId)];
    if (!includeDeleted) {
      conditions.push(eq(socialAccountPosts.isDeleted, false));
    }
    if (postType) {
      conditions.push(eq(socialAccountPosts.postType, postType));
    }
    if (cursorDate) {
      conditions.push(sql`COALESCE(${socialAccountPosts.postedAt}, ${socialAccountPosts.createdAt}) < ${cursorDate}`);
    }
    const baseQuery = db
      .select()
      .from(socialAccountPosts)
      .where(and(...conditions))
      .orderBy(desc(sql`COALESCE(${socialAccountPosts.postedAt}, ${socialAccountPosts.createdAt})`));

    return await (limit && limit > 0 ? baseQuery.limit(limit) : baseQuery);
  }

  async getAllPosts(): Promise<SocialAccountPost[]> {
    return await db
      .select()
      .from(socialAccountPosts)
      .where(eq(socialAccountPosts.isDeleted, false))
      .orderBy(desc(socialAccountPosts.createdAt));
  }

  async getPostById(id: string): Promise<SocialAccountPost | undefined> {
    const [post] = await db
      .select()
      .from(socialAccountPosts)
      .where(eq(socialAccountPosts.id, id));
    return post || undefined;
  }

  async createPost(post: InsertSocialAccountPost): Promise<SocialAccountPost> {
    // DECISION: a post the user adds by hand is written even for a banned poster (D44 is about imports);
    // it is never pushed, because mayPushAccount refuses a banned account.
    return db.transaction(async (tx) => {
      const [created] = await tx.insert(socialAccountPosts).values(post).returning();
      await enqueuePostChanges(tx, { postId: created.id, before: null, source: "manual", observedAt: new Date() });
      return created;
    });
  }

  async updatePost(id: string, post: Partial<InsertSocialAccountPost>): Promise<SocialAccountPost | undefined> {
    const updated = await db.transaction(async (tx) => {
      const before = centrifugeEnabled() ? await loadPostState(tx, id) : null;
      const [row] = await tx
        .update(socialAccountPosts)
        .set({ ...post, updatedAt: new Date() })
        .where(eq(socialAccountPosts.id, id))
        .returning();
      if (row) await enqueuePostChanges(tx, { postId: id, before, source: "manual", observedAt: new Date() });
      return row;
    });
    if (updated) syncEntityInBackground("post", id);
    return updated || undefined;
  }

  async deletePost(id: string): Promise<void> {
    // summary_jobs.target_id has no FK, so drop the post's jobs explicitly.
    await db.delete(summaryJobs).where(and(eq(summaryJobs.kind, "post"), eq(summaryJobs.targetId, id)));
    await db.delete(socialAccountPosts).where(eq(socialAccountPosts.id, id));
    syncEntityInBackground("post", id);
  }

  async getCommentsByPostId(postId: string): Promise<SocialPostCommentWithAccount[]> {
    const comments = await db
      .select()
      .from(socialPostComments)
      .where(eq(socialPostComments.postId, postId))
      .orderBy(asc(socialPostComments.postedAt));

    if (comments.length === 0) return [];

    const usernames = Array.from(new Set(comments.map((c) => c.username.toLowerCase())));
    const accounts = await db
      .select({ id: socialAccounts.id, username: socialAccounts.username, imageUrl: socialAccounts.imageUrl })
      .from(socialAccounts)
      .where(
        and(
          inArray(sql`LOWER(${socialAccounts.username})`, usernames),
          eq(socialAccounts.typeId, INSTAGRAM_TYPE_ID)
        )
      );

    const accountMap = new Map<string, { id: string; imageUrl: string | null }>();
    for (const acc of accounts) {
      const lower = acc.username.toLowerCase();
      if (!accountMap.has(lower)) {
        accountMap.set(lower, { id: acc.id, imageUrl: acc.imageUrl });
      }
    }

    return comments.map((c) => {
      const acc = accountMap.get(c.username.toLowerCase());
      return {
        ...c,
        accountId: acc?.id ?? null,
        accountImageUrl: acc?.imageUrl ?? null,
      };
    });
  }

  // Photo operations
  async insertPhoto(photo: InsertPhoto): Promise<Photo> {
    const [created] = await db
      .insert(photos)
      .values(photo)
      .returning();
    return created;
  }

  async getPhotoById(id: string): Promise<Photo | undefined> {
    const [photo] = await db
      .select()
      .from(photos)
      .where(eq(photos.id, id));
    return photo || undefined;
  }

  async getPhotoByLocation(location: string): Promise<Photo | undefined> {
    const [photo] = await db
      .select()
      .from(photos)
      .where(eq(photos.location, location));
    return photo || undefined;
  }

  async listPhotos(options: { prmLocationPrefix?: string; limit?: number; offset?: number; excludeSubImages?: boolean } = {}): Promise<{ items: (Photo & { isVideo: boolean })[]; total: number }> {
    const { prmLocationPrefix, limit = 100, offset = 0, excludeSubImages } = options;
    
    const conditions = [];
    if (prmLocationPrefix) {
      conditions.push(sql`${photos.prmLocation} LIKE ${prmLocationPrefix + '%'}`);
    }
    if (excludeSubImages) {
      conditions.push(eq(photos.isSubImage, false));
    }

    const whereCondition = conditions.length > 0
      ? and(...conditions)
      : undefined;

    // id tiebreaker: photos imported in bulk share uploadedAt, and without a total order
    // offset pages can overlap (duplicate rows across pages).
    // isVideo: the photo is the cover frame (first slide) of a post with a stored
    // video — the same rule resolvePhotoSources uses to hand the image page its video.
    const isVideo = sql<boolean>`${photos.prmLocation} LIKE 'post:%' AND EXISTS (
      SELECT 1 FROM ${socialAccountPosts} p
      WHERE p.id = substring(${photos.prmLocation} from 6)
        AND p.metadata->>'videoUrl' IS NOT NULL
        AND starts_with(p.content, '[' || to_json(${photos.location})::text)
    )`;
    const [items, countResult] = await Promise.all([
      db.select({ ...getTableColumns(photos), isVideo }).from(photos).where(whereCondition).orderBy(desc(photos.uploadedAt), desc(photos.id)).limit(limit).offset(offset),
      db.select({ count: sql<number>`count(*)::int` }).from(photos).where(whereCondition),
    ]);

    return { items, total: countResult[0]?.count ?? 0 };
  }

  async updatePhotoLocation(oldLocation: string, newLocation: string): Promise<void> {
    await db
      .update(photos)
      .set({ location: newLocation })
      .where(eq(photos.location, oldLocation));
  }

  async updatePhotoMeta(id: string, data: Partial<Pick<Photo, 'fileHash' | 'widthPx' | 'heightPx' | 'metadata' | 'imageDescription' | 'imageDescriptionAt' | 'faceUuids' | 'faceIdAt' | 'processedAt'>>): Promise<void> {
    if (Object.keys(data).length === 0) return;
    await db.update(photos).set(data as any).where(eq(photos.id, id));
  }

  async getPhotoByHash(fileHash: string): Promise<Photo | undefined> {
    const [photo] = await db.select().from(photos).where(eq(photos.fileHash, fileHash));
    return photo || undefined;
  }

  async getPhotoParent(subImageId: string): Promise<Photo | undefined> {
    const subImage = await this.getPhotoById(subImageId);
    if (subImage) {
      // 1. Check ogMetadata.derivedFromPhotoId
      const derivedFromId = (subImage.ogMetadata as any)?.derivedFromPhotoId;
      if (derivedFromId) {
        const parent = await this.getPhotoById(derivedFromId);
        if (parent) return parent;
      }

      // 2. If it's a profile image (profile_image:<socialAccountId>), find parent HQ photo
      if (subImage.prmLocation?.startsWith("profile_image:")) {
        const [hqPhoto] = await db
          .select()
          .from(photos)
          .where(
            and(
              eq(photos.prmLocation, subImage.prmLocation),
              eq(photos.isSubImage, false),
              ne(photos.id, subImage.id)
            )
          )
          .orderBy(desc(photos.widthPx))
          .limit(1);
        if (hqPhoto) return hqPhoto;

        // Prefer 1080 version (with the 150 as a backup)
        // If no HQ photo exists, return the subImage (150 version) itself as the backup
        return subImage;
      }
    }

    // 3. Find a photo whose faceUuids JSONB array contains an entry with this subImagePhotoId
    const [photo] = await db
      .select()
      .from(photos)
      .where(sql`${photos.faceUuids} @> ${JSON.stringify([{ subImagePhotoId: subImageId }])}::jsonb`)
      .limit(1);
    if (photo) return photo;

    return subImage || undefined;
  }

  private computeGroupStatus(
    fallback: string,
    counts: { total: number; pending: number; in_progress: number; completed: number; failed: number; cancelled: number }
  ): string {
    if (counts.total === 0) return fallback;
    if (counts.in_progress > 0 || (counts.pending > 0 && (counts.completed > 0 || counts.failed > 0))) {
      return "in_progress";
    }
    if (counts.pending > 0) {
      return "pending";
    }
    if (counts.cancelled === counts.total) {
      return "cancelled";
    }
    if (counts.failed > 0 && counts.completed === 0) {
      return "failed";
    }
    return "completed";
  }

  // Image task group operations
  async createImageTaskGroup(group: InsertImageTaskGroup): Promise<ImageTaskGroup> {
    const [created] = await db.insert(imageTaskGroups).values(group).returning();
    return created;
  }

  async getImageTaskGroupById(id: string): Promise<(ImageTaskGroup & {
    counts?: { total: number; pending: number; in_progress: number; completed: number; failed: number; cancelled: number };
  }) | undefined> {
    const [group] = await db
      .select()
      .from(imageTaskGroups)
      .where(eq(imageTaskGroups.id, id));
    if (!group) return undefined;

    const [counts] = await db
      .select({
        total: sql<number>`count(*)::int`,
        pending: sql<number>`count(*) filter (where ${imageTasks.status} = 'pending')::int`,
        inProgress: sql<number>`count(*) filter (where ${imageTasks.status} = 'in_progress')::int`,
        completed: sql<number>`count(*) filter (where ${imageTasks.status} = 'completed')::int`,
        failed: sql<number>`count(*) filter (where ${imageTasks.status} = 'failed')::int`,
        cancelled: sql<number>`count(*) filter (where ${imageTasks.status} = 'cancelled')::int`,
      })
      .from(imageTasks)
      .where(eq(imageTasks.imageTaskGroupId, id));

    return {
      ...group,
      counts: counts ? {
        total: counts.total,
        pending: counts.pending,
        in_progress: counts.inProgress,
        completed: counts.completed,
        failed: counts.failed,
        cancelled: counts.cancelled,
      } : { total: 0, pending: 0, in_progress: 0, completed: 0, failed: 0, cancelled: 0 },
    };
  }

  async syncImageTaskGroupStatus(groupId: string): Promise<void> {
    const [counts] = await db
      .select({
        total: sql<number>`count(*)::int`,
        pending: sql<number>`count(*) filter (where ${imageTasks.status} = 'pending')::int`,
        inProgress: sql<number>`count(*) filter (where ${imageTasks.status} = 'in_progress')::int`,
        completed: sql<number>`count(*) filter (where ${imageTasks.status} = 'completed')::int`,
        failed: sql<number>`count(*) filter (where ${imageTasks.status} = 'failed')::int`,
        cancelled: sql<number>`count(*) filter (where ${imageTasks.status} = 'cancelled')::int`,
      })
      .from(imageTasks)
      .where(eq(imageTasks.imageTaskGroupId, groupId));

    if (!counts || counts.total === 0) return;

    const [group] = await db.select().from(imageTaskGroups).where(eq(imageTaskGroups.id, groupId));
    if (!group) return;

    const computedStatus = this.computeGroupStatus(group.status, {
      total: counts.total,
      pending: counts.pending,
      in_progress: counts.inProgress,
      completed: counts.completed,
      failed: counts.failed,
      cancelled: counts.cancelled,
    });

    const updates: Partial<typeof imageTaskGroups.$inferInsert> = { status: computedStatus };
    if (computedStatus === "in_progress" && !group.startedAt) {
      updates.startedAt = new Date();
    }
    if ((computedStatus === "completed" || computedStatus === "failed" || computedStatus === "cancelled") && !group.completedAt) {
      updates.completedAt = new Date();
    }
    await db.update(imageTaskGroups).set(updates).where(eq(imageTaskGroups.id, groupId));
  }

  async listImageTaskGroups(options: { kind?: string; status?: string; search?: string; limit?: number; offset?: number } = {}) {
    const { kind, status, search, limit = 25, offset = 0 } = options;
    const conditions = [];
    if (kind && kind !== "all") conditions.push(eq(imageTaskGroups.kind, kind));
    if (status && status !== "all") conditions.push(eq(imageTaskGroups.status, status));
    if (search && search.trim()) {
      conditions.push(sql`${imageTaskGroups.title} ILIKE ${'%' + search.trim() + '%'}`);
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [groups, totalResult] = await Promise.all([
      whereClause
        ? db.select().from(imageTaskGroups).where(whereClause).orderBy(desc(imageTaskGroups.createdAt)).limit(limit).offset(offset)
        : db.select().from(imageTaskGroups).orderBy(desc(imageTaskGroups.createdAt)).limit(limit).offset(offset),
      whereClause
        ? db.select({ count: sql<number>`count(*)::int` }).from(imageTaskGroups).where(whereClause)
        : db.select({ count: sql<number>`count(*)::int` }).from(imageTaskGroups),
    ]);

    if (groups.length === 0) {
      return { items: [], total: totalResult[0]?.count ?? 0 };
    }

    const groupIds = groups.map(g => g.id);

    const countsRows = await db
      .select({
        groupId: imageTasks.imageTaskGroupId,
        total: sql<number>`count(*)::int`,
        pending: sql<number>`count(*) filter (where ${imageTasks.status} = 'pending')::int`,
        inProgress: sql<number>`count(*) filter (where ${imageTasks.status} = 'in_progress')::int`,
        completed: sql<number>`count(*) filter (where ${imageTasks.status} = 'completed')::int`,
        failed: sql<number>`count(*) filter (where ${imageTasks.status} = 'failed')::int`,
        cancelled: sql<number>`count(*) filter (where ${imageTasks.status} = 'cancelled')::int`,
      })
      .from(imageTasks)
      .where(inArray(imageTasks.imageTaskGroupId, groupIds))
      .groupBy(imageTasks.imageTaskGroupId);

    const countsMap = new Map<string, { total: number; pending: number; in_progress: number; completed: number; failed: number; cancelled: number }>();
    for (const row of countsRows) {
      if (row.groupId) {
        countsMap.set(row.groupId, {
          total: row.total,
          pending: row.pending,
          in_progress: row.inProgress,
          completed: row.completed,
          failed: row.failed,
          cancelled: row.cancelled,
        });
      }
    }

    const items = groups.map(g => {
      const counts = countsMap.get(g.id) ?? { total: 0, pending: 0, in_progress: 0, completed: 0, failed: 0, cancelled: 0 };
      const computedStatus = this.computeGroupStatus(g.status, counts);
      return {
        ...g,
        status: computedStatus,
        counts,
      };
    });

    return { items, total: totalResult[0]?.count ?? 0 };
  }

  async cancelImageTaskGroup(id: string): Promise<number> {
    const whereGroup = eq(imageTaskGroups.id, id);
    await db
      .update(imageTaskGroups)
      .set({ status: "cancelled", completedAt: new Date() })
      .where(whereGroup);

    const updated = await db
      .update(imageTasks)
      .set({ status: "cancelled", completedAt: new Date() })
      .where(and(eq(imageTasks.imageTaskGroupId, id), sql`${imageTasks.status} IN ('pending', 'in_progress')`))
      .returning({ id: imageTasks.id });

    sseManager.broadcast("image_task.updated", { imageTaskGroupId: id, action: "group" });
    return updated.length;
  }

  async deleteImageTaskGroup(id: string): Promise<void> {
    const whereGroup = eq(imageTaskGroups.id, id);
    await db.delete(imageTasks).where(eq(imageTasks.imageTaskGroupId, id));
    await db.delete(imageTaskGroups).where(whereGroup);
    sseManager.broadcast("image_task.updated", { imageTaskGroupId: id, action: "group" });
  }

  // Image task operations
  async createImageTask(task: InsertImageTask): Promise<ImageTask> {
    const [created] = await db.insert(imageTasks).values(task).returning();
    sseManager.broadcast("image_task.updated", {
      id: created.id,
      parentTaskId: created.parentTaskId ?? null,
      imageTaskGroupId: created.imageTaskGroupId ?? null,
      status: created.status,
      action: "created",
    });
    return created;
  }

  async createImageTasksBatch(tasks: InsertImageTask[]): Promise<ImageTask[]> {
    if (tasks.length === 0) return [];
    const allCreated: ImageTask[] = [];
    for (let i = 0; i < tasks.length; i += 500) {
      const chunk = tasks.slice(i, i + 500);
      const inserted = await db.insert(imageTasks).values(chunk).returning();
      allCreated.push(...inserted);
    }
    for (const created of allCreated) {
      sseManager.broadcast("image_task.updated", {
        id: created.id,
        parentTaskId: created.parentTaskId ?? null,
        imageTaskGroupId: created.imageTaskGroupId ?? null,
        status: created.status,
        action: "created",
      });
    }
    return allCreated;
  }

  async getImageTaskById(id: string): Promise<ImageTask | undefined> {
    const [task] = await db
      .select()
      .from(imageTasks)
      .where(eq(imageTasks.id, id));
    return task || undefined;
  }

  /**
   * Queue polling — deliberately unfiltered; the worker runs it as the system.
   * Atomically moves the oldest pending task matching the filter to in_progress
   * (SKIP LOCKED), so several lanes can claim at once without doubling up.
   */
  async claimNextImageTask(filter: { types?: string[]; excludeTypes?: string[] }): Promise<ImageTask | undefined> {
    const conds = [eq(imageTasks.status, "pending")];
    if (filter.types) {
      if (filter.types.length === 0) return undefined;
      conds.push(inArray(imageTasks.type, filter.types));
    }
    if (filter.excludeTypes?.length) conds.push(notInArray(imageTasks.type, filter.excludeTypes));
    const next = db
      .select({ id: imageTasks.id })
      .from(imageTasks)
      .where(and(...conds))
      .orderBy(imageTasks.createdAt)
      .limit(1)
      .for("update", { skipLocked: true });
    const [task] = await db
      .update(imageTasks)
      .set({ status: "in_progress", startedAt: new Date() })
      .where(eq(imageTasks.id, sql`(${next})`))
      .returning();
    if (task?.imageTaskGroupId) {
      void this.syncImageTaskGroupStatus(task.imageTaskGroupId);
    }
    if (task) {
      sseManager.broadcast("image_task.updated", {
        id: task.id,
        parentTaskId: task.parentTaskId ?? null,
        imageTaskGroupId: task.imageTaskGroupId ?? null,
        status: task.status,
        action: "status",
      });
    }
    return task || undefined;
  }

  async updateImageTaskStatus(id: string, status: string, result?: string): Promise<void> {
    const updates: Partial<typeof imageTasks.$inferInsert> & { startedAt?: Date; completedAt?: Date } = { status };
    if (status === "in_progress") updates.startedAt = new Date();
    if (status === "completed" || status === "failed" || status === "cancelled") {
      updates.completedAt = new Date();
      if (status === "completed") updates.progress = 100;
    }
    if (result !== undefined) updates.result = result;
    const [task] = await db
      .update(imageTasks)
      .set(updates)
      .where(eq(imageTasks.id, id))
      .returning({
        id: imageTasks.id,
        parentTaskId: imageTasks.parentTaskId,
        imageTaskGroupId: imageTasks.imageTaskGroupId,
      });

    if (task?.imageTaskGroupId) {
      await this.syncImageTaskGroupStatus(task.imageTaskGroupId);
    }
    if (task) {
      sseManager.broadcast("image_task.updated", {
        id: task.id,
        parentTaskId: task.parentTaskId ?? null,
        imageTaskGroupId: task.imageTaskGroupId ?? null,
        status,
        action: "status",
      });
    }
  }

  async updateImageTaskProgress(id: string, progress: number, message?: string): Promise<void> {
    const updates: Partial<typeof imageTasks.$inferInsert> = { progress };
    if (message !== undefined) updates.progressMessage = message;
    const [task] = await db
      .update(imageTasks)
      .set(updates)
      .where(eq(imageTasks.id, id))
      .returning({
        id: imageTasks.id,
        parentTaskId: imageTasks.parentTaskId,
        imageTaskGroupId: imageTasks.imageTaskGroupId,
      });
    if (task) {
      sseManager.broadcast("image_task.updated", {
        id: task.id,
        parentTaskId: task.parentTaskId ?? null,
        imageTaskGroupId: task.imageTaskGroupId ?? null,
        progress,
        progressMessage: message ?? null,
        action: "progress",
      });
    }
  }

  async getCurrentImageTasks(recentWindowSeconds: number = 60, limit: number = 50): Promise<ImageTask[]> {
    const cutoff = new Date(Date.now() - recentWindowSeconds * 1000);
    const activeOrRecent = or(
      inArray(imageTasks.status, ["pending", "in_progress"]),
      gte(imageTasks.completedAt, cutoff)
    );
    const whereClause = activeOrRecent;

    const rows = await db
      .select()
      .from(imageTasks)
      .where(whereClause)
      .orderBy(desc(imageTasks.createdAt))
      .limit(limit);
    return rows as ImageTask[];
  }

  async listImageTasks(options: { type?: string; status?: string; parentTaskId?: string; imageTaskGroupId?: string; limit?: number; offset?: number } = {}): Promise<{ items: ImageTask[]; total: number }> {
    const { type, status, parentTaskId, imageTaskGroupId, limit = 25, offset = 0 } = options;
    const conditions = [];
    if (type && type !== "all") conditions.push(eq(imageTasks.type, type));
    if (status && status !== "all") conditions.push(eq(imageTasks.status, status));
    if (parentTaskId) conditions.push(eq(imageTasks.parentTaskId, parentTaskId));
    if (imageTaskGroupId) conditions.push(eq(imageTasks.imageTaskGroupId, imageTaskGroupId));
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [items, countResult] = await Promise.all([
      whereClause
        ? db.select().from(imageTasks).where(whereClause).orderBy(desc(imageTasks.createdAt)).limit(limit).offset(offset)
        : db.select().from(imageTasks).orderBy(desc(imageTasks.createdAt)).limit(limit).offset(offset),
      whereClause
        ? db.select({ count: sql<number>`count(*)::int` }).from(imageTasks).where(whereClause)
        : db.select({ count: sql<number>`count(*)::int` }).from(imageTasks),
    ]);
    return { items, total: countResult[0]?.count ?? 0 };
  }

  async cancelImageTask(id: string): Promise<void> {
    const [task] = await db
      .update(imageTasks)
      .set({ status: "cancelled", completedAt: new Date() })
      .where(and(eq(imageTasks.id, id), sql`${imageTasks.status} IN ('pending', 'in_progress')`))
      .returning({
        id: imageTasks.id,
        parentTaskId: imageTasks.parentTaskId,
        imageTaskGroupId: imageTasks.imageTaskGroupId,
      });
    if (task?.imageTaskGroupId) {
      await this.syncImageTaskGroupStatus(task.imageTaskGroupId);
    }
    if (task) {
      sseManager.broadcast("image_task.updated", {
        id: task.id,
        parentTaskId: task.parentTaskId ?? null,
        imageTaskGroupId: task.imageTaskGroupId ?? null,
        status: "cancelled",
        action: "status",
      });
    }
  }

  // Daily note helpers
  private isDailyNoteEditable(dateStr: string): boolean {
    const today = new Date();
    const noteDate = new Date(dateStr + "T00:00:00");
    const diffMs = today.getTime() - noteDate.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    return diffDays <= 1;
  }

  private isDailyNoteLockedEditable(dateStr: string): boolean {
    // Notes that are 2 or more days old can still be edited with PIN authorization
    const today = new Date();
    const noteDate = new Date(dateStr + "T00:00:00");
    const diffMs = today.getTime() - noteDate.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    return diffDays >= 2;
  }

  private async buildDailyNoteWithDetails(note: DailyNote): Promise<DailyNoteWithDetails> {
    const [events, parties, auditLogs] = await Promise.all([
      db.select().from(dailyNoteEvents).where(eq(dailyNoteEvents.dailyNoteId, note.id)).orderBy(dailyNoteEvents.position),
      db.select().from(dailyNoteInvolvedParties).where(eq(dailyNoteInvolvedParties.dailyNoteId, note.id)),
      db.select().from(dailyNoteAuditLogs).where(eq(dailyNoteAuditLogs.dailyNoteId, note.id)).orderBy(dailyNoteAuditLogs.timestamp),
    ]);

    // Resolve human-readable labels for each party
    const personIds = parties.filter(p => p.partyType === "person").map(p => p.refId);
    const groupIds = parties.filter(p => p.partyType === "group").map(p => p.refId);
    const socialIds = parties.filter(p => p.partyType === "social_account").map(p => p.refId);

    const [personRows, groupRows, socialRows] = await Promise.all([
      personIds.length > 0
        ? db.select({ id: people.id, firstName: people.firstName, lastName: people.lastName }).from(people).where(inArray(people.id, personIds))
        : [],
      groupIds.length > 0
        ? db.select({ id: groups.id, name: groups.name }).from(groups).where(inArray(groups.id, groupIds))
        : [],
      socialIds.length > 0
        ? db.select({ id: socialAccounts.id, username: socialAccounts.username }).from(socialAccounts).where(inArray(socialAccounts.id, socialIds))
        : [],
    ]);

    const labelMap: Record<string, string> = {};
    (personRows as { id: string; firstName: string | null; lastName: string | null }[]).forEach(p => {
      labelMap[p.id] = `${p.firstName ?? ""} ${p.lastName ?? ""}`.trim() || p.id;
    });
    (groupRows as { id: string; name: string }[]).forEach(g => { labelMap[g.id] = g.name || g.id; });
    (socialRows as { id: string; username: string }[]).forEach(s => { labelMap[s.id] = s.username || s.id; });

    const involvedParties: DailyNoteInvolvedPartyWithLabel[] = parties.map(p => ({
      ...p,
      label: labelMap[p.refId] ?? p.refId,
    }));

    return {
      ...note,
      events,
      involvedParties,
      auditLogs,
      isEditable: this.isDailyNoteEditable(note.date),
      isLockedEditable: this.isDailyNoteLockedEditable(note.date),
    };
  }

  async listDailyNotes(): Promise<DailyNoteWithDetails[]> {
    const allNotes = await db
      .select()
      .from(dailyNotes)
      .orderBy(desc(dailyNotes.date));

    if (allNotes.length === 0) return [];

    const noteIds = allNotes.map((n) => n.id);

    const [allEvents, allParties, allAuditLogs] = await Promise.all([
      db.select().from(dailyNoteEvents).where(inArray(dailyNoteEvents.dailyNoteId, noteIds)).orderBy(dailyNoteEvents.position),
      db.select().from(dailyNoteInvolvedParties).where(inArray(dailyNoteInvolvedParties.dailyNoteId, noteIds)),
      db.select().from(dailyNoteAuditLogs).where(inArray(dailyNoteAuditLogs.dailyNoteId, noteIds)).orderBy(dailyNoteAuditLogs.timestamp),
    ]);

    // Resolve labels across all parties in single batch queries
    const personIds = Array.from(new Set(allParties.filter((p) => p.partyType === "person").map((p) => p.refId)));
    const groupIds = Array.from(new Set(allParties.filter((p) => p.partyType === "group").map((p) => p.refId)));
    const socialIds = Array.from(new Set(allParties.filter((p) => p.partyType === "social_account").map((p) => p.refId)));

    const [personRows, groupRows, socialRows] = await Promise.all([
      personIds.length > 0
        ? db.select({ id: people.id, firstName: people.firstName, lastName: people.lastName }).from(people).where(inArray(people.id, personIds))
        : [],
      groupIds.length > 0
        ? db.select({ id: groups.id, name: groups.name }).from(groups).where(inArray(groups.id, groupIds))
        : [],
      socialIds.length > 0
        ? db.select({ id: socialAccounts.id, username: socialAccounts.username }).from(socialAccounts).where(inArray(socialAccounts.id, socialIds))
        : [],
    ]);

    const labelMap: Record<string, string> = {};
    (personRows as { id: string; firstName: string | null; lastName: string | null }[]).forEach((p) => {
      labelMap[p.id] = `${p.firstName ?? ""} ${p.lastName ?? ""}`.trim() || p.id;
    });
    (groupRows as { id: string; name: string }[]).forEach((g) => {
      labelMap[g.id] = g.name || g.id;
    });
    (socialRows as { id: string; username: string }[]).forEach((s) => {
      labelMap[s.id] = s.username || s.id;
    });

    const eventsByNoteId = new Map<string, DailyNoteEvent[]>();
    for (const e of allEvents) {
      const list = eventsByNoteId.get(e.dailyNoteId) || [];
      list.push(e);
      eventsByNoteId.set(e.dailyNoteId, list);
    }

    const partiesByNoteId = new Map<string, DailyNoteInvolvedPartyWithLabel[]>();
    for (const p of allParties) {
      const partyWithLabel: DailyNoteInvolvedPartyWithLabel = {
        ...p,
        label: labelMap[p.refId] ?? p.refId,
      };
      const list = partiesByNoteId.get(p.dailyNoteId) || [];
      list.push(partyWithLabel);
      partiesByNoteId.set(p.dailyNoteId, list);
    }

    const logsByNoteId = new Map<string, DailyNoteAuditLog[]>();
    for (const l of allAuditLogs) {
      const list = logsByNoteId.get(l.dailyNoteId) || [];
      list.push(l);
      logsByNoteId.set(l.dailyNoteId, list);
    }

    return allNotes.map((note) => ({
      ...note,
      events: eventsByNoteId.get(note.id) || [],
      involvedParties: partiesByNoteId.get(note.id) || [],
      auditLogs: logsByNoteId.get(note.id) || [],
      isEditable: this.isDailyNoteEditable(note.date),
      isLockedEditable: this.isDailyNoteLockedEditable(note.date),
    }));
  }

  async getDailyNoteById(id: string): Promise<DailyNoteWithDetails | undefined> {
    const [note] = await db
      .select()
      .from(dailyNotes)
      .where(eq(dailyNotes.id, id));
    if (!note) return undefined;
    return this.buildDailyNoteWithDetails(note);
  }

  async getDailyNoteByDate(date: string): Promise<DailyNoteWithDetails | undefined> {
    // A date is unique per user, not per instance — scope before picking one.
    const [note] = await db
      .select()
      .from(dailyNotes)
      .where(eq(dailyNotes.date, date));
    if (!note) return undefined;
    return this.buildDailyNoteWithDetails(note);
  }

  async createDailyNote(data: InsertDailyNote): Promise<DailyNoteWithDetails> {
    const [note] = await db.insert(dailyNotes).values(data).returning();
    // Add audit log entry for creation
    await db.insert(dailyNoteAuditLogs).values({ dailyNoteId: note.id, action: "created", pinUsed: false });
    return this.buildDailyNoteWithDetails(note);
  }

  async updateDailyNote(id: string, data: Partial<InsertDailyNote>): Promise<DailyNoteWithDetails | undefined> {
    const [updated] = await db.update(dailyNotes).set({ ...data, updatedAt: new Date() }).where(eq(dailyNotes.id, id)).returning();
    if (!updated) return undefined;
    return this.buildDailyNoteWithDetails(updated);
  }

  async deleteDailyNote(id: string): Promise<void> {
    await db.delete(dailyNotes).where(eq(dailyNotes.id, id));
  }

  async replaceDailyNoteEvents(dailyNoteId: string, events: Array<{ text: string; position: number }>): Promise<DailyNoteEvent[]> {
    return await db.transaction(async (tx) => {
      await tx.delete(dailyNoteEvents).where(eq(dailyNoteEvents.dailyNoteId, dailyNoteId));
      if (events.length === 0) return [];
      const inserted = await tx.insert(dailyNoteEvents).values(events.map(e => ({ dailyNoteId, text: e.text, position: e.position }))).returning();
      return inserted.sort((a, b) => a.position - b.position);
    });
  }

  async replaceDailyNoteParties(dailyNoteId: string, parties: Array<{ partyType: string; refId: string }>): Promise<DailyNoteInvolvedParty[]> {
    return await db.transaction(async (tx) => {
      await tx.delete(dailyNoteInvolvedParties).where(eq(dailyNoteInvolvedParties.dailyNoteId, dailyNoteId));
      if (parties.length === 0) return [];
      const inserted = await tx.insert(dailyNoteInvolvedParties).values(parties.map(p => ({ dailyNoteId, partyType: p.partyType, refId: p.refId }))).returning();
      return inserted;
    });
  }

  async addDailyNoteAuditLog(dailyNoteId: string, action: string, pinUsed: boolean): Promise<DailyNoteAuditLog> {
    const [log] = await db.insert(dailyNoteAuditLogs).values({ dailyNoteId, action, pinUsed }).returning();
    return log;
  }

  async getDailyNoteAuditLogs(dailyNoteId: string): Promise<DailyNoteAuditLog[]> {
    return db.select().from(dailyNoteAuditLogs).where(eq(dailyNoteAuditLogs.dailyNoteId, dailyNoteId)).orderBy(dailyNoteAuditLogs.timestamp);
  }

  async deleteInstagramImageUrls(): Promise<{
    profileImagesCleared: number;
    postsCleared: number;
    photosDeleted: number;
    deletedPhotos?: { id: string; vectorId: string | null }[];
  }> {
    const igPattern = '(cdninstagram\\.com|fbcdn\\.net)';

    const [imgUrlResult, extImgUrlResult, postsResult, photosResult] = await Promise.all([
      db
        .update(socialAccounts)
        .set({ imageUrl: null })
        .where(sql`${socialAccounts.imageUrl} ~ ${igPattern}`)
        .returning({ id: socialAccounts.id }),
      db
        .update(socialAccounts)
        .set({ externalImageUrl: null })
        .where(sql`${socialAccounts.externalImageUrl} ~ ${igPattern}`)
        .returning({ id: socialAccounts.id }),
      db
        .update(socialAccountPosts)
        .set({ content: null })
        .where(sql`${socialAccountPosts.content} ~ ${igPattern}`)
        .returning({ id: socialAccountPosts.id }),
      db
        .delete(photos)
        .where(sql`${photos.location} ~ ${igPattern}`)
        .returning({ id: photos.id, vectorId: photos.vectorId }),
    ]);

    const clearedAccountIds = new Set([
      ...imgUrlResult.map((r) => r.id),
      ...extImgUrlResult.map((r) => r.id),
    ]);

    return {
      profileImagesCleared: clearedAccountIds.size,
      postsCleared: postsResult.length,
      photosDeleted: photosResult.length,
      deletedPhotos: photosResult,
    };
  }

  async deleteOrphanPhotos(): Promise<{
    photosDeleted: number;
    filesDeleted: number;
    deletedPhotos?: { id: string; location: string; vectorId: string | null }[];
  }> {
    // 1. Gather all active image URLs and UUIDs
    const activeUrls = new Set<string>();
    const activeUuids = new Set<string>();

    // Query active URLs/UUIDs from each table
    const [
      peopleRows,
      noteRows,
      interactionRows,
      groupRows,
      profileRows,
      versionRows,
      historyRows,
      postRows,
      messageRows,
    ] = await Promise.all([
      db.select({ imageUrl: people.imageUrl }).from(people),
      db.select({ imageUrl: notes.imageUrl, imageUuid: notes.imageUuid }).from(notes),
      db.select({ imageUrl: interactions.imageUrl, imageUuid: interactions.imageUuid }).from(interactions),
      db.select({ imageUrl: groups.imageUrl }).from(groups),
      db.select({ imageUrl: socialAccounts.imageUrl, externalImageUrl: socialAccounts.externalImageUrl }).from(socialAccounts),
      db.select({ imageUrl: socialProfileVersions.imageUrl, externalImageUrl: socialProfileVersions.externalImageUrl }).from(socialProfileVersions),
      db.select({ previousImageUrl: socialAccountHistory.previousImageUrl }).from(socialAccountHistory),
      db.select({ content: socialAccountPosts.content }).from(socialAccountPosts),
      db.select({ imageUuids: messages.imageUuids }).from(messages),
    ]);
    // The 1080s still parked in the retired _hq columns are active until the tier migration moves them.
    const legacyHq = await legacyHqImageUrls();

    for (const r of peopleRows) if (r.imageUrl) activeUrls.add(r.imageUrl);
    for (const r of noteRows) {
      if (r.imageUrl) activeUrls.add(r.imageUrl);
      if (r.imageUuid) activeUuids.add(r.imageUuid);
    }
    for (const r of interactionRows) {
      if (r.imageUrl) activeUrls.add(r.imageUrl);
      if (r.imageUuid) activeUuids.add(r.imageUuid);
    }
    for (const r of groupRows) if (r.imageUrl) activeUrls.add(r.imageUrl);
    for (const r of profileRows) {
      if (r.imageUrl) activeUrls.add(r.imageUrl);
      if (r.externalImageUrl) activeUrls.add(r.externalImageUrl);
    }
    for (const r of versionRows) {
      if (r.imageUrl) activeUrls.add(r.imageUrl);
      if (r.externalImageUrl) activeUrls.add(r.externalImageUrl);
    }
    for (const r of historyRows) {
      if (r.previousImageUrl) activeUrls.add(r.previousImageUrl);
    }
    for (const r of legacyHq.accounts) activeUrls.add(r.imageUrlHq);
    for (const r of legacyHq.history) activeUrls.add(r.previousImageUrlHq);
    for (const r of postRows) {
      if (r.content) {
        try {
          const urls = JSON.parse(r.content);
          if (Array.isArray(urls)) {
            for (const u of urls) if (u) activeUrls.add(u);
          }
        } catch {}
      }
    }
    for (const r of messageRows) {
      if (Array.isArray(r.imageUuids)) {
        for (const id of r.imageUuids) if (id) activeUuids.add(id);
      }
    }

    // 2. Fetch all photos in the database (only columns needed for orphan detection and deletion)
    const allPhotos = await db
      .select({
        id: photos.id,
        location: photos.location,
        vectorId: photos.vectorId,
        ogMetadata: photos.ogMetadata,
        faceUuids: photos.faceUuids,
      })
      .from(photos);

    // 3. Determine which ones are active
    const activePhotoIds = new Set<string>();

    // Pass 1: Mark photos active by direct URL or UUID match
    for (const photo of allPhotos) {
      if (activeUrls.has(photo.location) || activeUuids.has(photo.id)) {
        activePhotoIds.add(photo.id);
      }
    }

    // Pass 2a: Mark parent photos active if any of their sub-images are active.
    for (const photo of allPhotos) {
      if (activePhotoIds.has(photo.id)) {
        const derivedFromId = (photo.ogMetadata as any)?.derivedFromPhotoId;
        if (derivedFromId) {
          activePhotoIds.add(derivedFromId);
        }
      }
      if (photo.faceUuids && !activePhotoIds.has(photo.id)) {
        const faceArr = photo.faceUuids as Array<{ subImagePhotoId?: string }>;
        if (Array.isArray(faceArr)) {
          for (const item of faceArr) {
            if (item?.subImagePhotoId && activePhotoIds.has(item.subImagePhotoId)) {
              activePhotoIds.add(photo.id);
              break;
            }
          }
        }
      }
    }

    // Pass 2b: Mark sub-images (face crops / thumbs) active if their parent is active.
    for (const photo of allPhotos) {
      if (photo.faceUuids && activePhotoIds.has(photo.id)) {
        const faceArr = photo.faceUuids as Array<{ subImagePhotoId?: string }>;
        if (Array.isArray(faceArr)) {
          for (const item of faceArr) {
            if (item?.subImagePhotoId) {
              activePhotoIds.add(item.subImagePhotoId);
            }
          }
        }
      }
      const derivedFromId = (photo.ogMetadata as any)?.derivedFromPhotoId;
      if (derivedFromId && activePhotoIds.has(derivedFromId)) {
        activePhotoIds.add(photo.id);
      }
    }

    // 4. Identify orphans
    const orphans = allPhotos.filter(photo => !activePhotoIds.has(photo.id));

    // 5. Delete orphans (both records and files) with bounded S3 concurrency
    let filesDeleted = 0;
    const deletedPhotosList: Array<{ id: string; location: string; vectorId: string | null }> = [];
    const orphanIdsToDelete: string[] = [];

    const S3_DELETE_CONCURRENCY = 8;
    let nextIndex = 0;
    const workerCount = Math.min(S3_DELETE_CONCURRENCY, orphans.length);

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < orphans.length) {
          const orphan = orphans[nextIndex++];
          // Delete the physical file; external (non-PRM-S3) locations have nothing to delete
          if (isPrmS3ImageUrl(orphan.location)) {
            try {
              await deleteImageFromPrmS3(orphan.location);
              filesDeleted++;
            } catch (err: any) {
              const isMissing =
                err?.name === "NoSuchKey" ||
                err?.name === "NotFound" ||
                err?.$metadata?.httpStatusCode === 404;
              if (!isMissing) {
                console.error(`Failed to delete physical file for orphan photo ${orphan.id} at ${orphan.location}:`, err);
                continue;
              }
            }
          }

          orphanIdsToDelete.push(orphan.id);
          deletedPhotosList.push({
            id: orphan.id,
            location: orphan.location,
            vectorId: orphan.vectorId,
          });
        }
      })
    );

    // Batch delete from DB in chunks of 200
    for (let i = 0; i < orphanIdsToDelete.length; i += 200) {
      const chunk = orphanIdsToDelete.slice(i, i + 200);
      await db.delete(photos).where(inArray(photos.id, chunk));
    }

    return {
      photosDeleted: deletedPhotosList.length,
      filesDeleted,
      deletedPhotos: deletedPhotosList,
    };
  }

  async clearFaceData(): Promise<{
    facesDeleted: number;
    imageQuestionsDeleted: number;
    faceTasksDeleted: number;
    photosCleared: number;
    peopleCleared: number;
    postsCleared: number;
  }> {
    // Wipe everything face recognition produced while keeping the photos
    // themselves: face rows, pending face questions, face-analysis tasks, and
    // every association from photos, people and posts to a face. PRM-compute's
    // /api/face/delete-data normally clears faces and questions already, but we
    // do it here too so a local wipe is complete even if it is offline.
    const facesDeleted = (await db.delete(faces).returning({ id: faces.id })).length;
    const imageQuestionsDeleted = (await db.delete(imageQuestions).returning({ id: imageQuestions.id })).length;
    const faceTasksDeleted = (
      await db.delete(imageTasks).where(eq(imageTasks.type, "analyze_img_face")).returning({ id: imageTasks.id })
    ).length;

    const photosCleared = (
      await db
        .update(photos)
        .set({ faceIdAt: null, faceUuids: null, facialIds: [] })
        .where(or(isNotNull(photos.faceIdAt), isNotNull(photos.faceUuids), sql`${photos.facialIds} <> '[]'::jsonb`))
        .returning({ id: photos.id })
    ).length;

    const peopleCleared = (
      await db
        .update(people)
        .set({ personfaceUuid: null })
        .where(isNotNull(people.personfaceUuid))
        .returning({ id: people.id })
    ).length;

    await db
      .update(socialAccounts)
      .set({ personfaceUuid: null })
      .where(isNotNull(socialAccounts.personfaceUuid));

    const postsCleared = (
      await db
        .update(socialAccountPosts)
        .set({ faceIds: null })
        .where(isNotNull(socialAccountPosts.faceIds))
        .returning({ id: socialAccountPosts.id })
    ).length;

    return { facesDeleted, imageQuestionsDeleted, faceTasksDeleted, photosCleared, peopleCleared, postsCleared };
  }

  async resetImagePipeline(): Promise<{
    photosDeleted: number;
    filesDeleted: number;
    facesDeleted: number;
    imageTasksDeleted: number;
    imageQuestionsDeleted: number;
    peopleCleared: number;
    postsCleared: number;
  }> {
    // Reset the recognition/face pipeline while preserving profile & social
    // avatars. Profile pictures are registered in `photos` with a prmLocation of
    // "profile_image:*" or "social_profile_image:*" — those rows (and their S3
    // objects) are left untouched.
    const isPipeline = (prmLocation: string | null) =>
      !!prmLocation &&
      !prmLocation.startsWith("profile_image") &&
      !prmLocation.startsWith("social_profile_image");

    // 1. Delete pipeline photo files from storage and their DB rows.
    //    Deleting a photos row cascades to `faces` (faces.photo_id) and
    //    `image_questions` (image_questions.photo_id) via FK ON DELETE CASCADE.
    const allPhotos = await db.select().from(photos);
    const pipelinePhotos = allPhotos.filter((p) => isPipeline(p.prmLocation));

    let filesDeleted = 0;
    for (const photo of pipelinePhotos) {
      try {
        if (isPrmS3ImageUrl(photo.location)) {
          await deleteImageFromPrmS3(photo.location);
          filesDeleted++;
        }
      } catch (err) {
        console.error(`resetImagePipeline: failed to delete file for photo ${photo.id} at ${photo.location}:`, err);
      }
    }

    const pipelineIds = pipelinePhotos.map((p) => p.id);
    if (pipelineIds.length > 0) {
      await db.delete(photos).where(inArray(photos.id, pipelineIds));
    }

    // 2. Every image task (not just face analysis), then the face data and
    //    associations the cascade above didn't reach.
    const imageTasksDeleted = (await db.delete(imageTasks).returning({ id: imageTasks.id })).length;
    await db.delete(imageTaskGroups);
    const { facesDeleted, imageQuestionsDeleted, peopleCleared, postsCleared } = await this.clearFaceData();

    return {
      photosDeleted: pipelineIds.length,
      filesDeleted,
      facesDeleted,
      imageTasksDeleted,
      imageQuestionsDeleted,
      peopleCleared,
      postsCleared,
    };
  }

  // ── Conversations & Messages Implementation ──

  async createConversation(data: InsertConversation): Promise<Conversation> {
    const [row] = await db.insert(conversations).values(data).returning();
    return row;
  }

  async getConversation(id: string): Promise<Conversation | undefined> {
    const [row] = await db
      .select()
      .from(conversations)
      .where(eq(conversations.id, id));
    return row;
  }

  async getConversationsPaginated(
    offset: number,
    limit: number,
    filters?: {
      channelType?: string;
      personId?: string;
      socialAccountId?: string;
      search?: string;
    }
  ): Promise<{ conversations: ConversationWithParticipants[]; total: number }> {
    const conditions = [];

    if (filters?.channelType) {
      conditions.push(eq(conversations.channelType, filters.channelType));
    }
    if (filters?.socialAccountId) {
      // Match conversations where the account is a participant (owner or other
      // party), so a DM shows on both the root account's and the counterpart's
      // profile — not just the one stored in conversations.socialAccountId
      const saSubquery = db
        .select({ conversationId: conversationParticipants.conversationId })
        .from(conversationParticipants)
        .where(eq(conversationParticipants.socialAccountId, filters.socialAccountId));
      conditions.push(inArray(conversations.id, saSubquery));
    }
    if (filters?.personId) {
      // Include conversations the person participates in directly AND ones
      // involving any of their linked social accounts (people.socialAccountUuids
      // or socialAccounts.ownerUuid)
      const [personRow] = await db
        .select({ socialAccountUuids: people.socialAccountUuids })
        .from(people)
        .where(eq(people.id, filters.personId));
      const ownedAccounts = await db
        .select({ id: socialAccounts.id })
        .from(socialAccounts)
        .where(eq(socialAccounts.ownerUuid, filters.personId));
      const linkedAccountIds = Array.from(
        new Set([...(personRow?.socialAccountUuids ?? []), ...ownedAccounts.map((r) => r.id)])
      );

      const participantConditions = [eq(conversationParticipants.personId, filters.personId)];
      if (linkedAccountIds.length > 0) {
        participantConditions.push(inArray(conversationParticipants.socialAccountId, linkedAccountIds));
      }
      const pSubquery = db
        .select({ conversationId: conversationParticipants.conversationId })
        .from(conversationParticipants)
        .where(or(...participantConditions));
      conditions.push(inArray(conversations.id, pSubquery));
    }
    if (filters?.search) {
      conditions.push(ilike(conversations.title, `%${filters.search}%`));
    }

    // Threads default to private (§8.1) — this is what makes that stick.

    const queryWhere = conditions.length > 0 ? and(...conditions) : undefined;

    const totalResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(conversations)
      .where(queryWhere);
    const total = Number(totalResult[0]?.count ?? 0);

    const rows = await db
      .select()
      .from(conversations)
      .where(queryWhere)
      .orderBy(desc(conversations.lastMessageAt), desc(conversations.createdAt))
      .limit(limit)
      .offset(offset);

    if (rows.length === 0) {
      return { conversations: [], total };
    }

    const convIds = rows.map((c) => c.id);

    // 1. Batch fetch all participants, latest messages (via DISTINCT ON), and message counts in parallel
    const [allParticipants, lastMessagesRes, countsRes] = await Promise.all([
      db
        .select()
        .from(conversationParticipants)
        .where(inArray(conversationParticipants.conversationId, convIds)),
      db.execute(sql`
        SELECT DISTINCT ON (conversation_id) *
        FROM messages
        WHERE conversation_id IN (${sql.join(convIds.map((id) => sql`${id}`), sql`, `)})
        ORDER BY conversation_id, sent_at DESC NULLS LAST, created_at DESC
      `),
      db
        .select({
          conversationId: messages.conversationId,
          count: sql<number>`count(*)`,
        })
        .from(messages)
        .where(inArray(messages.conversationId, convIds))
        .groupBy(messages.conversationId),
    ]);

    // 2. Collect distinct personIds and socialAccountIds across all participants
    const personIds = Array.from(
      new Set(allParticipants.map((p) => p.personId).filter((id): id is string => Boolean(id)))
    );
    const socialAccountIds = Array.from(
      new Set(allParticipants.map((p) => p.socialAccountId).filter((id): id is string => Boolean(id)))
    );

    const [peopleRows, socialRows] = await Promise.all([
      personIds.length > 0 ? db.select().from(people).where(inArray(people.id, personIds)) : [],
      socialAccountIds.length > 0
        ? db.select().from(socialAccounts).where(inArray(socialAccounts.id, socialAccountIds))
        : [],
    ]);

    const peopleMap = new Map(peopleRows.map((p) => [p.id, p]));
    const socialMap = new Map(socialRows.map((s) => [s.id, s]));

    // 3. Map participants, lastMessage, and counts by conversationId
    const participantsByConv = new Map<string, Array<ConversationParticipant & { person?: Person; socialAccount?: SocialAccount }>>();
    for (const p of allParticipants) {
      const list = participantsByConv.get(p.conversationId) ?? [];
      list.push({
        ...p,
        person: p.personId ? peopleMap.get(p.personId) : undefined,
        socialAccount: p.socialAccountId ? socialMap.get(p.socialAccountId) : undefined,
      });
      participantsByConv.set(p.conversationId, list);
    }

    // Map snake_case raw row from DISTINCT ON to Drizzle Message shape
    const lastMsgByConv = new Map<string, Message>();
    for (const r of ((lastMessagesRes as any).rows ?? lastMessagesRes ?? []) as Record<string, any>[]) {
      lastMsgByConv.set(r.conversation_id, {
        id: r.id,
        conversationId: r.conversation_id,
        senderPersonId: r.sender_person_id,
        senderSocialAccountId: r.sender_social_account_id,
        content: r.content,
        contentType: r.content_type,
        imageUuids: r.image_uuids,
        attachments: r.attachments,
        externalId: r.external_id,
        sentAt: r.sent_at ? new Date(r.sent_at) : null,
        metadata: r.metadata,
        importDate: r.import_date ? new Date(r.import_date) : null,
        importUuid: r.import_uuid,
        createdAt: r.created_at ? new Date(r.created_at) : new Date(),
      });
    }

    const countByConv = new Map<string, number>();
    for (const c of countsRes) {
      countByConv.set(c.conversationId, Number(c.count ?? 0));
    }

    const conversationsWithDetails: ConversationWithParticipants[] = rows.map((conv) => ({
      ...conv,
      participants: participantsByConv.get(conv.id) ?? [],
      lastMessage: lastMsgByConv.get(conv.id),
      messageCount: countByConv.get(conv.id) ?? 0,
    }));

    return { conversations: conversationsWithDetails, total };
  }

  async updateConversation(id: string, data: Partial<InsertConversation>): Promise<Conversation> {
    const [row] = await db
      .update(conversations)
      .set(data)
      .where(eq(conversations.id, id))
      .returning();
    if (!row) throw new Error("Conversation not found");
    return row;
  }

  /** Deletes one conversation and the media its messages brought in that nothing else uses */
  async deleteConversation(id: string): Promise<void> {
    const msgRows = await db
      .select({ imageUuids: messages.imageUuids, attachments: messages.attachments })
      .from(messages)
      .where(eq(messages.conversationId, id));
    await db.delete(conversations).where(eq(conversations.id, id));
    removeConversationVectorsInBackground(id);
    if (msgRows.length > 0) await this.deleteOrphanedMessageMedia(msgRows);
  }

  /**
   * After messages are deleted: removes their photos (only those a message
   * import created, prmLocation "message:*") and their video/audio/file
   * attachments from PRM-S3, except anything a remaining message, note or
   * interaction still uses.
   */
  private async deleteOrphanedMessageMedia(
    msgRows: Array<{ imageUuids: string[] | null; attachments: unknown }>,
  ): Promise<{ deletedPhotos: number; deletedFiles: number }> {
    let deletedFiles = 0;
    const photoIdSet = new Set<string>();
    const mediaUrls = new Set<string>();
    for (const m of msgRows) {
      for (const id of m.imageUuids ?? []) if (id) photoIdSet.add(id);
      if (Array.isArray(m.attachments)) {
        for (const a of m.attachments as Array<{ url?: unknown }>) {
          if (typeof a?.url === "string" && a.url) mediaUrls.add(a.url);
        }
      }
    }

    // Photos a remaining message, note or interaction still shows stay.
    const stillUsed = await db.execute<{ id: string }>(sql`
      SELECT DISTINCT unnest(image_uuids) AS id FROM messages
      UNION SELECT image_uuid FROM notes WHERE image_uuid IS NOT NULL
      UNION SELECT image_uuid FROM interactions WHERE image_uuid IS NOT NULL`);
    for (const r of stillUsed.rows) photoIdSet.delete(r.id);
    // Likewise video/audio/file attachments a remaining message still links to.
    if (mediaUrls.size > 0) {
      const urlsStillUsed = await db.execute<{ url: string }>(sql`
        SELECT DISTINCT a->>'url' AS url FROM messages, jsonb_array_elements(attachments) a
        WHERE jsonb_typeof(attachments) = 'array'`);
      for (const r of urlsStillUsed.rows) mediaUrls.delete(r.url);
    }

    const candidateIds = Array.from(photoIdSet);
    const photosToDelete: Photo[] = [];
    for (let i = 0; i < candidateIds.length; i += 500) {
      photosToDelete.push(...await db.select().from(photos).where(and(
        inArray(photos.id, candidateIds.slice(i, i + 500)),
        like(photos.prmLocation, "message:%"),
      )));
    }

    const removeFile = async (url: string, remove: (u: string) => Promise<void>) => {
      if (!isPrmS3ImageUrl(url)) return;
      try {
        await remove(url);
        deletedFiles++;
      } catch (err: any) {
        console.warn(`[storage] message media cleanup: error deleting file ${url}:`, err?.message || err);
      }
    };
    const jobs = [
      ...photosToDelete.filter((p) => p.location).map((p) => () => removeFile(p.location!, deleteImageFromPrmS3)),
      ...Array.from(mediaUrls).map((u) => () => removeFile(u, deleteMediaFromPrmS3)),
    ];
    for (let i = 0; i < jobs.length; i += 20) {
      await Promise.all(jobs.slice(i, i + 20).map((job) => job()));
    }

    // faces and image_questions cascade from photos
    const photoIds = photosToDelete.map((p) => p.id);
    for (let i = 0; i < photoIds.length; i += 500) {
      await db.delete(photos).where(inArray(photos.id, photoIds.slice(i, i + 500)));
    }
    return { deletedPhotos: photoIds.length, deletedFiles };
  }

  // Bulk-delete conversations (and their messages/participants/recipients via
  // cascade). Pass a channelType to scope to one message type, or omit for all.
  // With deleteMedia, also removes the media those messages brought in that
  // nothing else uses (see deleteOrphanedMessageMedia).
  async deleteAllConversations(
    channelType?: string,
    options: { deleteMedia?: boolean } = {},
  ): Promise<{ conversations: number; messages: number; deletedPhotos: number; deletedFiles: number }> {
    const where = channelType ? eq(conversations.channelType, channelType) : undefined;

    const convIdsRes = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(where);
    const convIds = convIdsRes.map((r) => r.id);
    if (convIds.length === 0) return { conversations: 0, messages: 0, deletedPhotos: 0, deletedFiles: 0 };

    const msgRows = await db
      .select({ imageUuids: messages.imageUuids, attachments: messages.attachments })
      .from(messages)
      .innerJoin(conversations, eq(messages.conversationId, conversations.id))
      .where(where);

    await db.delete(conversations).where(where);
    for (const id of convIds) removeConversationVectorsInBackground(id);

    const { deletedPhotos, deletedFiles } = options.deleteMedia
      ? await this.deleteOrphanedMessageMedia(msgRows)
      : { deletedPhotos: 0, deletedFiles: 0 };

    return { conversations: convIds.length, messages: msgRows.length, deletedPhotos, deletedFiles };
  }

  async addConversationParticipant(data: InsertConversationParticipant): Promise<ConversationParticipant> {
    const [row] = await db.insert(conversationParticipants).values(data).returning();
    return row;
  }

  async removeConversationParticipant(conversationId: string, personId: string): Promise<void> {
    await db
      .delete(conversationParticipants)
      .where(
        and(
          eq(conversationParticipants.conversationId, conversationId),
          eq(conversationParticipants.personId, personId)
        )
      );
  }

  async getConversationParticipants(conversationId: string): Promise<ConversationParticipant[]> {

    return await db
      .select()
      .from(conversationParticipants)
      .where(eq(conversationParticipants.conversationId, conversationId));
  }

  async createMessage(data: InsertMessage, recipients: Array<{ personId?: string | null; socialAccountId?: string | null; recipientType?: string }>): Promise<Message> {
    const created = await db.transaction(async (tx) => {
      const [messageRow] = await tx.insert(messages).values(data).returning();

      if (recipients.length > 0) {
        const recipientsToInsert = recipients.map((r) => ({
          messageId: messageRow.id,
          personId: r.personId,
          socialAccountId: r.socialAccountId,
          recipientType: r.recipientType || "to",
          importDate: data.importDate,
          importUuid: data.importUuid,
        }));
        await tx.insert(messageRecipients).values(recipientsToInsert);
      }

      await tx
        .update(conversations)
        .set({ lastMessageAt: messageRow.sentAt || messageRow.createdAt })
        .where(eq(conversations.id, messageRow.conversationId));

      return messageRow;
    });
    scheduleRechunk(created.conversationId);
    return created;
  }

  async bulkCreateMessages(
    items: Array<{
      data: InsertMessage;
      recipients: Array<{ personId?: string | null; socialAccountId?: string | null; recipientType?: string }>;
    }>
  ): Promise<Message[]> {
    if (items.length === 0) return [];
    const CHUNK_SIZE = 250;
    const allCreated: Message[] = [];
    const touchedConversations = new Map<string, Date>();

    await db.transaction(async (tx) => {
      for (let i = 0; i < items.length; i += CHUNK_SIZE) {
        const chunk = items.slice(i, i + CHUNK_SIZE);
        const inserted = await tx
          .insert(messages)
          .values(chunk.map((c) => c.data))
          .returning();

        allCreated.push(...inserted);

        const recipientsToInsert: Array<typeof messageRecipients.$inferInsert> = [];
        for (let j = 0; j < inserted.length; j++) {
          const msgRow = inserted[j];
          const recs = chunk[j].recipients;
          for (const r of recs) {
            recipientsToInsert.push({
              messageId: msgRow.id,
              personId: r.personId,
              socialAccountId: r.socialAccountId,
              recipientType: r.recipientType || "to",
              importDate: chunk[j].data.importDate,
              importUuid: chunk[j].data.importUuid,
            });
          }
          const ts = msgRow.sentAt || msgRow.createdAt;
          const prev = touchedConversations.get(msgRow.conversationId);
          if (!prev || ts > prev) {
            touchedConversations.set(msgRow.conversationId, ts);
          }
        }

        if (recipientsToInsert.length > 0) {
          await tx.insert(messageRecipients).values(recipientsToInsert);
        }
      }

      for (const [convId, lastTs] of touchedConversations.entries()) {
        await tx
          .update(conversations)
          .set({ lastMessageAt: lastTs })
          .where(eq(conversations.id, convId));
      }
    });

    for (const convId of touchedConversations.keys()) {
      scheduleRechunk(convId);
    }

    return allCreated;
  }

  async createMessagesBatch(
    conversationId: string,
    items: Array<{ data: InsertMessage; recipients: Array<{ personId?: string | null; socialAccountId?: string | null; recipientType?: string }> }>
  ): Promise<Message[]> {
    if (items.length === 0) return [];

    const insertedMessages = await db.transaction(async (tx) => {
      const allInserted: Message[] = [];

      for (let i = 0; i < items.length; i += 500) {
        const chunk = items.slice(i, i + 500);
        const inserted = await tx
          .insert(messages)
          .values(chunk.map((x) => x.data))
          .returning();
        allInserted.push(...inserted);

        const chunkRecipients: Array<InsertMessageRecipient> = [];
        for (let j = 0; j < chunk.length; j++) {
          const msg = inserted[j];
          const item = chunk[j];
          if (item.recipients && item.recipients.length > 0) {
            for (const r of item.recipients) {
              chunkRecipients.push({
                messageId: msg.id,
                personId: r.personId,
                socialAccountId: r.socialAccountId,
                recipientType: r.recipientType || "to",
                importDate: item.data.importDate,
                importUuid: item.data.importUuid,
              });
            }
          }
        }

        if (chunkRecipients.length > 0) {
          for (let rIdx = 0; rIdx < chunkRecipients.length; rIdx += 500) {
            await tx
              .insert(messageRecipients)
              .values(chunkRecipients.slice(rIdx, rIdx + 500));
          }
        }
      }

      let latestDate: Date | null = null;
      for (const item of items) {
        const d = item.data.sentAt || (item.data as { createdAt?: Date | string | null }).createdAt;
        if (d) {
          const dateObj = d instanceof Date ? d : new Date(d);
          if (!latestDate || dateObj > latestDate) {
            latestDate = dateObj;
          }
        }
      }

      if (latestDate) {
        await tx
          .update(conversations)
          .set({ lastMessageAt: latestDate })
          .where(eq(conversations.id, conversationId));
      }

      return allInserted;
    });

    scheduleRechunk(conversationId);
    return insertedMessages;
  }

  async getMessagesByConversation(
    conversationId: string,
    offset: number,
    limit: number,
    order: "asc" | "desc" = "desc"
  ): Promise<{ messages: MessageWithRecipients[]; total: number }> {

    const totalResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(messages)
      .where(eq(messages.conversationId, conversationId));
    const total = Number(totalResult[0]?.count ?? 0);

    const rows = await db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(...(order === "asc"
        ? [asc(messages.sentAt), asc(messages.createdAt)]
        : [desc(messages.sentAt), desc(messages.createdAt)]))
      .limit(limit)
      .offset(offset);

    if (rows.length === 0) {
      return { messages: [], total };
    }

    const messageIds = rows.map((m) => m.id);

    // 1 query for all message recipients across these messages
    const allRecipients = await db
      .select()
      .from(messageRecipients)
      .where(inArray(messageRecipients.messageId, messageIds));

    // Gather all distinct personIds and socialAccountIds needed across senders & recipients
    const personIdSet = new Set<string>();
    const socialAccountIdSet = new Set<string>();

    for (const msg of rows) {
      if (msg.senderPersonId) personIdSet.add(msg.senderPersonId);
      if (msg.senderSocialAccountId) socialAccountIdSet.add(msg.senderSocialAccountId);
    }
    for (const rec of allRecipients) {
      if (rec.personId) personIdSet.add(rec.personId);
      if (rec.socialAccountId) socialAccountIdSet.add(rec.socialAccountId);
    }

    const personIds = Array.from(personIdSet);
    const socialAccountIds = Array.from(socialAccountIdSet);

    const photoIds = Array.from(new Set(rows.flatMap((m) => m.imageUuids ?? [])));

    // Fetch distinct people, social accounts, and attached photos in parallel
    const [peopleRows, socialRows, photoRows] = await Promise.all([
      personIds.length > 0 ? db.select().from(people).where(inArray(people.id, personIds)) : [],
      socialAccountIds.length > 0 ? db.select().from(socialAccounts).where(inArray(socialAccounts.id, socialAccountIds)) : [],
      photoIds.length > 0 ? db.select({ id: photos.id, location: photos.location }).from(photos).where(inArray(photos.id, photoIds)) : [],
    ]);

    const photoLocationMap = new Map<string, string>();
    for (const p of photoRows) photoLocationMap.set(p.id, p.location);

    const peopleMap = new Map<string, (typeof peopleRows)[0]>();
    for (const p of peopleRows) peopleMap.set(p.id, p);

    const socialMap = new Map<string, (typeof socialRows)[0]>();
    for (const s of socialRows) socialMap.set(s.id, s);

    // Group recipients by messageId
    const recipientsByMessageId = new Map<string, Array<any>>();
    for (const rec of allRecipients) {
      const recWithDetails = {
        ...rec,
        person: rec.personId ? peopleMap.get(rec.personId) : undefined,
        socialAccount: rec.socialAccountId ? socialMap.get(rec.socialAccountId) : undefined,
      };
      const list = recipientsByMessageId.get(rec.messageId) || [];
      list.push(recWithDetails);
      recipientsByMessageId.set(rec.messageId, list);
    }

    const messagesWithDetails = rows.map((msg) => ({
      ...msg,
      senderPerson: msg.senderPersonId ? peopleMap.get(msg.senderPersonId) : undefined,
      senderSocialAccount: msg.senderSocialAccountId ? socialMap.get(msg.senderSocialAccountId) : undefined,
      recipients: recipientsByMessageId.get(msg.id) || [],
      imageLocations: Object.fromEntries(
        (msg.imageUuids ?? []).flatMap((id) => {
          const loc = photoLocationMap.get(id);
          return loc ? [[id, loc] as const] : [];
        }),
      ),
    }));

    return { messages: messagesWithDetails, total };
  }

  async deleteMessage(id: string): Promise<void> {
    const [row] = await db.delete(messages).where(eq(messages.id, id)).returning({ conversationId: messages.conversationId });
    if (row) scheduleRechunk(row.conversationId);
  }

  async updateMessage(id: string, data: Partial<InsertMessage>): Promise<Message> {
    const [row] = await db
      .update(messages)
      .set(data)
      .where(eq(messages.id, id))
      .returning();
    if (!row) throw new Error("Message not found");
    scheduleRechunk(row.conversationId);
    return row;
  }

  async getConversationByMetadata(key: "igThreadId" | "smsThreadKey", value: string): Promise<Conversation | undefined> {
    const [row] = await db
      .select()
      .from(conversations)
      .where(
        and(
          // key is a closed union, so it is safe to inline (a bound param makes ->> ambiguous)
          sql`${conversations.metadata}->>${sql.raw(`'${key}'`)} = ${value}`,
        )
      )
      .limit(1);
    return row;
  }

  async getPhoneConversationsByAddress(address: string): Promise<Conversation[]> {
    return await db
      .select()
      .from(conversations)
      .where(
        and(
          eq(conversations.channelType, "phone"),
          sql`${conversations.metadata}->'addresses' @> ${JSON.stringify([address])}::jsonb`,
        )
      );
  }

  async linkPhoneToPerson(address: string, personId: string): Promise<number> {
    const threads = await this.getPhoneConversationsByAddress(address);
    const phonesByPerson = new Map(
      (await this.getAllPeople()).map((p) => [
        p.id,
        [p.phone, ...(p.additionalPhones ?? [])].map(cleanPhoneNumberForStorage),
      ])
    );
    for (const conversation of threads) {
      const addresses: string[] = (conversation.metadata as any)?.addresses ?? [];
      const participants = await this.getConversationParticipants(conversation.id);
      if (!participants.some((p) => p.personId === personId)) {
        await this.addConversationParticipant({
          conversationId: conversation.id,
          personId,
          socialAccountId: null,
          role: "participant",
          importDate: null,
          importUuid: null,
        });
      }
      // The importer labels unlinked senders by number (or, in a 1:1 thread, by
      // the backup's contact name), so in a 1:1 thread every labeled message is
      // theirs; in a group only the ones labeled with this number are.
      await db
        .update(messages)
        .set({ senderPersonId: personId })
        .where(
          and(
            eq(messages.conversationId, conversation.id),
            isNull(messages.senderPersonId),
            sql`${messages.metadata}->>'senderName' IS NOT NULL`,
            addresses.length === 1
              ? undefined
              : sql`${messages.metadata}->>'senderName' = ${formatPhoneNumberForDisplay(address)}`,
          )
        );
      // Fully-matched threads take their title from the participants instead
      const linkedPhones = new Set(
        [...participants, { personId }].flatMap((p) => phonesByPerson.get(p.personId ?? "") ?? [])
      );
      if (addresses.every((a) => linkedPhones.has(a))) {
        await this.updateConversation(conversation.id, { title: null });
      }
    }
    return threads.length;
  }

  async getMessageExternalIds(conversationId: string): Promise<Set<string>> {
    const rows = await db
      .select({ externalId: messages.externalId })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), isNotNull(messages.externalId)));
    return new Set(rows.map((r) => r.externalId!));
  }

  async getMediaLessMessageIds(conversationId: string): Promise<Map<string, string>> {
    const rows = await db
      .select({ id: messages.id, externalId: messages.externalId })
      .from(messages)
      .where(and(
        eq(messages.conversationId, conversationId),
        isNotNull(messages.externalId),
        isNull(messages.attachments),
        sql`coalesce(cardinality(${messages.imageUuids}), 0) = 0`,
      ));
    return new Map(rows.map((r) => [r.externalId!, r.id]));
  }

  async getPhotoByFileHash(fileHash: string): Promise<Photo | undefined> {
    const [row] = await db
      .select()
      .from(photos)
      .where(eq(photos.fileHash, fileHash))
      .limit(1);
    return row;
  }

  async getConversationsByPerson(
    personId: string,
    offset: number,
    limit: number
  ): Promise<{ conversations: ConversationWithParticipants[]; total: number }> {
    return this.getConversationsPaginated(offset, limit, { personId });
  }

  async getConversationsBySocialAccount(
    socialAccountId: string,
    offset: number,
    limit: number
  ): Promise<{ conversations: ConversationWithParticipants[]; total: number }> {
    return this.getConversationsPaginated(offset, limit, { socialAccountId });
  }

  async getAppSetting(key: string): Promise<string | null> {
    const cached = this.settingsCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const row = await db.query.appSettings?.findFirst({ where: (t, { eq }) => eq(t.key, key) });
    const val = row?.value ?? null;
    this.settingsCache.set(key, val);
    return val;
  }

  async setAppSetting(key: string, value: string): Promise<void> {
    await db.execute(
      sql`INSERT INTO app_settings (key, value) VALUES (${key}, ${value})
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`
    );
    this.settingsCache.set(key, value);
  }

  async findDuplicatePendingSocialAccountImport(
    data: Partial<InsertPendingSocialAccountImport>,
  ): Promise<PendingSocialAccountImport | undefined> {
    const username = (data.accountUsername || "").replace(/^@/, "").trim().toLowerCase();
    const isBulkUsername = /^bulk_import_\d+$/i.test(username);

    let candidates: PendingSocialAccountImport[] = [];
    if (isBulkUsername) {
      candidates = await db
        .select()
        .from(pendingSocialAccountImports)
        .where(
          or(
            ilike(pendingSocialAccountImports.accountUsername, "bulk_import_%"),
            eq(pendingSocialAccountImports.accountDisplayName, "Bulk Scraped Contacts"),
          ),
        );
    } else if (username) {
      candidates = await db
        .select()
        .from(pendingSocialAccountImports)
        .where(ilike(pendingSocialAccountImports.accountUsername, username));
    }

    for (const candidate of candidates) {
      if (isDuplicatePendingImport(candidate, data)) {
        return candidate;
      }
    }

    return undefined;
  }

  async createPendingSocialAccountImport(data: InsertPendingSocialAccountImport): Promise<PendingSocialAccountImport> {
    const duplicate = await this.findDuplicatePendingSocialAccountImport(data);
    if (duplicate) {
      return duplicate;
    }
    const [row] = await db
      .insert(pendingSocialAccountImports)
      .values(data)
      .returning();
    return row;
  }

  async deleteAllPendingSocialAccountImports(options: PendingImportFilter = {}): Promise<number> {
    const deleted = await db
      .delete(pendingSocialAccountImports)
      .where(pendingImportFilter(options))
      .returning({ id: pendingSocialAccountImports.id });
    return deleted.length;
  }

  async getPendingSocialAccountImports(options: { page?: number; limit?: number; status?: "pending" | "imported" | "all"; search?: string } = {}) {
    const page = Math.max(1, options.page || 1);
    const limit = Math.min(100, Math.max(1, options.limit || 20));
    const offset = (page - 1) * limit;

    const whereClause = pendingImportFilter(options);

    const [countResult] = await db
      .select({ count: sql<number>`count(*)` })
      .from(pendingSocialAccountImports)
      .where(whereClause);

    const total = Number(countResult?.count || 0);

    const rows = await db
      .select({
        id: pendingSocialAccountImports.id,
        timestampAdded: pendingSocialAccountImports.timestampAdded,
        timestampImported: pendingSocialAccountImports.timestampImported,
        alreadyAdded: pendingSocialAccountImports.alreadyAdded,
        accountUsername: pendingSocialAccountImports.accountUsername,
        accountDisplayName: pendingSocialAccountImports.accountDisplayName,
        accountBio: pendingSocialAccountImports.accountBio,
        accountWebsite: pendingSocialAccountImports.accountWebsite,
        accountEmail: pendingSocialAccountImports.accountEmail,
        accountPhone: pendingSocialAccountImports.accountPhone,
        accountLocationArea: pendingSocialAccountImports.accountLocationArea,
        hasFollowersCsv: sql<boolean>`(${pendingSocialAccountImports.accountFollowers} IS NOT NULL AND length(${pendingSocialAccountImports.accountFollowers}) > 0)`,
        hasFollowingCsv: sql<boolean>`(${pendingSocialAccountImports.accountFollowing} IS NOT NULL AND length(${pendingSocialAccountImports.accountFollowing}) > 0)`,
        accountImageUrl: pendingSocialAccountImports.accountImageUrl,
        accountFollowersCount: pendingSocialAccountImports.accountFollowersCount,
        accountFollowingCount: pendingSocialAccountImports.accountFollowingCount,
        importType: pendingSocialAccountImports.importType,
        captureScope: pendingSocialAccountImports.captureScope,
        createdAt: pendingSocialAccountImports.createdAt,
        updatedAt: pendingSocialAccountImports.updatedAt,
      })
      .from(pendingSocialAccountImports)
      .where(whereClause)
      .orderBy(desc(pendingSocialAccountImports.timestampAdded))
      .limit(limit)
      .offset(offset);

    const items = rows.map((row) => {
      const followersCount = countPendingImportEntries(undefined, row.accountFollowersCount);
      const followingCount = countPendingImportEntries(undefined, row.accountFollowingCount);
      return {
        ...row,
        followersCount,
        followingCount,
        // A count can now come from the profile's reported totals, so it no
        // longer implies there is a CSV to download. Callers gate the export
        // affordances on these instead.
        hasFollowersCsv: Boolean(row.hasFollowersCsv),
        hasFollowingCsv: Boolean(row.hasFollowingCsv),
      };
    });

    return {
      items,
      total,
      page,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  async getPendingSocialAccountImportById(id: string): Promise<PendingSocialAccountImport | undefined> {
    const [row] = await db
      .select()
      .from(pendingSocialAccountImports)
      .where(eq(pendingSocialAccountImports.id, id))
      .limit(1);
    return row;
  }

  async markPendingImportAsImported(id: string): Promise<PendingSocialAccountImport | undefined> {
    const [updated] = await db
      .update(pendingSocialAccountImports)
      .set({
        alreadyAdded: true,
        timestampImported: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(pendingSocialAccountImports.id, id))
      .returning();
    return updated;
  }

  async deletePendingSocialAccountImport(id: string): Promise<boolean> {
    const result = await db
      .delete(pendingSocialAccountImports)
      .where(eq(pendingSocialAccountImports.id, id))
      .returning({ id: pendingSocialAccountImports.id });
    return result.length > 0;
  }
  // ── Insights ────────────────────────────────────────────────────────────────

  async createInsight(data: InsertInsight): Promise<Insight> {
    const [row] = await db.insert(insights).values(data).returning();
    return row;
  }

  async getInsightsForSocialAccount(socialAccountId: string): Promise<Insight[]> {
    return db
      .select()
      .from(insights)
      .where(and(
        arrayContains(insights.applicableSocialAccountIds, [socialAccountId]),
      ))
      .orderBy(desc(insights.collectedAt));
  }

  // Insights about a person, whether tagged with the person directly or with
  // one of the social accounts they own.
  async getInsightsForPerson(personId: string): Promise<Insight[]> {
    return db
      .select()
      .from(insights)
      .where(and(
        sql`(${insights.applicablePeopleIds} @> ARRAY[${personId}]::text[]
          OR ${insights.applicableSocialAccountIds} && ARRAY(SELECT id FROM social_accounts WHERE owner_uuid = ${personId}))`,
      ))
      .orderBy(desc(insights.collectedAt));
  }

  async deleteInsight(id: string): Promise<boolean> {
    const result = await db
      .delete(insights)
      .where(eq(insights.id, id))
      .returning({ id: insights.id });
    return result.length > 0;
  }

  // ── OSINT scan queue ────────────────────────────────────────────────────────

  async getMeOwnedSocialAccountIds(): Promise<string[]> {
    const meId = await this.getMePersonId();
    if (!meId) return [];
    const rows = await db
      .select({ id: socialAccounts.id })
      .from(socialAccounts)
      .where(eq(socialAccounts.ownerUuid, meId));
    return rows.map(r => r.id);
  }

  /** Accounts at any of these tracking levels, or every account. */
  async getSocialAccountIdsAtLevels(levels?: string[]): Promise<string[]> {
    const rows = await db.select({ id: socialAccounts.id }).from(socialAccounts).where(levels ? inArray(socialAccounts.interestLevel, levels) : undefined);
    return rows.map(r => r.id);
  }

  /**
   * Queue every (target, tool) pair in one statement. Pairs already live in
   * the queue, or that tool scanned (an OSINT insight) or gave up on (a failed
   * row) since the cutoff, are left out. Returns how many rows were added.
   */
  async enqueueOsintScans(targetIds: string[], tools: string[], skipIfScannedWithinDays: number): Promise<number> {
    if (!targetIds.length || !tools.length) return 0;
    const cutoff = sql`now() - make_interval(days => ${skipIfScannedWithinDays})`;
    // One string parameter each: drizzle would spread an array into one parameter
    // per element, and a sweep can pass tens of thousands of ids.
    const textArray = (list: string[]) => sql`string_to_array(${list.join(",")}, ',')`;
    const result = await db.execute(sql`
      INSERT INTO osint_scans (social_account_id, tool, target)
      SELECT sa.id, t.tool, sa.username
      FROM social_accounts sa
      CROSS JOIN unnest(${textArray(tools)}) AS t(tool)
      WHERE sa.id = ANY(${textArray(targetIds)})
        AND NOT EXISTS (
          SELECT 1 FROM insights i
          WHERE i.type = 'osint' AND i.source = t.tool
            AND i.applicable_social_account_ids @> ARRAY[sa.id::text]
            AND i.collected_at > ${cutoff}
        )
        AND NOT EXISTS (
          SELECT 1 FROM osint_scans s
          WHERE s.social_account_id = sa.id AND s.tool = t.tool
            AND s.status = 'failed' AND s.completed_at > ${cutoff}
        )
      ON CONFLICT DO NOTHING
    `);
    return result.rowCount ?? 0;
  }

  /** Undefined when there is already a live scan of this target with this tool. */
  async createOsintScan(
    scan: Pick<OsintScan, "tool" | "target" | "targetType" | "options"> & Partial<Pick<OsintScan, "socialAccountId" | "personId">>,
  ): Promise<OsintScan | undefined> {
    const [row] = await db.insert(osintScans).values(scan).onConflictDoNothing().returning();
    return row;
  }

  /**
   * The latest finished scan per tool for each of these accounts, or for each
   * of a person's OSINT Runs targets. An account's scans group regardless of
   * target, so a rename doesn't hide its earlier results.
   */
  async getLatestOsintScans(owner: { socialAccountIds: string[] } | { personId: string }) {
    if ("socialAccountIds" in owner && owner.socialAccountIds.length === 0) return [];
    const key = sql`coalesce(${osintScans.socialAccountId}, ${osintScans.personId} || ':' || ${osintScans.target})`;
    return db
      .selectDistinctOn([key, osintScans.tool], {
        socialAccountId: osintScans.socialAccountId,
        target: osintScans.target,
        targetType: osintScans.targetType,
        tool: osintScans.tool,
        completedAt: osintScans.completedAt,
        result: osintScans.result,
      })
      .from(osintScans)
      .where(and(
        eq(osintScans.status, "done"),
        "personId" in owner ? eq(osintScans.personId, owner.personId) : inArray(osintScans.socialAccountId, owner.socialAccountIds),
      ))
      .orderBy(key, osintScans.tool, desc(osintScans.completedAt));
  }

  async getOsintScan(id: string): Promise<OsintScan | undefined> {
    const [row] = await db.select().from(osintScans).where(eq(osintScans.id, id));
    return row;
  }

  /**
   * A row a crashed process claimed but never handed to PRM-compute goes back
   * to pending. Rows with a compute job id are still running there, and the
   * runner resumes polling them.
   */
  async resetRunningOsintScans(): Promise<void> {
    await db.update(osintScans).set({ status: "pending" })
      .where(and(eq(osintScans.status, "running"), isNull(osintScans.computeJobId)));
  }

  async claimNextOsintScan(): Promise<OsintScan | undefined> {
    const [row] = await db
      .update(osintScans)
      .set({ status: "running", attempts: sql`${osintScans.attempts} + 1`, startedAt: new Date(), computeJobId: null })
      .where(eq(osintScans.id, sql`(
        SELECT id FROM osint_scans WHERE status = 'pending'
        ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED
      )`))
      .returning();
    return row;
  }

  /** Scans handed to PRM-compute and not yet finished. */
  async getRunningOsintScans(): Promise<OsintScan[]> {
    return db.select().from(osintScans)
      .where(and(eq(osintScans.status, "running"), isNotNull(osintScans.computeJobId)));
  }

  /** Only a running row changes, so a scan cancelled meanwhile stays cancelled. */
  async updateOsintScan(id: string, patch: Partial<Pick<OsintScan, "status" | "computeJobId" | "error" | "result" | "completedAt">>): Promise<boolean> {
    const rows = await db.update(osintScans).set(patch)
      .where(and(eq(osintScans.id, id), eq(osintScans.status, "running")))
      .returning({ id: osintScans.id });
    return rows.length > 0;
  }

  async cancelOsintScan(id: string): Promise<OsintScan | undefined> {
    const [row] = await db.update(osintScans).set({ status: "cancelled", completedAt: new Date() })
      .where(and(eq(osintScans.id, id), inArray(osintScans.status, ["pending", "running"])))
      .returning();
    return row;
  }

  /** Rows come without `result`, which can be large; getOsintScan has it. */
  async getOsintScans(status?: string): Promise<{ counts: Record<string, number>; rows: Omit<OsintScan, "result">[] }> {
    const countRows = await db
      .select({ status: osintScans.status, count: sql<number>`COUNT(*)::int` })
      .from(osintScans)
      .groupBy(osintScans.status);
    const { result: _result, ...columns } = getTableColumns(osintScans);
    const rows = await db
      .select(columns)
      .from(osintScans)
      .where(status ? eq(osintScans.status, status) : undefined)
      .orderBy(desc(osintScans.createdAt))
      .limit(200);
    return { counts: Object.fromEntries(countRows.map(r => [r.status, r.count])), rows };
  }

  async deleteOsintScans(status: string): Promise<number> {
    const result = await db.delete(osintScans).where(eq(osintScans.status, status)).returning({ id: osintScans.id });
    return result.length;
  }
}

export const storage = new DatabaseStorage();
