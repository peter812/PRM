import { formatPersonName, personInitials } from "@shared/person-name";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useLocation } from "wouter";
import { Mail, Phone, ArrowLeft, Edit, Plus, GitBranch, StickyNote, CalendarDays, ImageIcon, ScanFace, Info, GraduationCap, Briefcase, ChevronDown, MessageSquare, Home, Calendar } from "lucide-react";
import { GraphTriangleIcon } from "@/components/icons/graph-triangle-icon";
import { useState, useRef, lazy, Suspense } from "react";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Card } from "@/components/ui/card";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import type { PersonWithRelations, Note, Interaction } from "@shared/schema";
import { formatPhoneNumberForDisplay, getTruePeopleSearchUrl } from "@shared/phone-utils";
import { withImageSize } from "@shared/image-size";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { getApiErrorMessage } from "@/lib/api-error";
import { queryKeys } from "@/lib/query-keys";
import { useMutation } from "@tanstack/react-query";
import { PersonSocialAccountsChips } from "@/components/person-social-accounts-chips";
import { PersonSocialAccountsCard, PersonOsintRunsCard } from "@/components/person-osint";
import { useOsintEnabled } from "@/hooks/use-osint-enabled";
import { PersonTagsChips } from "@/components/person-tags-chips";
import { PersonPhotosOverview, PersonPhotosTab } from "@/components/person-photos-tab";
import { useToast } from "@/hooks/use-toast";
import { OUTDATED_TEXT, OutdatedBadge, PersonAddresses } from "@/components/person-addresses";
import { PoliticalLeaningCard } from "@/components/political-leaning-card";
import { mapHref } from "@/lib/map-shared";
import type { ReferenceProbe } from "@/components/reference-matches-dialog";
import { AiBackendNotes } from "@/components/ai-backend-notes";
import { ProfileSkeleton } from "@/components/profile-skeleton";

// Only the Home tab renders on first paint; dialogs and the other tabs load on demand.
const FamilyTreeTab = lazy(() =>
  import("@/components/family-tree-tab").then((module) => ({
    default: module.FamilyTreeTab,
  }))
);
const AddNoteDialog = lazy(() => import("@/components/add-note-dialog").then((m) => ({ default: m.AddNoteDialog })));
const InteractionDialog = lazy(() => import("@/components/interaction-dialog").then((m) => ({ default: m.InteractionDialog })));
const PersonDialog = lazy(() => import("@/components/person-dialog").then((m) => ({ default: m.PersonDialog })));
const AdditionalInfoDialog = lazy(() => import("@/components/additional-info-dialog").then((m) => ({ default: m.AdditionalInfoDialog })));
const RelationshipDialog = lazy(() => import("@/components/relationship-dialog").then((m) => ({ default: m.RelationshipDialog })));
const RelationshipsTab = lazy(() => import("@/components/relationships-tab").then((m) => ({ default: m.RelationshipsTab })));
const PersonGroupsTab = lazy(() => import("@/components/person-groups-tab").then((m) => ({ default: m.PersonGroupsTab })));
const PersonFlowTab = lazy(() => import("@/components/person-flow-tab").then((m) => ({ default: m.PersonFlowTab })));
const SocialAccountDialog = lazy(() => import("@/components/social-account-dialog").then((m) => ({ default: m.SocialAccountDialog })));
const MessagesTab = lazy(() => import("@/components/messages-tab").then((m) => ({ default: m.MessagesTab })));
const InsightsTab = lazy(() => import("@/components/insights-tab").then((m) => ({ default: m.InsightsTab })));
const TrueDbTab = lazy(() => import("@/components/true-db-tab").then((m) => ({ default: m.TrueDbTab })));
const ChoosePersonImageDialog = lazy(() => import("@/components/choose-person-image-dialog").then((m) => ({ default: m.ChoosePersonImageDialog })));
const ReferenceMatchesDialog = lazy(() => import("@/components/reference-matches-dialog").then((m) => ({ default: m.ReferenceMatchesDialog })));

export default function PersonProfile() {
  const { id } = useParams<{ id: string }>();
  const osintEnabled = useOsintEnabled();
  const [location, navigate] = useLocation();
  const { toast } = useToast();
  const [isAddNoteOpen, setIsAddNoteOpen] = useState(false);
  const [referenceProbe, setReferenceProbe] = useState<ReferenceProbe | null>(null);
  const [isAddInteractionOpen, setIsAddInteractionOpen] = useState(false);
  const [isEditPersonOpen, setIsEditPersonOpen] = useState(false);
  const [isEditAdditionalOpen, setIsEditAdditionalOpen] = useState(false);
  const [isChooseImageOpen, setIsChooseImageOpen] = useState(false);
  const [isAddRelationshipOpen, setIsAddRelationshipOpen] = useState(false);
  const [isAddSocialAccountOpen, setIsAddSocialAccountOpen] = useState(false);
  const [isAccountInfoOpen, setIsAccountInfoOpen] = useState(false);
  // ?tab= opens a tab directly, e.g. a message-chunk link to the Messages tab.
  const [activeTab, setActiveTab] = useState(() => new URLSearchParams(window.location.search).get("tab") || "home");
  const photoFileInputRef = useRef<HTMLInputElement>(null);

  const params = new URLSearchParams(window.location.search);
  const from = params.get('from');
  const groupId = params.get('groupId');

  const handleBack = () => {
    if (from === 'graph') {
      navigate('/graph');
    } else if (from === 'graph-3d' || from === 'social-graph-3d') {
      navigate('/social-graph-3d?view=person');
    } else if (from === 'map') {
      navigate('/demos/map');
    } else if (from === 'group' && groupId) {
      navigate(`/group/${groupId}`);
    } else {
      navigate('/');
    }
  };

  const { data: person, isLoading, isError, error } = useQuery<PersonWithRelations>({
    queryKey: queryKeys.people.detail(id ?? ""),
    enabled: !!id,
  });

  const addPhotoMutation = useMutation({
    mutationFn: async (file: File) => {
      const formData = new FormData();
      formData.append("image", file);
      const response = await apiRequest("POST", "/api/prm-face/img/add", formData);
      return response.json();
    },
    onSuccess: () => {
      toast({ title: "Photo uploaded", description: "Photo added to facial recognition database." });
      if (id) queryClient.invalidateQueries({ queryKey: ["/api/image/query-person", id] });
    },
    onError: (error: unknown) => {
      toast({ title: "Upload failed", description: getApiErrorMessage(error, "Failed to upload photo"), variant: "destructive" });
    },
  });

  const linkSocialAccountMutation = useMutation({
    mutationFn: async ({ personId, newAccountId, existingUuids }: { personId: string; newAccountId: string; existingUuids: string[] }) => {
      return await apiRequest("PATCH", `/api/people/${personId}`, {
        socialAccountUuids: [...existingUuids, newAccountId],
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.people.detail(id ?? "") });
      queryClient.invalidateQueries({ queryKey: ["/api/people"] });
      queryClient.invalidateQueries({ queryKey: ["/api/social-accounts/by-ids"] });
      toast({
        title: "Success",
        description: "Social account linked to this person",
      });
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to link social account",
        variant: "destructive",
      });
    },
  });

  const lowValueMutation = useMutation({
    mutationFn: async (isLowValue: number) => apiRequest("PATCH", `/api/people/${id}`, { isLowValue }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.people.detail(id ?? "") });
      queryClient.invalidateQueries({ queryKey: ["/api/people/paginated"] });
    },
    onError: () => toast({ title: "Error", description: "Failed to update low-value status", variant: "destructive" }),
  });

  if (isLoading) return <ProfileSkeleton />;

  if (isError) {
    return (
      <div className="flex flex-col items-center justify-center h-full py-16 px-6 text-center">
        <div className="w-16 h-16 rounded-full bg-destructive/10 flex items-center justify-center mb-4">
          <ArrowLeft className="h-8 w-8 text-destructive" />
        </div>
        <h2 className="text-2xl font-semibold mb-2">Failed to load person</h2>
        <p className="text-muted-foreground mb-6">
          {error?.message || "An error occurred while fetching this person"}
        </p>
        <Button onClick={handleBack} data-testid="button-back-to-list-error">
          <ArrowLeft className="h-4 w-4" />
          Back
        </Button>
      </div>
    );
  }

  if (!person) {
    return (
      <div className="flex flex-col items-center justify-center h-full py-16 px-6 text-center">
        <h2 className="text-2xl font-semibold mb-2">Person not found</h2>
        <p className="text-muted-foreground mb-6">
          The person you're looking for doesn't exist.
        </p>
        <Button onClick={handleBack} data-testid="button-back-to-list">
          <ArrowLeft className="h-4 w-4" />
          Back
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* Compact Top-Bar Header */}
      <div className="border-b px-4 py-2 flex items-center justify-between shrink-0 bg-card/40 backdrop-blur-md z-10">
        <div className="flex items-center gap-3 min-w-0">
          <Button
            variant="ghost"
            size="icon"
            onClick={handleBack}
            className="h-8 w-8 rounded-full shrink-0"
            data-testid="button-back"
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>

          {activeTab !== "home" && (
            <Avatar className="w-9 h-9 shrink-0">
              {person.imageUrl && (
                <AvatarImage src={withImageSize(person.imageUrl, 64)} alt={formatPersonName(person)} />
              )}
              <AvatarFallback className="text-xs">
                {personInitials(person)}
              </AvatarFallback>
            </Avatar>
          )}

          <div className="min-w-0">
            <h1 className="text-sm font-bold truncate flex items-center gap-1.5 leading-none" data-testid="text-person-name">
              {formatPersonName(person)}
              {person.maidenName && (
                <span className="text-muted-foreground font-normal text-xs">
                  (née {person.maidenName})
                </span>
              )}
              {person.isLowValue === 1 && (
                <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-normal" data-testid="badge-low-value">Low value</Badge>
              )}
            </h1>
            {(person.title || person.company) && (
              <p className="text-xs text-muted-foreground truncate leading-none mt-1">
                {person.title} {person.title && person.company && "•"} {person.company}
              </p>
            )}
          </div>
        </div>

        {/* Consolidated Actions Dropdown Menu */}
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" className="gap-1" onClick={() => navigate(`/ai-chat-demo?person=${person.id}`)} data-testid="button-chat-about-person">
            <MessageSquare className="h-3.5 w-3.5" />
            Chat about person
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" className="gap-1" data-testid="button-actions-menu">
                Actions
                <ChevronDown className="h-3.5 w-3.5 opacity-70" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem onClick={() => setIsEditPersonOpen(true)} data-testid="button-edit-person">
                <Edit className="h-4 w-4 mr-2" />
                Edit Profile
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setIsAddSocialAccountOpen(true)} data-testid="button-add-social-account">
                <Plus className="h-4 w-4 mr-2" />
                Add Social Account
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => navigate(`/social-graph-3d?view=person&selected=${person.id}`)} data-testid="button-view-in-graph">
                <GraphTriangleIcon className="h-4 w-4 mr-2" />
                Open in Graph
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setIsAccountInfoOpen(true)} data-testid="button-account-info">
                <Info className="h-4 w-4 mr-2" />
                Account Info
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => setIsAddRelationshipOpen(true)} data-testid="menu-item-add-relationship">
                <GitBranch className="h-4 w-4 mr-2" />
                Add Relationship
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setIsAddNoteOpen(true)} data-testid="menu-item-add-note">
                <StickyNote className="h-4 w-4 mr-2" />
                Add Note
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setIsAddInteractionOpen(true)} data-testid="menu-item-add-interaction">
                <CalendarDays className="h-4 w-4 mr-2" />
                Add Interaction
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => photoFileInputRef.current?.click()} data-testid="menu-item-add-photo">
                <ImageIcon className="h-4 w-4 mr-2" />
                Add Photo
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setReferenceProbe({ personId: person.id })} data-testid="menu-item-find-references">
                <ScanFace className="h-4 w-4 mr-2" />
                Find in References
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>      {/* Main Content Area with Left Sidebar Tabs */}
      <Tabs value={activeTab} onValueChange={setActiveTab} className="flex-1 flex flex-col md:flex-row overflow-hidden">
        {/* Left Side Navigation Menu */}
        <div className="w-full md:w-64 shrink-0 border-b md:border-b-0 md:border-r bg-card/25 flex flex-col justify-between overflow-x-auto md:overflow-x-visible md:overflow-y-auto">
          <div className="p-3">
            <TabsList className="flex md:flex-col items-stretch justify-start h-auto bg-transparent p-0 gap-1 w-max md:w-auto">
              <TabsTrigger
                value="home"
                className="shrink-0 justify-start px-3 py-2 text-left rounded-md md:w-full data-[state=active]:bg-muted data-[state=active]:text-foreground border-0"
                data-testid="tab-home"
              >
                Home
              </TabsTrigger>
              <TabsTrigger
                value="flow"
                className="shrink-0 justify-start px-3 py-2 text-left rounded-md md:w-full data-[state=active]:bg-muted data-[state=active]:text-foreground border-0"
                data-testid="tab-flow"
              >
                Flow
              </TabsTrigger>
              <TabsTrigger
                value="relationships"
                className="shrink-0 justify-start px-3 py-2 text-left rounded-md md:w-full data-[state=active]:bg-muted data-[state=active]:text-foreground border-0"
                data-testid="tab-relationships"
              >
                Relationships
              </TabsTrigger>
              <TabsTrigger
                value="tree"
                className="shrink-0 justify-start px-3 py-2 text-left rounded-md md:w-full data-[state=active]:bg-muted data-[state=active]:text-foreground border-0"
                data-testid="tab-tree"
              >
                Tree
              </TabsTrigger>
              <TabsTrigger
                value="groups"
                className="shrink-0 justify-start px-3 py-2 text-left rounded-md md:w-full data-[state=active]:bg-muted data-[state=active]:text-foreground border-0"
                data-testid="tab-groups"
              >
                Groups
              </TabsTrigger>
              <TabsTrigger
                value="messages"
                className="shrink-0 justify-start px-3 py-2 text-left rounded-md md:w-full data-[state=active]:bg-muted data-[state=active]:text-foreground border-0"
                data-testid="tab-messages"
              >
                Messages
              </TabsTrigger>
              <TabsTrigger
                value="education-career"
                className="shrink-0 justify-start px-3 py-2 text-left rounded-md md:w-full data-[state=active]:bg-muted data-[state=active]:text-foreground border-0"
                data-testid="tab-education-career"
              >
                Education & Career
              </TabsTrigger>
              <TabsTrigger
                value="location"
                className="shrink-0 justify-start px-3 py-2 text-left rounded-md md:w-full data-[state=active]:bg-muted data-[state=active]:text-foreground border-0"
                data-testid="tab-location"
              >
                Location
              </TabsTrigger>
              <TabsTrigger
                value="truedb"
                className="shrink-0 justify-start px-3 py-2 text-left rounded-md md:w-full data-[state=active]:bg-muted data-[state=active]:text-foreground border-0"
                data-testid="tab-truedb"
              >
                TrueDB
              </TabsTrigger>
              <TabsTrigger
                value="insights"
                className="shrink-0 justify-start px-3 py-2 text-left rounded-md md:w-full data-[state=active]:bg-muted data-[state=active]:text-foreground border-0"
                data-testid="tab-insights"
              >
                Insights
              </TabsTrigger>
              <TabsTrigger
                value="photos"
                className="shrink-0 justify-start px-3 py-2 text-left rounded-md md:w-full data-[state=active]:bg-muted data-[state=active]:text-foreground border-0"
                data-testid="tab-photos"
              >
                Photos
              </TabsTrigger>
            </TabsList>
          </div>
        </div>

        {/* Selected Tab Content Pane */}
        <div className="flex-1 flex flex-col min-h-0 bg-background overflow-hidden">
          <Suspense fallback={<Skeleton className="w-full h-[400px]" />}>
          {/* Home Tab Dashboard */}
          <TabsContent value="home" className="mt-0 flex-1 overflow-y-auto p-3 md:p-6 space-y-6">
            <div className="flex flex-col lg:flex-row gap-6 items-start">
              {/* Left/Main Column: Overview Summary Panels */}
              <div className="flex-1 space-y-6 w-full min-w-0">
                {/* Profile Brief */}
                <div className="space-y-1">
                  <h2 className="text-2xl font-bold">{formatPersonName(person)}</h2>
                  {person.nickname && (
                    <p className="text-sm text-muted-foreground">Nickname: {person.nickname}</p>
                  )}
                  {person.maidenName && (
                    <p className="text-sm text-muted-foreground">Maiden Name: {person.maidenName}</p>
                  )}
                  {(person.title || person.company) && (
                    <p className="text-sm text-muted-foreground">
                      {person.title} {person.title && person.company && "at"} {person.company}
                    </p>
                  )}
                </div>

                {/* Quick Actions Action Areas */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <Button variant="outline" className="h-20 flex flex-col gap-1.5 items-center justify-center text-xs" onClick={() => setIsEditPersonOpen(true)}>
                    <Edit className="h-4 w-4 text-primary" />
                    Edit Profile
                  </Button>
                  <Button variant="outline" className="h-20 flex flex-col gap-1.5 items-center justify-center text-xs" onClick={() => setIsAddRelationshipOpen(true)}>
                    <GitBranch className="h-4 w-4 text-primary" />
                    Add Relation
                  </Button>
                  <Button variant="outline" className="h-20 flex flex-col gap-1.5 items-center justify-center text-xs" onClick={() => setIsAddNoteOpen(true)}>
                    <StickyNote className="h-4 w-4 text-primary" />
                    Add Note
                  </Button>
                  <Button variant="outline" className="h-20 flex flex-col gap-1.5 items-center justify-center text-xs" onClick={() => setIsAddInteractionOpen(true)}>
                    <CalendarDays className="h-4 w-4 text-primary" />
                    Add Interaction
                  </Button>
                </div>

                {/* Summaries: Relationships & Groups */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* Relationships Overview */}
                  <Card className="p-4 space-y-3 shadow-none">
                    <h3 className="font-semibold text-sm flex items-center justify-between">
                      <span>Relationships</span>
                      <Button variant="ghost" size="sm" onClick={() => setActiveTab("relationships")} className="text-[11px] h-6 px-2 text-primary hover:text-primary">View all</Button>
                    </h3>
                    {person.relationships && person.relationships.length > 0 ? (
                      <div className="space-y-2 text-xs">
                        {person.relationships.slice(0, 3).map((r: any, idx: number) => (
                          <div key={idx} className="flex justify-between border-b pb-1 last:border-0 last:pb-0">
                            <span className="font-medium text-foreground">
                              {formatPersonName(r.relatedPerson)}
                            </span>
                            <span className="text-muted-foreground">{r.type?.name || "Relation"}</span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground italic">No relationships recorded.</p>
                    )}
                  </Card>

                  {/* Groups Overview */}
                  <Card className="p-4 space-y-3 shadow-none">
                    <h3 className="font-semibold text-sm flex items-center justify-between">
                      <span>Groups</span>
                      <Button variant="ghost" size="sm" onClick={() => setActiveTab("groups")} className="text-[11px] h-6 px-2 text-primary hover:text-primary">View all</Button>
                    </h3>
                    {person.groups && person.groups.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {person.groups.slice(0, 4).map((g: any, idx: number) => (
                          <Badge key={idx} variant="secondary" className="text-[10px]">
                            {g.name}
                          </Badge>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground italic">Not in any groups.</p>
                    )}
                  </Card>
                </div>

                <PersonSocialAccountsCard person={person} />
                {osintEnabled && <PersonOsintRunsCard person={person} />}

                {/* Summaries: Education & Career */}
                <Card className="p-4 space-y-3 shadow-none">
                  <h3 className="font-semibold text-sm flex items-center justify-between">
                    <span>Education & Career</span>
                    <Button variant="ghost" size="sm" onClick={() => setActiveTab("education-career")} className="text-[11px] h-6 px-2 text-primary hover:text-primary">View all</Button>
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                    <div>
                      <span className="text-muted-foreground block mb-1 text-[10px] uppercase font-bold tracking-wider">Education</span>
                      {person.schooling?.highSchool || (person.schooling?.colleges && person.schooling.colleges.length > 0) ? (
                        <div className="space-y-1">
                          {person.schooling.highSchool && <p className="font-medium">{person.schooling.highSchool} (HS)</p>}
                          {person.schooling.colleges?.[0] && <p className="font-medium">{person.schooling.colleges[0].name}</p>}
                        </div>
                      ) : (
                        <p className="italic text-muted-foreground">No education history.</p>
                      )}
                    </div>
                    <div>
                      <span className="text-muted-foreground block mb-1 text-[10px] uppercase font-bold tracking-wider">Career & Employment</span>
                      {person.jobs && person.jobs.length > 0 ? (
                        <div>
                          <p className="font-medium">{person.jobs[0].company}</p>
                          <p className="text-muted-foreground text-[11px]">{person.jobs[0].position}</p>
                        </div>
                      ) : (
                        <p className="italic text-muted-foreground">No employment history.</p>
                      )}
                    </div>
                  </div>
                </Card>

                {/* Summaries: Photos */}
                <Card className="p-4 space-y-3 shadow-none">
                  <h3 className="font-semibold text-sm flex items-center justify-between">
                    <span>Photos</span>
                    <Button variant="ghost" size="sm" onClick={() => setActiveTab("photos")} className="text-[11px] h-6 px-2 text-primary hover:text-primary">View all</Button>
                  </h3>
                  <PersonPhotosOverview personId={person.id} limit={4} />
                </Card>
              </div>

              {/* Right Column: Large Profile Picture & Contact details */}
              <div className="w-full lg:w-80 shrink-0 space-y-4">
                {/* Large Profile Image */}
                <div className="relative aspect-square w-full rounded-2xl border bg-muted overflow-hidden shadow-sm">
                  {person.imageUrl ? (
                    // LCP element. Size must match App.tsx's /people/:id prefetch; lowercase
                    // fetchpriority because React 18 warns on the camelCase prop.
                    <img
                      src={withImageSize(person.imageUrl, 480)}
                      alt={formatPersonName(person)}
                      width={320}
                      height={320}
                      {...{ fetchpriority: "high" }}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-4xl font-bold bg-primary/10 text-primary">
                      {personInitials(person)}
                    </div>
                  )}
                </div>
                <Button variant="outline" size="sm" className="w-full" onClick={() => setIsChooseImageOpen(true)} data-testid="button-choose-image">
                  Choose image
                </Button>

                {/* Contact Details Card */}
                <Card className="p-4 space-y-3 text-xs shadow-none">
                  <h3 className="font-semibold text-[10px] text-muted-foreground uppercase tracking-wider block">Contact Details</h3>
                  <div className="space-y-2">
                    {person.birthday && (
                      <div className="flex items-center gap-2">
                        <Calendar className="h-4 w-4 text-muted-foreground shrink-0" />
                        <span>{person.birthday}</span>
                      </div>
                    )}
                    {person.email && (
                      <div className="flex items-center gap-2 truncate">
                        <Mail className="h-4 w-4 text-muted-foreground shrink-0" />
                        <a href={`mailto:${person.email}`} className="hover:underline truncate" data-testid="link-email">{person.email}</a>
                      </div>
                    )}
                    {person.phone && (
                      <div className="flex items-center gap-2">
                        <Phone className="h-4 w-4 text-muted-foreground shrink-0" />
                        <a href={getTruePeopleSearchUrl(person.phone)} target="_blank" rel="noopener noreferrer" className="hover:underline text-[11px]" data-testid="link-phone">
                          {formatPhoneNumberForDisplay(person.phone)}
                        </a>
                      </div>
                    )}
                    {person.primaryAddress && (
                      <div className={`flex items-start gap-2 ${person.primaryAddress.outdated ? OUTDATED_TEXT : ""}`}>
                        <Home className="h-4 w-4 shrink-0 mt-0.5" />
                        <span className="break-words">
                          <Link href={mapHref(person.id, person.primaryAddress.address)} className="hover:underline" title="Show on map">
                            {person.primaryAddress.address}
                          </Link>
                          {person.primaryAddress.outdated && <OutdatedBadge />}
                        </span>
                      </div>
                    )}
                    {!person.email && !person.phone && !person.primaryAddress && !person.birthday && (
                      <span className="text-muted-foreground italic">No details set</span>
                    )}

                    {person.additionalEmails && person.additionalEmails.length > 0 && (
                      <div className="border-t pt-2 mt-2 space-y-1">
                        <span className="font-semibold text-[9px] text-muted-foreground uppercase tracking-wider block">Additional Emails</span>
                        {person.additionalEmails.map((e, idx) => (
                          <div key={idx} className="flex items-center gap-2 truncate">
                            <Mail className="h-3 w-3 text-muted-foreground shrink-0" />
                            <a href={`mailto:${e}`} className="hover:underline truncate">{e}</a>
                          </div>
                        ))}
                      </div>
                    )}

                    {person.additionalPhones && person.additionalPhones.length > 0 && (
                      <div className="border-t pt-2 mt-2 space-y-1">
                        <span className="font-semibold text-[9px] text-muted-foreground uppercase tracking-wider block">Additional Phones</span>
                        {person.additionalPhones.map((p, idx) => (
                          <div key={idx} className="flex items-center gap-2">
                            <Phone className="h-3 w-3 text-muted-foreground shrink-0" />
                            <a href={getTruePeopleSearchUrl(p)} target="_blank" rel="noopener noreferrer" className="hover:underline text-[11px]">
                              {formatPhoneNumberForDisplay(p)}
                            </a>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="border-t pt-3 space-y-2">
                    <span className="font-semibold text-[10px] text-muted-foreground uppercase tracking-wider block">Social Accounts</span>
                    <PersonSocialAccountsChips
                      personId={person.id}
                      socialAccountUuids={person.socialAccountUuids || []}
                      initialAccounts={person.socialAccounts}
                      onUpdate={() => {
                        queryClient.invalidateQueries({
                          queryKey: queryKeys.people.detail(person.id),
                        });
                      }}
                    />
                    <div className="pt-1">
                      <Button variant="outline" size="sm" className="w-full text-xs h-8" onClick={() => setIsAddSocialAccountOpen(true)}>
                        <Plus className="h-3.5 w-3.5 mr-1" />
                        Add Social Account
                      </Button>
                    </div>
                  </div>

                  <div className="border-t pt-3">
                    <span className="font-semibold text-[9px] text-muted-foreground uppercase tracking-wider block mb-1.5">Tags</span>
                    <PersonTagsChips personId={person.id} tags={person.tags || []} />
                  </div>

                  <div className="border-t pt-3 empty:hidden">
                    <AiBackendNotes kind="people" id={person.id} />
                  </div>
                </Card>

                {/* Political Leaning */}
                <PoliticalLeaningCard person={person} />
              </div>
            </div>
          </TabsContent>

          <TabsContent value="flow" className="mt-0 flex-1 min-h-0">
            <PersonFlowTab
              personId={person.id}
              onAddNote={() => setIsAddNoteOpen(true)}
              onAddInteraction={() => setIsAddInteractionOpen(true)}
              onSelectNote={() => {}}
              onSelectInteraction={() => {}}
            />
          </TabsContent>

          <TabsContent value="relationships" className="mt-0 flex-1 min-h-0 overflow-y-auto">
            <RelationshipsTab
              relationships={person.relationships}
              personId={person.id}
              personName={formatPersonName(person)}
              onAddRelationship={() => setIsAddRelationshipOpen(true)}
            />
          </TabsContent>

          <TabsContent value="tree" className="mt-0 flex-1 min-h-0">
            <Suspense fallback={<Skeleton className="w-full h-[400px]" />}>
              <FamilyTreeTab
                personId={person.id}
                personName={formatPersonName(person)}
              />
            </Suspense>
          </TabsContent>

          <TabsContent value="groups" className="mt-0 flex-1 min-h-0 overflow-y-auto">
            <PersonGroupsTab
              personId={person.id}
              personGroups={person.groups}
            />
          </TabsContent>

          <TabsContent value="messages" className="mt-0 flex-1 min-h-0">
            <MessagesTab personId={person.id} />
          </TabsContent>

          <TabsContent value="education-career" className="mt-0 flex-1 min-h-0 p-3 md:p-6 overflow-y-auto">
            <div className="max-w-3xl space-y-6">
              <div className="flex justify-end">
                <Button
                  variant="outline"
                  onClick={() => setIsEditAdditionalOpen(true)}
                  data-testid="button-edit-additional-info"
                  className="flex items-center gap-1"
                >
                  <Edit className="h-4 w-4" />
                  Edit Education & Career
                </Button>
              </div>
              
              {/* Education Section */}
              <div className="space-y-4">
                <h3 className="text-lg font-semibold flex items-center gap-2 border-b pb-2 text-foreground/80">
                  <GraduationCap className="h-5 w-5 text-primary" />
                  Education
                </h3>
                
                {/* High School */}
                {person.schooling?.highSchool && (
                  <div className="flex flex-col gap-1 pl-7">
                    <span className="text-sm font-semibold text-muted-foreground uppercase tracking-wider text-[10px]">High School</span>
                    <span className="text-sm font-medium" data-testid="highschool-value">{person.schooling.highSchool}</span>
                  </div>
                )}

                {/* Colleges */}
                {person.schooling?.colleges && person.schooling.colleges.length > 0 ? (
                  <div className="space-y-3 pl-7">
                    <span className="text-sm font-semibold text-muted-foreground uppercase tracking-wider text-[10px] block">Colleges & Degrees</span>
                    <div className="grid gap-3">
                      {person.schooling.colleges.map((col: any, idx: number) => (
                        <div key={idx} className="border-l-2 border-primary/20 pl-3 py-0.5" data-testid="college-item">
                          <div className="font-semibold text-sm">{col.name}</div>
                          <div className="text-sm text-muted-foreground">{col.degree}</div>
                          {(col.startDate || col.endDate) && (
                            <div className="text-xs text-muted-foreground/80 mt-0.5">
                              {col.startDate || "—"} - {col.endDate || "—"}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {/* Additional Schooling */}
                {person.schooling?.additionalSchooling && person.schooling.additionalSchooling.length > 0 ? (
                  <div className="space-y-3 pl-7">
                    <span className="text-sm font-semibold text-muted-foreground uppercase tracking-wider text-[10px] block">Additional Schooling</span>
                    <div className="grid gap-3">
                      {person.schooling.additionalSchooling.map((sch: any, idx: number) => (
                        <div key={idx} className="border-l-2 border-primary/20 pl-3 py-0.5" data-testid="additional-schooling-item">
                          <div className="font-semibold text-sm">{sch.name}</div>
                          {sch.course && <div className="text-sm text-muted-foreground">{sch.course}</div>}
                          {(sch.startDate || sch.endDate) && (
                            <div className="text-xs text-muted-foreground/80 mt-0.5">
                              {sch.startDate || "—"} - {sch.endDate || "—"}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {/* Empty State Education */}
                {!person.schooling?.highSchool && 
                 (!person.schooling?.colleges || person.schooling.colleges.length === 0) && 
                 (!person.schooling?.additionalSchooling || person.schooling.additionalSchooling.length === 0) && (
                  <div className="text-sm text-muted-foreground italic pl-7">No educational details recorded.</div>
                )}
              </div>

              {/* Career / Jobs Section */}
              <div className="space-y-4">
                <h3 className="text-lg font-semibold flex items-center gap-2 border-b pb-2 text-foreground/80">
                  <Briefcase className="h-5 w-5 text-primary" />
                  Career & Employment
                </h3>

                {person.jobs && person.jobs.length > 0 ? (
                  <div className="space-y-4 pl-7">
                    {person.jobs.map((job: any, idx: number) => (
                      <div key={idx} className="border-l-2 border-primary/20 pl-3 py-0.5" data-testid="job-item">
                        <div className="font-semibold text-sm">{job.company}</div>
                        <div className="text-sm text-muted-foreground">{job.position}</div>
                        {(job.startDate || job.endDate) && (
                          <div className="text-xs text-muted-foreground/80 mt-0.5">
                            {job.startDate || "—"} - {job.endDate || "—"}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-sm text-muted-foreground italic pl-7">No employment history recorded.</div>
                )}
              </div>

            </div>
          </TabsContent>

          <TabsContent value="location" className="mt-0 flex-1 min-h-0 p-3 md:p-6 overflow-y-auto">
            <PersonAddresses personId={person.id} />
          </TabsContent>

          <TabsContent value="truedb" className="mt-0 flex-1 min-h-0 overflow-y-auto">
            <TrueDbTab person={person} />
          </TabsContent>

          <TabsContent value="insights" className="mt-0 flex-1 min-h-0 overflow-y-auto">
            <InsightsTab personId={person.id} />
          </TabsContent>

          <TabsContent value="photos" className="mt-0 flex-1 min-h-0 overflow-y-auto">
            <PersonPhotosTab personId={person.id} />
          </TabsContent>
          </Suspense>
        </div>
      </Tabs>

      <Suspense fallback={null}>
        {isAddNoteOpen && (
          <AddNoteDialog
            open={isAddNoteOpen}
            onOpenChange={setIsAddNoteOpen}
            personId={person.id}
          />
        )}
        {isAddInteractionOpen && (
          <InteractionDialog
            open={isAddInteractionOpen}
            onOpenChange={setIsAddInteractionOpen}
            personId={person.id}
          />
        )}
        {isAddRelationshipOpen && (
          <RelationshipDialog
            open={isAddRelationshipOpen}
            onOpenChange={setIsAddRelationshipOpen}
            personId={person.id}
            existingRelationships={person.relationships}
          />
        )}
        {isEditPersonOpen && (
          <PersonDialog
            open={isEditPersonOpen}
            onOpenChange={setIsEditPersonOpen}
            person={person}
            onDelete={() => navigate("/people")}
          />
        )}
        {isChooseImageOpen && (
          <ChoosePersonImageDialog
            person={person}
            open={isChooseImageOpen}
            onOpenChange={setIsChooseImageOpen}
          />
        )}
        {isEditAdditionalOpen && (
          <AdditionalInfoDialog
            open={isEditAdditionalOpen}
            onOpenChange={setIsEditAdditionalOpen}
            person={person}
          />
        )}
        {isAddSocialAccountOpen && (
          <SocialAccountDialog
            open={isAddSocialAccountOpen}
            onOpenChange={setIsAddSocialAccountOpen}
            onAccountCreated={(account) => {
              if (account?.id && person?.id) {
                linkSocialAccountMutation.mutate({
                  personId: person.id,
                  newAccountId: account.id,
                  existingUuids: person.socialAccountUuids || [],
                });
              }
            }}
          />
        )}
        {referenceProbe && <ReferenceMatchesDialog probe={referenceProbe} onClose={() => setReferenceProbe(null)} />}
      </Suspense>
      <input
        ref={photoFileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        data-testid="input-add-photo"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) addPhotoMutation.mutate(file);
          e.target.value = "";
        }}
      />

      {/* Account Info Dialog */}
      <Dialog open={isAccountInfoOpen} onOpenChange={setIsAccountInfoOpen}>
        <DialogContent className="max-w-sm" data-testid="dialog-account-info">
          <DialogHeader>
            <DialogTitle>Account Info</DialogTitle>
            <DialogDescription>
              Technical metadata for {formatPersonName(person)}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 pt-1">
            <div className="space-y-3 text-sm">
              <div className="flex justify-between gap-4">
                <span className="text-muted-foreground shrink-0">Created</span>
                <span className="text-right font-medium" data-testid="info-created-at">
                  {person?.createdAt ? new Date(person.createdAt).toLocaleString() : "—"}
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-muted-foreground shrink-0">ID</span>
                <span className="text-right font-medium font-mono text-xs" data-testid="info-person-id">
                  {person?.id || "—"}
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-muted-foreground shrink-0">ELO Score</span>
                <span className="text-right font-medium" data-testid="info-elo-score">
                  {person?.eloScore ?? "—"}
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-muted-foreground shrink-0">ELO Ranking</span>
                <Badge
                  variant={person?.eloRankable === 1 ? "default" : "destructive"}
                  className={person?.eloRankable === 1 ? "bg-green-600 hover:bg-green-700" : ""}
                  data-testid="info-elo-rankable"
                >
                  {person?.eloRankable === 1 ? "Rankable" : "Not Rankable"}
                </Badge>
              </div>
              <div className="flex justify-between items-center gap-4">
                <span className="text-muted-foreground shrink-0">Low value</span>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-6 text-xs"
                  disabled={lowValueMutation.isPending}
                  onClick={() => lowValueMutation.mutate(person?.isLowValue === 1 ? 0 : 1)}
                  data-testid="button-toggle-low-value"
                >
                  {person?.isLowValue === 1 ? "Yes · promote" : "No · mark low value"}
                </Button>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-muted-foreground shrink-0">Sex</span>
                <Badge
                  variant="secondary"
                  data-testid="info-sex"
                >
                  {person?.sex ? person.sex.charAt(0).toUpperCase() + person.sex.slice(1) : "Unknown"}
                </Badge>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
