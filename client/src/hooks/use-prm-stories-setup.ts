import { useQuery } from "@tanstack/react-query";

export const STORIES_SETUP_KEY = ["/api/stories/setup"];

export interface StoriesSetup {
  state: "started" | "complete" | null;
  /** Show the "Setup PRM-stories" page: not completed, and not already set up outside the wizard. */
  needed: boolean;
  hasMe: boolean;
  meAccounts: { id: string; username: string; lastScrapedAt: string | null }[];
  mediumDays: number | null;
  /** Instagram accounts at a level scanned every 7 days. */
  weeklyAccounts: number;
}

export function useStoriesSetup() {
  return useQuery<StoriesSetup>({ queryKey: STORIES_SETUP_KEY });
}
