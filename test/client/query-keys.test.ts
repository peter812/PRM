import { describe, expect, it } from "vitest";
import { queryKeys } from "@/lib/query-keys";

describe("queryKeys", () => {
  it("builds people.detail keys with stringified id", () => {
    expect(queryKeys.people.detail(42)).toEqual(["/api/people", "42"]);
    expect(queryKeys.people.detail("abc-123")).toEqual(["/api/people", "abc-123"]);
  });

  it("builds socialAccounts.detail keys with stringified id", () => {
    expect(queryKeys.socialAccounts.detail(7)).toEqual(["/api/social-accounts", "7"]);
    expect(queryKeys.socialAccounts.detail("acct-9")).toEqual([
      "/api/social-accounts",
      "acct-9",
    ]);
  });

  it("builds socialAccounts.paginated keys preserving filter object", () => {
    const filters = {
      search: "alice",
      typeId: "1",
      followsYou: true,
      interestLevel: "high",
      starredOnly: false,
    };
    expect(queryKeys.socialAccounts.paginated(filters)).toEqual([
      "/api/social-accounts/paginated",
      filters,
    ]);
  });

  it("builds socialAccounts.trackingJobs keys with stringified id", () => {
    expect(queryKeys.socialAccounts.trackingJobs(99)).toEqual([
      "/api/social-accounts",
      "99",
      "tracking-jobs",
    ]);
    expect(queryKeys.socialAccounts.trackingJobs("id-99")).toEqual([
      "/api/social-accounts",
      "id-99",
      "tracking-jobs",
    ]);
  });

  it("builds tasks.current, trackingJobs.current, and auth.user keys", () => {
    expect(queryKeys.tasks.current()).toEqual(["/api/tasks/current"]);
    expect(queryKeys.trackingJobs.current()).toEqual(["/api/tracking-jobs/current"]);
    expect(queryKeys.auth.user()).toEqual(["/api/user"]);
  });
});
