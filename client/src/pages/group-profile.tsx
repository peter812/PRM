import { useQuery } from "@tanstack/react-query";
import { useParams, useLocation } from "wouter";
import { ArrowLeft, Edit, Network } from "lucide-react";
import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { Group, Person, Interaction, SubGroup } from "@shared/schema";
import { GroupDialog } from "@/components/group-dialog";
import { MembersTab } from "@/components/members-tab";
import { SubGroupsTab } from "@/components/subgroups-tab";
import { InteractionsTab } from "@/components/interactions-tab";
import { InteractionDialog } from "@/components/interaction-dialog";
import { CrowdTab } from "@/components/crowd-tab";
import { GroupSocialAccountsTab } from "@/components/group-social-accounts-tab";
import { getInitials } from "@/lib/utils";

type GroupWithMembers = Group & {
  memberDetails: Person[];
  interactions?: Interaction[];
  subGroups?: SubGroup[];
  socialAccountCount?: number;
  socialAccounts?: any[];
};

export default function GroupProfile() {
  const params = useParams<{ id?: string; groupId?: string; subGroupId?: string }>();
  const groupId = params.id || params.groupId;
  const subGroupId = params.subGroupId;
  const [location, navigate] = useLocation();

  const searchParams = new URLSearchParams(window.location.search);
  const defaultTabFromUrl = searchParams.get("tab");

  const [activeTab, setActiveTab] = useState(() => (
    subGroupId ? "subgroups" : (defaultTabFromUrl || "members")
  ));

  const [isEditGroupOpen, setIsEditGroupOpen] = useState(false);
  const [isAddInteractionOpen, setIsAddInteractionOpen] = useState(false);

  const { data: group, isLoading, isError, error } = useQuery<GroupWithMembers>({
    queryKey: ["/api/groups", groupId],
    enabled: !!groupId,
  });

  const { data: groupAccounts = [] } = useQuery<any[]>({
    queryKey: ["/api/groups", groupId, "social-accounts"],
    enabled: !!groupId,
  });

  useEffect(() => {
    if (subGroupId) {
      setActiveTab("subgroups");
    } else if (defaultTabFromUrl) {
      setActiveTab(defaultTabFromUrl);
    } else if (
      group &&
      (!group.members || group.members.length === 0) &&
      (group.socialAccountCount ? group.socialAccountCount > 0 : groupAccounts.length > 0)
    ) {
      setActiveTab("social");
    }
  }, [subGroupId, defaultTabFromUrl, group, groupAccounts.length]);

  if (isLoading) {
    return (
      <div className="flex flex-col h-full">
        <div className="border-b px-3 py-3 md:px-6 md:py-4">
          <Skeleton className="h-8 w-32 mb-6" />
          <div className="flex items-start gap-6">
            <Skeleton className="w-24 h-24 rounded-full" />
            <div className="flex-1 space-y-3">
              <Skeleton className="h-8 w-1/3" />
              <Skeleton className="h-4 w-1/4" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (isError) {
    return (
      <div className="flex flex-col items-center justify-center h-full py-16 px-6 text-center">
        <div className="w-16 h-16 rounded-full bg-destructive/10 flex items-center justify-center mb-4">
          <ArrowLeft className="h-8 w-8 text-destructive" />
        </div>
        <h2 className="text-2xl font-semibold mb-2">Failed to load group</h2>
        <p className="text-muted-foreground mb-6">
          {error?.message || "An error occurred while fetching this group"}
        </p>
        <Button onClick={() => navigate("/groups")} data-testid="button-back-to-list-error">
          <ArrowLeft className="h-4 w-4" />
          Back to Groups
        </Button>
      </div>
    );
  }

  if (!group) {
    return (
      <div className="flex flex-col items-center justify-center h-full py-16 px-6 text-center">
        <h2 className="text-2xl font-semibold mb-2">Group not found</h2>
        <p className="text-muted-foreground mb-6">
          The group you're looking for doesn't exist.
        </p>
        <Button onClick={() => navigate("/groups")} data-testid="button-back-to-list">
          <ArrowLeft className="h-4 w-4" />
          Back to Groups
        </Button>
      </div>
    );
  }

  const socialCount = group.socialAccountCount ?? groupAccounts.length ?? 0;
  const personCount = group.members?.length || 0;
  const totalCount = personCount + socialCount;

  return (
    <div className="flex flex-col h-full">
      <div className="border-b px-3 py-4 md:px-6 md:py-6">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => navigate("/groups")}
          className="mb-6"
          data-testid="button-back"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </Button>

        <div className="flex items-start gap-6">
          <Avatar
            className="w-24 h-24"
            style={{ borderColor: group.color, borderWidth: "3px" }}
          >
            {group.imageUrl && <AvatarImage src={group.imageUrl} alt={group.name} />}
            <AvatarFallback
              style={{ backgroundColor: `${group.color}20` }}
              className="text-2xl"
            >
              {getInitials(group.name)}
            </AvatarFallback>
          </Avatar>

          <div className="flex-1">
            <div className="flex items-start justify-between gap-4 mb-3">
              <div>
                <h1 className="text-3xl font-semibold mb-2" data-testid="text-group-name">
                  {group.name}
                </h1>
                <div className="flex items-center gap-3 text-lg text-muted-foreground">
                  <div className="flex items-center gap-2">
                    <div
                      className="w-4 h-4 rounded-full"
                      style={{ backgroundColor: group.color }}
                      data-testid="color-indicator"
                    />
                    <span data-testid="text-member-count" className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-semibold text-foreground">{totalCount} members</span>
                      {personCount > 0 && socialCount > 0 && (
                        <span className="text-sm text-muted-foreground">
                          ({personCount} {personCount === 1 ? "person" : "people"}, {socialCount} social {socialCount === 1 ? "account" : "accounts"})
                        </span>
                      )}
                      {personCount === 0 && socialCount > 0 && (
                        <span className="text-sm text-muted-foreground">
                          ({socialCount} social {socialCount === 1 ? "account" : "accounts"})
                        </span>
                      )}
                    </span>
                  </div>
                </div>
              </div>
              <Button
                variant="outline"
                onClick={() => navigate(`/social-graph-3d?view=person&highlightGroup=${group.id}`)}
                data-testid="button-view-in-graph"
              >
                <Network className="h-4 w-4" />
                View in Graph
              </Button>
              <Button
                variant="outline"
                onClick={() => setIsEditGroupOpen(true)}
                data-testid="button-edit-group"
              >
                <Edit className="h-4 w-4" />
                Edit
              </Button>
            </div>

            {group.type && group.type.length > 0 && (
              <div className="flex flex-wrap gap-2 mt-4">
                {group.type.map((type, idx) => (
                  <Badge key={idx} variant="secondary">
                    {type}
                  </Badge>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <Tabs
        value={activeTab}
        onValueChange={(tab) => {
          setActiveTab(tab);
          if (tab !== "subgroups" && subGroupId) {
            navigate(`/group/${groupId}`);
          }
        }}
        className="flex-1 flex flex-col overflow-hidden"
      >
        <div className="border-b px-3 md:px-6">
          <TabsList className="h-12 bg-transparent p-0">
            <TabsTrigger
              value="members"
              className="data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
              data-testid="tab-members"
            >
              Members
              {personCount > 0 && (
                <span className="ml-1.5 text-xs text-muted-foreground">
                  ({personCount})
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger
              value="subgroups"
              className="data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
              data-testid="tab-subgroups"
            >
              Sub Groups
              {group.subGroups && group.subGroups.length > 0 && (
                <span className="ml-1.5 text-xs text-muted-foreground">
                  ({group.subGroups.length})
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger
              value="interactions"
              className="data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
              data-testid="tab-interactions"
            >
              Interactions
            </TabsTrigger>
            <TabsTrigger
              value="social"
              className="data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
              data-testid="tab-social-accounts"
            >
              Social Accounts
              {socialCount > 0 && (
                <span className="ml-1.5 text-xs text-muted-foreground">
                  ({socialCount})
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger
              value="crowd"
              className="data-[state=active]:border-b-2 data-[state=active]:border-primary rounded-none"
              data-testid="tab-crowd"
            >
              Crowd
            </TabsTrigger>
          </TabsList>
        </div>

        <div className="flex-1 overflow-auto">
          <TabsContent value="members" className="mt-0 h-full">
            <MembersTab
              members={group.memberDetails || []}
              groupId={group.id}
              subGroups={group.subGroups || []}
            />
          </TabsContent>
          <TabsContent value="subgroups" className="mt-0 h-full">
            <SubGroupsTab
              groupId={group.id}
              subGroups={group.subGroups || []}
              parentGroupMembers={group.memberDetails || []}
              parentGroupMemberIds={group.members || []}
              selectedSubGroupId={subGroupId || null}
              onSelectSubGroup={(sgId) => {
                navigate(sgId ? `/group/${group.id}/subgroup/${sgId}` : `/group/${group.id}`);
              }}
            />
          </TabsContent>
          <TabsContent value="interactions" className="mt-0 h-full">
            <InteractionsTab
              interactions={group.interactions || []}
              groupId={group.id}
              onAddInteraction={() => setIsAddInteractionOpen(true)}
            />
          </TabsContent>
          <TabsContent value="social" className="mt-0 h-full">
            <GroupSocialAccountsTab groupId={group.id} />
          </TabsContent>
          <TabsContent value="crowd" className="mt-0 h-full">
            <CrowdTab
              groupId={group.id}
              centerAccountId={group.centerAccountId || null}
              crowdLastCalculatedAt={group.crowdLastCalculatedAt ? new Date(group.crowdLastCalculatedAt).toISOString() : null}
              crowdMode={group.crowdMode || "social_accounts"}
              crowdFollowThreshold={group.crowdFollowThreshold ?? 5}
              onNavigateToSocialTab={() => setActiveTab("social")}
            />
          </TabsContent>
        </div>
      </Tabs>

      <GroupDialog
        open={isEditGroupOpen}
        onOpenChange={setIsEditGroupOpen}
        group={group}
      />

      <InteractionDialog
        open={isAddInteractionOpen}
        onOpenChange={setIsAddInteractionOpen}
        personId=""
      />
    </div>
  );
}
