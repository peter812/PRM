import { describe, expect, it } from "vitest";
import { buildKadence, kadenceStat } from "@shared/kadence";

const now = new Date("2026-12-01T00:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);

describe("kadenceStat", () => {
  it("rates and gaps items inside the window", () => {
    const s = kadenceStat([daysAgo(1), daysAgo(8), daysAgo(15), daysAgo(200)], now, 28, null);
    expect(s.count).toBe(3);
    expect(s.perWeek).toBe(0.8); // 3 over 4 weeks
    expect(s.avgGapDays).toBe(7);
    expect(s.lastAt).toBe(daysAgo(1).toISOString());
  });

  it("has no gap with fewer than two items and handles none", () => {
    expect(kadenceStat([daysAgo(3)], now, 30, null).avgGapDays).toBeNull();
    expect(kadenceStat([], now, 30, null)).toEqual({ count: 0, perWeek: 0, avgGapDays: null, lastAt: null });
  });

  it("clamps the window to when tracking began", () => {
    // Tracked for 14 days: 2 stories is 1/week, not 2 over a whole year.
    expect(kadenceStat([daysAgo(1), daysAgo(5)], now, 365, daysAgo(14)).perWeek).toBe(1);
  });

  it("'all' runs from the first item when untracked", () => {
    expect(kadenceStat([daysAgo(70), daysAgo(0)], now, null, null).perWeek).toBe(0.2);
  });
});

describe("buildKadence", () => {
  it("fills every window and kind", () => {
    const k = buildKadence(
      { posts: { dates: [daysAgo(2)], trackedFrom: null }, stories: { dates: [], trackedFrom: daysAgo(10) }, notes: { dates: [], trackedFrom: null } },
      now,
    );
    expect(Object.keys(k)).toEqual(["30d", "90d", "365d", "all"]);
    expect(k["90d"].posts.count).toBe(1);
    expect(k.all.notes.perWeek).toBeNull();
  });
});
