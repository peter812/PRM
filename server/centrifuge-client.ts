import { inArray } from "drizzle-orm";
import { z } from "zod";
import {
  accountCommitsResponseSchema,
  accountMergesResponseSchema,
  accountSearchResponseSchema,
  accountSnapshotSchema,
  analysisHistoryResponseSchema,
  claimResponseSchema,
  followPageResponseSchema,
  highlightsResponseSchema,
  imagesResponseSchema,
  lookupResponseSchema,
  mediaUrlsResponseSchema,
  mergeResponseSchema,
  postsPageResponseSchema,
  sharedAccountSummarySchema,
  staleResponseSchema,
  type AccountCommitsResponse,
  type AccountLookupQuery,
  type AccountMergesResponse,
  type AccountSearchQuery,
  type AccountSnapshot,
  type AnalysisHistoryResponse,
  type ClaimRequest,
  type ClaimResponse,
  type HighlightsResponse,
  type ImagesResponse,
  type LookupRequest,
  type LookupResponse,
  type MergeResponse,
  type PostsPageResponse,
  type ReleaseRequest,
  type SharedAccountSummary,
  type StaleQuery,
  type StaleResponse,
} from "@centrifuge/protocol";
import { socialAccounts } from "@shared/schema";
import { db } from "./db";
import { isBannedCentrifugeId } from "./centrifuge/bans-guard";
import { STATE_KEYS, getState } from "./centrifuge/state";
import { CentrifugeHttpError, cfRequest } from "./centrifuge/transport";

export type WithLocal<T> = T & { localId: string | null; banned: boolean };
export type FilteredPage<T> = { items: T[]; nextCursor: string | null; hiddenBanned: number };

export interface CentrifugeClient {
  search(q: AccountSearchQuery): Promise<FilteredPage<WithLocal<SharedAccountSummary>>>;
  lookup(q: AccountLookupQuery): Promise<WithLocal<SharedAccountSummary> | null>;
  account(id: string): Promise<(AccountSnapshot & { localId: string | null; banned: boolean }) | null>;
  followers(id: string, page: { cursor?: string; limit?: number }): Promise<FilteredPage<WithLocal<SharedAccountSummary>>>;
  following(id: string, page: { cursor?: string; limit?: number }): Promise<FilteredPage<WithLocal<SharedAccountSummary>>>;
  posts(id: string, page: { cursor?: string; limit?: number; kind?: "posts" | "stories" }): Promise<PostsPageResponse>;
  highlights(id: string): Promise<HighlightsResponse>;
  images(id: string): Promise<ImagesResponse>;
  commits(id: string, page: { cursor?: string; limit?: number; includeAnalysis?: boolean }): Promise<AccountCommitsResponse>;
  merges(id: string): Promise<AccountMergesResponse>;
  merge(hash: string): Promise<MergeResponse | null>;
  analysisLookup(req: LookupRequest): Promise<LookupResponse>;
  analysisClaim(req: ClaimRequest): Promise<ClaimResponse>;
  analysisRelease(req: ReleaseRequest): Promise<void>;
  analysisStale(q: StaleQuery): Promise<StaleResponse>;
  analysisHistory(analysisId: string): Promise<AnalysisHistoryResponse>;
  mediaUrls(sha256s: string[], endpoint?: "internal" | "public"): Promise<Record<string, string | null>>;
}

const MAX_EXTRA_BANNED_FETCHES = 10;
const MEDIA_URLS_BATCH_SIZE = 500;

async function shouldHideBanned(): Promise<boolean> {
  const val = await getState(STATE_KEYS.hideBannedResults);
  return val === "true";
}

async function lookupLocalIds(centrifugeIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (centrifugeIds.length === 0) return map;

  const unique = Array.from(new Set(centrifugeIds));
  const rows = await db
    .select({ id: socialAccounts.id, centrifugeId: socialAccounts.centrifugeId })
    .from(socialAccounts)
    .where(inArray(socialAccounts.centrifugeId, unique));

  for (const row of rows) {
    if (row.centrifugeId) {
      map.set(row.centrifugeId, row.id);
    }
  }
  return map;
}

async function enrichSummaries(
  rows: SharedAccountSummary[],
): Promise<WithLocal<SharedAccountSummary>[]> {
  if (rows.length === 0) return [];
  const [localMap, bannedFlags] = await Promise.all([
    lookupLocalIds(rows.map((r) => r.id)),
    Promise.all(rows.map((r) => isBannedCentrifugeId(r.id))),
  ]);

  return rows.map((row, idx) => ({
    ...row,
    localId: localMap.get(row.id) ?? null,
    banned: bannedFlags[idx],
  }));
}

async function fetchFilteredPage(
  fetchRawPage: (cursor?: string) => Promise<{ items: SharedAccountSummary[]; nextCursor: string | null }>,
  requestedLimit?: number,
): Promise<FilteredPage<WithLocal<SharedAccountSummary>>> {
  const hideBanned = await shouldHideBanned();
  const firstRaw = await fetchRawPage(undefined);
  const firstEnriched = await enrichSummaries(firstRaw.items);

  let hiddenBanned = 0;
  let items: WithLocal<SharedAccountSummary>[] = [];
  for (const row of firstEnriched) {
    if (row.banned) {
      hiddenBanned++;
      if (!hideBanned) items.push(row);
    } else {
      items.push(row);
    }
  }

  let nextCursor = firstRaw.nextCursor;
  if (!hideBanned) {
    return { items, nextCursor, hiddenBanned };
  }

  const targetSize = requestedLimit ?? firstRaw.items.length;
  let extraFetches = 0;

  while (items.length < targetSize && nextCursor !== null && extraFetches < MAX_EXTRA_BANNED_FETCHES) {
    extraFetches++;
    const nextRaw = await fetchRawPage(nextCursor);
    const nextEnriched = await enrichSummaries(nextRaw.items);
    for (const row of nextEnriched) {
      if (row.banned) {
        hiddenBanned++;
      } else {
        items.push(row);
      }
    }
    nextCursor = nextRaw.nextCursor;
  }

  return { items, nextCursor, hiddenBanned };
}

function asSchema<T>(schema: unknown): z.ZodType<T> {
  return schema as z.ZodType<T>;
}

export const centrifugeClient: CentrifugeClient = {
  async search(q) {
    return fetchFilteredPage(
      (cursor) =>
        cfRequest("GET", "/v1/accounts/search", {
          query: {
            q: q.q,
            type: q.type,
            limit: q.limit,
            cursor: cursor ?? q.cursor,
          },
          schema: asSchema(accountSearchResponseSchema),
        }),
      q.limit,
    );
  },

  async lookup(q) {
    let raw: SharedAccountSummary;
    try {
      raw = await cfRequest("GET", "/v1/accounts/lookup", {
        query: {
          type: q.type,
          pk: q.pk,
          username: q.username,
        },
        schema: asSchema(sharedAccountSummarySchema),
      });
    } catch (err) {
      if (err instanceof CentrifugeHttpError && err.status === 404) {
        return null;
      }
      throw err;
    }

    const [enriched] = await enrichSummaries([raw]);
    if (enriched.banned && (await shouldHideBanned())) {
      return null;
    }
    return enriched;
  },

  async account(id) {
    let snapshot: AccountSnapshot;
    try {
      snapshot = await cfRequest("GET", `/v1/accounts/${encodeURIComponent(id)}`, {
        schema: asSchema(accountSnapshotSchema),
      });
    } catch (err) {
      if (err instanceof CentrifugeHttpError && err.status === 404) {
        return null;
      }
      throw err;
    }

    const [localMap, banned, hideBanned] = await Promise.all([
      lookupLocalIds([snapshot.account.id]),
      isBannedCentrifugeId(snapshot.account.id),
      shouldHideBanned(),
    ]);

    if (banned && hideBanned) {
      return null;
    }

    return {
      ...snapshot,
      localId: localMap.get(snapshot.account.id) ?? null,
      banned,
    };
  },

  async followers(id, page) {
    const encodedId = encodeURIComponent(id);
    return fetchFilteredPage(
      (cursor) =>
        cfRequest("GET", `/v1/accounts/${encodedId}/followers`, {
          query: {
            cursor: cursor ?? page.cursor,
            limit: page.limit,
          },
          schema: asSchema(followPageResponseSchema),
        }),
      page.limit,
    );
  },

  async following(id, page) {
    const encodedId = encodeURIComponent(id);
    return fetchFilteredPage(
      (cursor) =>
        cfRequest("GET", `/v1/accounts/${encodedId}/following`, {
          query: {
            cursor: cursor ?? page.cursor,
            limit: page.limit,
          },
          schema: asSchema(followPageResponseSchema),
        }),
      page.limit,
    );
  },

  async posts(id, page) {
    return cfRequest("GET", `/v1/accounts/${encodeURIComponent(id)}/posts`, {
      query: {
        cursor: page.cursor,
        limit: page.limit,
        kind: page.kind,
      },
      schema: asSchema(postsPageResponseSchema),
    });
  },

  async highlights(id) {
    return cfRequest("GET", `/v1/accounts/${encodeURIComponent(id)}/highlights`, {
      schema: asSchema(highlightsResponseSchema),
    });
  },

  async images(id) {
    return cfRequest("GET", `/v1/accounts/${encodeURIComponent(id)}/images`, {
      schema: asSchema(imagesResponseSchema),
    });
  },

  async commits(id, page) {
    return cfRequest("GET", `/v1/accounts/${encodeURIComponent(id)}/commits`, {
      query: {
        cursor: page.cursor,
        limit: page.limit,
        includeAnalysis: page.includeAnalysis,
      },
      schema: asSchema(accountCommitsResponseSchema),
    });
  },

  async merges(id) {
    return cfRequest("GET", `/v1/accounts/${encodeURIComponent(id)}/merges`, {
      schema: asSchema(accountMergesResponseSchema),
    });
  },

  async merge(hash) {
    try {
      return await cfRequest("GET", `/v1/merges/${encodeURIComponent(hash)}`, {
        schema: asSchema(mergeResponseSchema),
      });
    } catch (err) {
      if (err instanceof CentrifugeHttpError && err.status === 404) {
        return null;
      }
      throw err;
    }
  },

  async analysisLookup(req) {
    return cfRequest("POST", "/v1/analysis/lookup", {
      body: req,
      schema: asSchema(lookupResponseSchema),
    });
  },

  async analysisClaim(req) {
    return cfRequest("POST", "/v1/analysis/claim", {
      body: req,
      schema: asSchema(claimResponseSchema),
    });
  },

  async analysisRelease(req) {
    await cfRequest("POST", "/v1/analysis/release", {
      body: req,
      schema: z.unknown(),
    });
  },

  async analysisStale(q) {
    return cfRequest("GET", "/v1/analysis/stale", {
      query: {
        kind: q.kind,
        limit: q.limit,
      },
      schema: asSchema(staleResponseSchema),
    });
  },

  async analysisHistory(analysisId) {
    return cfRequest("GET", `/v1/analysis/${encodeURIComponent(analysisId)}/history`, {
      schema: asSchema(analysisHistoryResponseSchema),
    });
  },

  async mediaUrls(sha256s, endpoint = "public") {
    const unique = Array.from(new Set(sha256s));
    const result: Record<string, string | null> = {};
    for (let i = 0; i < unique.length; i += MEDIA_URLS_BATCH_SIZE) {
      const chunk = unique.slice(i, i + MEDIA_URLS_BATCH_SIZE);
      const res = await cfRequest("POST", "/v1/media/urls", {
        body: { sha256s: chunk, endpoint },
        schema: asSchema<{ urls: Record<string, string | null> }>(mediaUrlsResponseSchema),
      });
      Object.assign(result, res.urls);
    }
    return result;
  },
};
