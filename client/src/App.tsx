import { Switch, Route, useLocation, Redirect } from "wouter";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/app-sidebar";
import { AuthProvider, useAuth } from "@/hooks/use-auth";
import { ProtectedRoute } from "@/lib/protected-route";
import { useState, useEffect, useRef, lazy, Suspense } from "react";
import { toast } from "@/hooks/use-toast";
import { GlobalSearch } from "@/components/global-search";
import { MobileBottomNav } from "@/components/mobile-bottom-nav";
import { UniversalAddButton } from "@/components/universal-add-button";
import { useThemeSync } from "@/lib/theme";
import { StatusDot } from "@/components/status-dot";
import { TaskTrackerModal } from "@/components/task-tracker-modal";
import { PrmS3StatusGuard } from "@/components/prm-s3-status";
import { Button } from "@/components/ui/button";
import { Settings, Home, Loader2 } from "lucide-react";
import { SettingsSidebar } from "@/components/settings-sidebar";
import { StatsSidebar } from "@/components/stats-sidebar";
import { RouteSkeleton } from "@/components/route-skeleton";
import { withImageSize } from "@shared/image-size";

const PersonDialog = lazy(() =>
  import("@/components/person-dialog").then((m) => ({ default: m.PersonDialog }))
);
const SocialAccountDialog = lazy(() =>
  import("@/components/social-account-dialog").then((m) => ({ default: m.SocialAccountDialog }))
);
const RelationshipDialog = lazy(() =>
  import("@/components/relationship-dialog").then((m) => ({ default: m.RelationshipDialog }))
);
const DailyNoteModal = lazy(() =>
  import("@/components/daily-note-modal").then((m) => ({ default: m.DailyNoteModal }))
);
const InteractionDialog = lazy(() =>
  import("@/components/interaction-dialog").then((m) => ({ default: m.InteractionDialog }))
);
const AddNoteDialog = lazy(() =>
  import("@/components/add-note-dialog").then((m) => ({ default: m.AddNoteDialog }))
);
const PhotoUploadDialog = lazy(() =>
  import("@/components/photo-upload-dialog").then((m) => ({ default: m.PhotoUploadDialog }))
);

const PeopleList = lazy(() => import("@/pages/people-list"));
const PersonProfile = lazy(() => import("@/pages/person-profile"));
const MeProfile = lazy(() => import("@/pages/me-profile"));
const HomePage = lazy(() => import("@/pages/home"));
const GroupsList = lazy(() => import("@/pages/groups-list"));
const GroupProfile = lazy(() => import("@/pages/group-profile"));
const SubGroupProfile = lazy(() => import("@/pages/subgroup-profile"));
const PotentialGroupsPage = lazy(() => import("@/pages/potential-groups"));
const SocialAccountsList = lazy(() => import("@/pages/social-accounts-list"));
const SocialAccountProfile = lazy(() => import("@/pages/social-account-profile"));
const Graph = lazy(() => import("@/pages/graph"));
const SocialGraph3D = lazy(() => import("@/pages/social-graph-3d"));
const AuthPage = lazy(() => import("@/pages/auth-page"));
const AuthDirectPage = lazy(() => import("@/pages/auth-direct"));
const WelcomePage = lazy(() => import("@/pages/welcome-page"));
const SettingsLayout = lazy(() => import("@/pages/settings-layout"));
const StatsLayout = lazy(() => import("@/pages/stats-layout"));
const EloRanking = lazy(() => import("@/pages/elo-ranking"));
const GuessTheSex = lazy(() => import("@/pages/guess-the-sex"));
const AccountMatching = lazy(() => import("@/pages/account-matching"));
const FaceReview = lazy(() => import("@/pages/face-review"));
const Faces = lazy(() => import("@/pages/faces"));
const WhisperDemo = lazy(() => import("@/pages/whisper-demo"));
const MapDemo = lazy(() => import("@/pages/map-demo"));
const GoogleMapPage = lazy(() => import("@/pages/google-map"));
const WordCloudDemo = lazy(() => import("@/pages/word-cloud-demo"));
const BioWordCloudDemo = lazy(() => import("@/pages/bio-word-cloud-demo"));
const ImageSummaryWordCloudDemo = lazy(() => import("@/pages/image-summary-word-cloud-demo"));
const OllamaParamsDemo = lazy(() => import("@/pages/ollama-params-demo"));
const AiChatDemo = lazy(() => import("@/pages/ai-chat-demo"));
const EventsPage = lazy(() => import("@/pages/events"));
const RosterImportDemo = lazy(() => import("@/pages/roster-import-demo"));
const ReferencesPage = lazy(() => import("@/pages/references"));
const DemosPage = lazy(() => import("@/pages/demos"));
const GamesPage = lazy(() => import("@/pages/games"));
const DescribeMePage = lazy(() => import("@/pages/describe-me"));
const PoliticalLeaningGamePage = lazy(() => import("@/pages/political-leaning-game"));
const ImageDetailPage = lazy(() => import("@/pages/image-detail"));
const ImagesListPage = lazy(() => import("@/pages/images-list"));
const DailyNotesList = lazy(() => import("@/pages/daily-notes"));
const DailyNoteDetail = lazy(() => import("@/pages/daily-note-detail"));
const SearchPage = lazy(() => import("@/pages/search"));
const MessageChunkRedirect = lazy(() => import("@/pages/message-chunk-redirect"));
const PendingSocialImportsPage = lazy(() => import("@/pages/pending-social-imports"));
const SocialTrackingPage = lazy(() => import("@/pages/social-tracking"));
const SocialAccountsIssuesPage = lazy(() => import("@/pages/social-accounts-issues"));
const SocialPostsFeedPage = lazy(() => import("@/pages/social-posts-feed"));
const InstagramSummariesPage = lazy(() => import("@/pages/instagram-summaries"));
const NotesPage = lazy(() => import("@/pages/notes"));
const NotFound = lazy(() => import("@/pages/not-found"));


const SEEN_EXPORTS_KEY = "seen_completed_export_task_ids";

/** True when `src` is a presigned S3 URL whose X-Amz-Date + X-Amz-Expires window has passed. */
function isExpiredSignedUrl(src: string): boolean {
  if (!src.includes("X-Amz-Signature")) return false;
  try {
    const params = new URL(src, window.location.href).searchParams;
    const d = params.get("X-Amz-Date");
    const expires = Number(params.get("X-Amz-Expires"));
    if (!d || d.length !== 16 || !expires) return false;
    const signedAt = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(9, 11), +d.slice(11, 13), +d.slice(13, 15));
    return Date.now() > signedAt + expires * 1000 - 60_000;
  } catch {
    return false;
  }
}

/**
 * PRM-S3 direct mode hands the browser presigned media URLs inside API
 * responses. If a long-lived tab tries to render one after it has expired,
 * refetch the data so the server issues fresh URLs (throttled so a page full
 * of stale images triggers a single refetch).
 */
function useSignedMediaRefresh() {
  useEffect(() => {
    let lastRefetch = 0;
    const onError = (e: Event) => {
      const el = e.target as HTMLElement | null;
      if (!el || !["IMG", "VIDEO", "AUDIO", "SOURCE"].includes(el.tagName)) return;
      const src = (el as HTMLMediaElement).currentSrc || (el as HTMLImageElement).src || "";
      if (!isExpiredSignedUrl(src)) return;
      const now = Date.now();
      if (now - lastRefetch < 30_000) return;
      lastRefetch = now;
      queryClient.invalidateQueries({ type: "active" });
    };
    // Media error events don't bubble; capture them at the document.
    document.addEventListener("error", onError, true);
    return () => document.removeEventListener("error", onError, true);
  }, []);
}

function useExportNotifier() {
  const { user } = useAuth();
  const seenRef = useRef<Set<string>>(new Set());

  // Seed from localStorage on mount so we don't re-notify after a page reload
  useEffect(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(SEEN_EXPORTS_KEY) || "[]");
      if (Array.isArray(stored)) seenRef.current = new Set(stored);
    } catch {}
  }, []);

  const { data: tasks } = useQuery<{ id: string; type: string; status: string; result?: string }[]>({
    queryKey: ["/api/tasks/current"],
    enabled: !!user,
    // Polling is driven by TaskTrackerModal (same query key, adaptive interval)
    select: (data) => data.map(t => ({ id: t.id, type: t.type, status: t.status, result: (t as any).result })),
  });

  useEffect(() => {
    if (!tasks) return;
    const newlySeen: string[] = [];
    for (const task of tasks) {
      if (task.type === "export_xml" && task.status === "completed" && !seenRef.current.has(task.id)) {
        seenRef.current.add(task.id);
        newlySeen.push(task.id);
        const filename = task.result ? task.result.replace(/^(backups|exports)\//, "") : "Backup";
        toast({
          title: "Backup Complete",
          description: `Backup "${filename}" has finished creation and is ready in Backups.`,
        });

        if (typeof window !== "undefined" && "Notification" in window && Notification.permission === "granted") {
          try {
            new Notification("Backup Finished", {
              body: `Backup "${filename}" has finished creation.`,
              icon: "/favicon.png",
            });
          } catch {}
        }

        queryClient.invalidateQueries({ queryKey: ["/api/backups"] });
      }
    }
    if (newlySeen.length > 0) {
      try {
        localStorage.setItem(SEEN_EXPORTS_KEY, JSON.stringify([...seenRef.current]));
      } catch {}
    }
  }, [tasks]);
}

function GraphRedirect() {
  const params = new URLSearchParams(window.location.search);
  const personUuid = params.get("personUuid");
  const groupUuid = params.get("groupUuid");
  const search = new URLSearchParams();
  search.set("view", "person");
  if (personUuid) search.set("selected", personUuid);
  if (groupUuid && !personUuid) search.set("highlightGroup", groupUuid);
  return <Redirect to={`/social-graph-3d?${search.toString()}`} replace />;
}

/** The old Super Search pages now live in /search; ?q= carries over, with semantic matches on. */
function SuperSearchRedirect() {
  const q = new URLSearchParams(window.location.search).get("q") ?? "";
  return <Redirect to={`/search?q=${encodeURIComponent(q)}&ai=1`} replace />;
}

function LoadingState() {
  return (
    <div className="flex items-center justify-center h-full w-full min-h-[50vh]">
      <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
    </div>
  );
}

function Router() {
  return (
    <Suspense fallback={<RouteSkeleton fallback={<LoadingState />} />}>
      <Switch>
        <Route path="/welcome" component={WelcomePage} />
        <Route path="/auth" component={AuthPage} />
        <Route path="/auth-direct" component={AuthDirectPage} />
        <ProtectedRoute path="/" component={PeopleList} />
        <ProtectedRoute path="/people" component={PeopleList} />
        <ProtectedRoute path="/person/:id" component={PersonProfile} />
        <ProtectedRoute path="/home" component={HomePage} />
        <ProtectedRoute path="/events" component={EventsPage} />
        <ProtectedRoute path="/me" component={MeProfile} />
        <ProtectedRoute path="/groups" component={GroupsList} />
        <ProtectedRoute path="/groups/potential" component={PotentialGroupsPage} />
        <ProtectedRoute path="/group/:groupId/subgroup/:subGroupId" component={GroupProfile} />
        <ProtectedRoute path="/subgroup/:id" component={SubGroupProfile} />
        <ProtectedRoute path="/group/:id" component={GroupProfile} />
        <ProtectedRoute path="/social-accounts" component={SocialAccountsList} />
        <ProtectedRoute path="/social-accounts/pending-imports" component={PendingSocialImportsPage} />
        <ProtectedRoute path="/social-accounts/tracking" component={SocialTrackingPage} />
        <ProtectedRoute path="/social-accounts/issues" component={SocialAccountsIssuesPage} />
        <ProtectedRoute path="/social-accounts/posts" component={SocialPostsFeedPage} />
        <ProtectedRoute path="/social-accounts/summaries" component={InstagramSummariesPage} />
        <ProtectedRoute path="/social-accounts/notes" component={NotesPage} />
        <ProtectedRoute path="/social-accounts/:uuid" component={SocialAccountProfile} />
        <ProtectedRoute path="/social-accounts/:uuid/notes" component={SocialAccountProfile} />
        <ProtectedRoute path="/graph" component={Graph} />
        <ProtectedRoute path="/graph-3d" component={GraphRedirect} />
        <ProtectedRoute path="/social-graph-3d" component={SocialGraph3D} />
        <ProtectedRoute path="/elo-ranking" component={() => <Redirect to="/demos/elo-ranking" />} />
        <ProtectedRoute path="/guess-the-sex" component={GuessTheSex} />
        <ProtectedRoute path="/demos" component={DemosPage} />
        <ProtectedRoute path="/games" component={GamesPage} />
        <ProtectedRoute path="/describe-me" component={() => <Redirect to="/demos/describe-me" />} />
        <ProtectedRoute path="/games/political-leaning" component={() => <Redirect to="/demos/political-leaning" />} />
        <ProtectedRoute path="/political-leaning-game" component={() => <Redirect to="/demos/political-leaning" />} />
        <ProtectedRoute path="/face-review" component={FaceReview} />
        <ProtectedRoute path="/unknown-faces" component={FaceReview} />
        <ProtectedRoute path="/faces" component={Faces} />
        <ProtectedRoute path="/demos/whisper" component={WhisperDemo} />
        <ProtectedRoute path="/demos/map" component={MapDemo} />
        <ProtectedRoute path="/demos/google-map" component={GoogleMapPage} />
        <ProtectedRoute path="/demos/word-cloud" component={WordCloudDemo} />
        <ProtectedRoute path="/demos/bio-word-cloud" component={BioWordCloudDemo} />
        <ProtectedRoute path="/demos/image-summary-word-cloud" component={ImageSummaryWordCloudDemo} />
        <ProtectedRoute path="/demos/ollama-params" component={OllamaParamsDemo} />
        <ProtectedRoute path="/demos/event-log" component={() => <Redirect to="/events" />} />
        <ProtectedRoute path="/demos/roster-import" component={RosterImportDemo} />
        <ProtectedRoute path="/demos/references" component={ReferencesPage} />
        <ProtectedRoute path="/demos/elo-ranking" component={EloRanking} />
        <ProtectedRoute path="/demos/political-leaning" component={PoliticalLeaningGamePage} />
        <ProtectedRoute path="/demos/account-matching" component={AccountMatching} />
        <ProtectedRoute path="/demos/describe-me" component={DescribeMePage} />
        <ProtectedRoute path="/ai-chat-demo/:id?" component={AiChatDemo} />
        <ProtectedRoute path="/image/:id" component={ImageDetailPage} />
        <ProtectedRoute path="/images" component={ImagesListPage} />
        <ProtectedRoute path="/daily-notes" component={DailyNotesList} />
        <ProtectedRoute path="/daily-notes/:id" component={DailyNoteDetail} />
        <ProtectedRoute path="/search" component={SearchPage} />
        <ProtectedRoute path="/super-search/media" component={SuperSearchRedirect} />
        <ProtectedRoute path="/super-search" component={SuperSearchRedirect} />
        <ProtectedRoute path="/message-chunks/:id" component={MessageChunkRedirect} />
        <ProtectedRoute path="/message/:id" component={MessageChunkRedirect} />
        <ProtectedRoute path="/backups" component={() => <Redirect to="/settings/import-export/backups" />} />
        <ProtectedRoute path="/import-export" component={() => <Redirect to="/settings/import-export" />} />
        <ProtectedRoute path="/import-export/backups" component={() => <Redirect to="/settings/import-export/backups" />} />
        <ProtectedRoute path="/import-export/contacts" component={() => <Redirect to="/settings/import-export/contacts" />} />
        <ProtectedRoute path="/import-export/social-media" component={() => <Redirect to="/settings/import-export/social-media" />} />
        <ProtectedRoute path="/import-export/messages" component={() => <Redirect to="/settings/import-export/messages" />} />
        <ProtectedRoute path="/import-export/extension-imports" component={() => <Redirect to="/settings/import-export/extension-imports" />} />
        <ProtectedRoute path="/import-export/instagram-xml" component={() => <Redirect to="/settings/import-export" />} />
        <ProtectedRoute path="/import-export/image-pass-in" component={() => <Redirect to="/settings/import-export" />} />
        <ProtectedRoute path="/import-export/application" component={() => <Redirect to="/settings/import-export/backups" />} />
        <ProtectedRoute path="/osint" component={() => <Redirect to="/settings/osint" />} />
        <ProtectedRoute path="/settings/instagram/summaries" component={() => <Redirect to="/social-accounts/summaries" />} />
        <ProtectedRoute path="/settings/social-accounts/:uuid*" component={({ params }) => {
          const search = typeof window !== "undefined" ? window.location.search : "";
          return <Redirect to={`/social-accounts/${(params as any)?.uuid || ""}${search}`} replace />;
        }} />
        <ProtectedRoute path="/settings" nest component={SettingsLayout} />
        <ProtectedRoute path="/stats" nest component={StatsLayout} />
        <Route component={NotFound} />
      </Switch>
    </Suspense>
  );
}

function useInitialRoutePrefetch(location: string) {
  useEffect(() => {
    if (location === "/" || location === "/people") {
      void import("@/pages/people-list");
      // Must match people-list's query key: TPS flags are only fetched for the details view.
      let includeTps = false;
      try { includeTps = localStorage.getItem("people-list-view-mode") === "details"; } catch {}
      void queryClient.prefetchInfiniteQuery({
        queryKey: ["/api/people/paginated", { sortBy: "relationship", includeTps, starredOnly: false }],
        queryFn: async ({ pageParam = 0 }) => {
          const response = await fetch(`/api/people/paginated?offset=${pageParam}&limit=30&sortBy=relationship${includeTps ? "&includeTps=1" : ""}`, {
            credentials: "include",
          });
          if (!response.ok) throw new Error("Failed to fetch people");
          return response.json();
        },
        initialPageParam: 0,
      });
    } else if (location === "/me") {
      // Fetch the page chunk and /api/me alongside the auth check instead of after it,
      // then warm the profile photo (the page's LCP element) as soon as its URL is known.
      void import("@/pages/me-profile");
      queryClient
        .fetchQuery<{ imageUrl?: string | null }>({ queryKey: ["/api/me"] })
        .then((me) => {
          // Must match the large profile image src in me-profile.
          if (me?.imageUrl) new Image().src = withImageSize(me.imageUrl, 480);
        })
        .catch(() => {});
    } else if (location.startsWith("/person/")) {
      // Same as /me: chunk, person and profile photo start alongside the auth check.
      const id = location.slice("/person/".length);
      if (!id || id.includes("/")) return;
      void import("@/pages/person-profile");
      queryClient
        .fetchQuery<{ imageUrl?: string | null }>({ queryKey: ["/api/people", id] })
        .then((person) => {
          // Must match the large profile image src in person-profile.
          if (person?.imageUrl) new Image().src = withImageSize(person.imageUrl, 480);
        })
        .catch(() => {});
    } else if (location === "/social-accounts") {
      void import("@/pages/social-accounts-list");
      const searchStr = typeof window !== "undefined" ? window.location.search : "";
      const typeIdFromUrl = new URLSearchParams(searchStr).get("type") || "";
      void queryClient.prefetchInfiniteQuery({
        queryKey: [
          "/api/social-accounts/paginated",
          { search: "", typeId: typeIdFromUrl, followsYou: true, interestLevel: "all" },
        ],
        queryFn: async ({ pageParam = 0 }) => {
          const params = new URLSearchParams();
          params.set("offset", String(pageParam));
          params.set("limit", "30");
          params.set("full", "true");
          if (typeIdFromUrl && typeIdFromUrl !== "all") params.set("typeId", typeIdFromUrl);
          params.set("followsYou", "true");
          const response = await fetch(`/api/social-accounts/paginated?${params.toString()}`, {
            credentials: "include",
          });
          if (!response.ok) throw new Error("Failed to fetch social accounts");
          return response.json();
        },
        initialPageParam: 0,
      });
      void queryClient.prefetchQuery({ queryKey: ["/api/social-account-types"] });
      void queryClient.prefetchQuery({
        queryKey: ["/api/me/following-ids"],
        queryFn: async () => {
          const res = await fetch("/api/me/following-ids", { credentials: "include" });
          if (!res.ok) return [];
          return res.json();
        },
      });
    }
  }, [location]);
}

function AppLayout() {
  const [location, navigate] = useLocation();
  const { user } = useAuth();
  const [isAddPersonDialogOpen, setIsAddPersonDialogOpen] = useState(false);
  const [isAddSocialAccountDialogOpen, setIsAddSocialAccountDialogOpen] = useState(false);
  const [isAddRelationshipDialogOpen, setIsAddRelationshipDialogOpen] = useState(false);
  const [isAddDailyNoteDialogOpen, setIsAddDailyNoteDialogOpen] = useState(false);
  const [isAddInteractionDialogOpen, setIsAddInteractionDialogOpen] = useState(false);
  const [isAddNoteDialogOpen, setIsAddNoteDialogOpen] = useState(false);
  const [isAddPhotoDialogOpen, setIsAddPhotoDialogOpen] = useState(false);
  // On mobile an active search takes the whole header row.
  const [isSearchActive, setIsSearchActive] = useState(false);
  const hideOnMobileSearch = isSearchActive ? "hidden md:flex" : "flex";
  const addHandlers = {
    onAddPerson: () => setIsAddPersonDialogOpen(true),
    onAddSocialAccount: () => setIsAddSocialAccountDialogOpen(true),
    onAddRelationship: () => setIsAddRelationshipDialogOpen(true),
    onAddDailyNote: () => setIsAddDailyNoteDialogOpen(true),
    onAddInteraction: () => setIsAddInteractionDialogOpen(true),
    onAddNote: () => setIsAddNoteDialogOpen(true),
    onAddPhoto: () => setIsAddPhotoDialogOpen(true),
  };
  useThemeSync();
  useInitialRoutePrefetch(location);
  useExportNotifier();
  useSignedMediaRefresh();
  const isAuthPage = location === "/auth" || location === "/auth-direct";
  const isWelcomePage = location === "/welcome";
  const isSettingsPage = location.startsWith("/settings");
  const isStatsPage = location === "/stats" || location.startsWith("/stats/");
  // Settings and Stats have their own sidebars; their back buttons return here.
  const isSectionPage = isSettingsPage || isStatsPage;

  const [lastNonSettingsPath, setLastNonSettingsPath] = useState(() => {
    return localStorage.getItem("lastNonSettingsPath") || "/home";
  });

  useEffect(() => {
    if (!isSectionPage && !isAuthPage && !isWelcomePage) {
      localStorage.setItem("lastNonSettingsPath", location);
      setLastNonSettingsPath(location);
    }
  }, [location, isSectionPage, isAuthPage, isWelcomePage]);

  // Check if setup is needed
  const { data: setupStatus } = useQuery<{ isSetupNeeded: boolean }>({
    queryKey: ["/api/setup/status"],
    enabled: !isWelcomePage && !isAuthPage && !isSettingsPage,
  });

  const style = {
    "--sidebar-width": "16rem",
    "--sidebar-width-icon": "3rem",
  };

  // Redirect to welcome page if setup is needed
  if (setupStatus?.isSetupNeeded && !isWelcomePage) {
    return <Redirect to="/welcome" />;
  }

  if (isAuthPage || isWelcomePage) {
    return <Router />;
  }

  return (
    <SidebarProvider style={style as React.CSSProperties}>
      <div className="flex h-screen w-full">
        {isSettingsPage ? (
          <SettingsSidebar />
        ) : isStatsPage ? (
          <StatsSidebar backPath={lastNonSettingsPath} />
        ) : (
          <AppSidebar />
        )}
        <div className="flex flex-col flex-1 overflow-hidden">
          <PrmS3StatusGuard enabled={!!user} />
          <header className="flex items-center gap-3 px-3 py-2 border-b">
            <div className={`${hideOnMobileSearch} items-center gap-2 min-w-0 shrink-0`}>
              <SidebarTrigger data-testid="button-sidebar-toggle" />
            </div>
            <div className="flex-1 min-w-0 flex justify-center">
              <GlobalSearch onActiveChange={setIsSearchActive} />
            </div>
            <div
              id="header-contextual-actions"
              className={`${hideOnMobileSearch} items-center gap-2 shrink-0`}
              data-testid="contextual-actions"
            />
            <div className={`${hideOnMobileSearch} items-center gap-1 shrink-0`}>
              {user && (
                <>
                  {/* On mobile the add menu lives in the bottom nav. */}
                  <UniversalAddButton {...addHandlers} className="hidden md:inline-flex" />
                  <StatusDot />
                  <div className="hidden md:flex items-center gap-1">
                    {isSectionPage ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8"
                        onClick={() => navigate(lastNonSettingsPath)}
                        data-testid="header-button-home"
                      >
                        <Home className="h-4 w-4" />
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8"
                        onClick={() => navigate("/settings")}
                        data-testid="header-button-settings"
                      >
                        <Settings className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                </>
              )}
            </div>
          </header>
          <main className="flex-1 overflow-hidden pb-[calc(3.5rem+env(safe-area-inset-bottom))] md:pb-0">
            <Router />
          </main>
        </div>
      </div>
      {user && (
        <>
          <MobileBottomNav {...addHandlers} />
          <Suspense fallback={null}>
            {isAddPersonDialogOpen && (
              <PersonDialog open={isAddPersonDialogOpen} onOpenChange={setIsAddPersonDialogOpen} />
            )}
            {isAddSocialAccountDialogOpen && (
              <SocialAccountDialog open={isAddSocialAccountDialogOpen} onOpenChange={setIsAddSocialAccountDialogOpen} />
            )}
            {isAddRelationshipDialogOpen && (
              <RelationshipDialog open={isAddRelationshipDialogOpen} onOpenChange={setIsAddRelationshipDialogOpen} personId="" />
            )}
            {isAddDailyNoteDialogOpen && (
              <DailyNoteModal open={isAddDailyNoteDialogOpen} onOpenChange={setIsAddDailyNoteDialogOpen} />
            )}
            {isAddInteractionDialogOpen && (
              <InteractionDialog open={isAddInteractionDialogOpen} onOpenChange={setIsAddInteractionDialogOpen} />
            )}
            {isAddNoteDialogOpen && (
              <AddNoteDialog open={isAddNoteDialogOpen} onOpenChange={setIsAddNoteDialogOpen} personId="" />
            )}
            {isAddPhotoDialogOpen && (
              <PhotoUploadDialog open={isAddPhotoDialogOpen} onClose={() => setIsAddPhotoDialogOpen(false)} />
            )}
          </Suspense>
          <TaskTrackerModal />
        </>
      )}
    </SidebarProvider>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <TooltipProvider>
          <AppLayout />
          <Toaster />
        </TooltipProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}
