export interface SocialAccountPaginatedFilters {
  search: string;
  typeId: string;
  followsYou: boolean;
  interestLevel: string;
  starredOnly: boolean;
}

export const queryKeys = {
  people: {
    detail: (id: string | number) => ["/api/people", String(id)] as const,
  },
  socialAccounts: {
    detail: (id: string | number) => ["/api/social-accounts", String(id)] as const,
    paginated: (filters: SocialAccountPaginatedFilters) =>
      ["/api/social-accounts/paginated", filters] as const,
    trackingJobs: (id: string | number) =>
      ["/api/social-accounts", String(id), "tracking-jobs"] as const,
  },
  tasks: {
    current: () => ["/api/tasks/current"] as const,
  },
  trackingJobs: {
    current: () => ["/api/tracking-jobs/current"] as const,
  },
  auth: {
    user: () => ["/api/user"] as const,
  },
} as const;
