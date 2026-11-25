import { useMemo } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  type InfiniteData,
  type UseInfiniteQueryResult,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import type {
  AccountCommitsResponse,
  AccountMergesResponse,
  AccountSnapshot,
  HighlightsResponse,
  ImagesResponse,
  PostsPageResponse,
  SharedAccountSummary,
} from "@centrifuge/protocol";
import type { CentrifugeStatus } from "@shared/centrifuge-status";
import { apiRequest, queryClient } from "./queryClient";

export type { CentrifugeStatus };

export type WithLocal<T> = T & { localId: string | null; banned: boolean };
export type FilteredPage<T> = { items: T[]; nextCursor: string | null; hiddenBanned: number };
export type CentrifugeAccountDetail = AccountSnapshot & { localId: string | null; banned: boolean };

export function shortHash(h: string): string {
  return h.slice(0, 7);
}

export function useCentrifugeStatus(): UseQueryResult<CentrifugeStatus> {
  return useQuery<CentrifugeStatus>({
    queryKey: ["/api/centrifuge/status"],
    // Faster while a bootstrap runs, so its progress line moves.
    refetchInterval: (query) => {
      const job = query.state.data?.bootstrapJob?.state;
      return job && job !== "idle" ? 3_000 : 15_000;
    },
  });
}

export function useCentrifugeSearch(
  q: string,
  type?: string,
): UseQueryResult<FilteredPage<WithLocal<SharedAccountSummary>>> {
  return useQuery<FilteredPage<WithLocal<SharedAccountSummary>>>({
    queryKey: ["/api/centrifuge/accounts/search", { q, ...(type ? { type } : {}) }],
    enabled: q.length >= 2,
  });
}

export function useCentrifugeAccount(
  id: string | null,
): UseQueryResult<CentrifugeAccountDetail> {
  return useQuery<CentrifugeAccountDetail>({
    queryKey: ["/api/centrifuge/accounts", id],
    enabled: !!id,
  });
}

export function useCentrifugeFollowers(
  id: string,
  kind: "followers" | "following",
): UseInfiniteQueryResult<InfiniteData<FilteredPage<WithLocal<SharedAccountSummary>>>> {
  return useInfiniteQuery<FilteredPage<WithLocal<SharedAccountSummary>>>({
    queryKey: ["/api/centrifuge/accounts", id, kind],
    initialPageParam: undefined as string | undefined,
    enabled: !!id,
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams();
      if (typeof pageParam === "string" && pageParam) {
        params.set("cursor", pageParam);
      }
      const qs = params.toString();
      const res = await apiRequest(
        "GET",
        `/api/centrifuge/accounts/${encodeURIComponent(id)}/${kind}${qs ? `?${qs}` : ""}`,
      );
      return res.json();
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
}

export function useCentrifugePosts(
  id: string,
  kind?: "posts" | "stories",
): UseInfiniteQueryResult<InfiniteData<PostsPageResponse>> {
  return useInfiniteQuery<PostsPageResponse>({
    queryKey: ["/api/centrifuge/accounts", id, "posts", kind ?? "all"],
    initialPageParam: undefined as string | undefined,
    enabled: !!id,
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams();
      if (typeof pageParam === "string" && pageParam) {
        params.set("cursor", pageParam);
      }
      if (kind) {
        params.set("kind", kind);
      }
      const qs = params.toString();
      const res = await apiRequest(
        "GET",
        `/api/centrifuge/accounts/${encodeURIComponent(id)}/posts${qs ? `?${qs}` : ""}`,
      );
      return res.json();
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
}

export function useCentrifugeHighlights(id: string): UseQueryResult<HighlightsResponse> {
  return useQuery<HighlightsResponse>({
    queryKey: ["/api/centrifuge/accounts", id, "highlights"],
    enabled: !!id,
  });
}

export function useCentrifugeImages(id: string): UseQueryResult<ImagesResponse> {
  return useQuery<ImagesResponse>({
    queryKey: ["/api/centrifuge/accounts", id, "images"],
    enabled: !!id,
  });
}

export function useCentrifugeCommits(
  id: string,
  includeAnalysis: boolean,
): UseInfiniteQueryResult<InfiniteData<AccountCommitsResponse>> {
  return useInfiniteQuery<AccountCommitsResponse>({
    queryKey: ["/api/centrifuge/accounts", id, "commits", { includeAnalysis }],
    initialPageParam: undefined as string | undefined,
    enabled: !!id,
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams();
      params.set("includeAnalysis", String(includeAnalysis));
      if (typeof pageParam === "string" && pageParam) {
        params.set("cursor", pageParam);
      }
      const res = await apiRequest(
        "GET",
        `/api/centrifuge/accounts/${encodeURIComponent(id)}/commits?${params.toString()}`,
      );
      return res.json();
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
}

export function useCentrifugeMerges(id: string): UseQueryResult<AccountMergesResponse> {
  return useQuery<AccountMergesResponse>({
    queryKey: ["/api/centrifuge/accounts", id, "merges"],
    enabled: !!id,
  });
}

export function useTrackLocally(): UseMutationResult<{ localId: string }, Error, string> {
  return useMutation<{ localId: string }, Error, string>({
    mutationFn: async (centrifugeId: string) => {
      const res = await apiRequest(
        "POST",
        `/api/centrifuge/accounts/${encodeURIComponent(centrifugeId)}/track`,
      );
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/centrifuge"] });
    },
  });
}

export function useMediaUrls(sha256s: string[]): UseQueryResult<Record<string, string | null>> {
  const unique = useMemo(
    () => Array.from(new Set(sha256s.filter(Boolean))).sort(),
    [sha256s],
  );

  return useQuery<Record<string, string | null>>({
    queryKey: ["/api/centrifuge/media/urls", unique],
    enabled: unique.length > 0,
    queryFn: async () => {
      const merged: Record<string, string | null> = {};
      for (let i = 0; i < unique.length; i += 500) {
        const chunk = unique.slice(i, i + 500);
        const res = await apiRequest("POST", "/api/centrifuge/media/urls", {
          sha256s: chunk,
        });
        const data = (await res.json()) as { urls: Record<string, string | null> };
        Object.assign(merged, data.urls);
      }
      return merged;
    },
  });
}
