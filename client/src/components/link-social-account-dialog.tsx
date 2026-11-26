import { useState, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { EntityPickerDialog } from "@/components/entity-picker-dialog";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { getInitials } from "@/lib/utils";
import type { SocialAccountWithCurrentProfile } from "@shared/schema";

interface LinkSocialAccountDialogProps {
  open: boolean;
  onOpenChange: (open: boolean, updated?: boolean) => void;
  personId: string;
  linkedAccountIds: string[];
}

export function LinkSocialAccountDialog({
  open,
  onOpenChange,
  personId,
  linkedAccountIds,
}: LinkSocialAccountDialogProps) {
  const { toast } = useToast();
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>(linkedAccountIds);

  useEffect(() => {
    if (open) {
      setSelectedIds(linkedAccountIds);
    }
  }, [open, linkedAccountIds]);

  const trimmedQuery = searchQuery.trim();

  const { data: searchResults = [], isFetching: isSearching } = useQuery<SocialAccountWithCurrentProfile[]>({
    queryKey: ["/api/social-accounts", { search: searchQuery }],
    queryFn: async () => {
      const params = new URLSearchParams();
      params.set("search", searchQuery);
      const res = await fetch(`/api/social-accounts?${params.toString()}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to search accounts");
      return res.json();
    },
    enabled: open && trimmedQuery.length >= 3,
  });

  const { data: linkedAccounts = [] } = useQuery<SocialAccountWithCurrentProfile[]>({
    queryKey: ["/api/social-accounts/by-ids", linkedAccountIds],
    queryFn: async () => {
      const res = await apiRequest("POST", "/api/social-accounts/by-ids", { ids: linkedAccountIds });
      return res.json();
    },
    enabled: open && linkedAccountIds.length > 0,
  });

  const displayAccounts = trimmedQuery.length >= 3 ? searchResults : linkedAccounts;

  const linkMutation = useMutation({
    mutationFn: async (accountIds: string[]) => {
      return await apiRequest("PATCH", `/api/people/${personId}`, {
        socialAccountUuids: accountIds,
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/people", personId] });
      queryClient.invalidateQueries({ queryKey: ["/api/people"] });
      queryClient.invalidateQueries({ queryKey: ["/api/social-accounts/by-ids"] });
      toast({
        title: "Success",
        description: "Social accounts linked successfully",
      });
      onOpenChange(false, true);
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to link social accounts",
        variant: "destructive",
      });
    },
  });

  const handleClose = () => {
    setSearchQuery("");
    setSelectedIds(linkedAccountIds);
    onOpenChange(false);
  };

  const handleToggle = (accountId: string) => {
    setSelectedIds((prev) =>
      prev.includes(accountId)
        ? prev.filter((id) => id !== accountId)
        : [...prev, accountId]
    );
  };

  const handleSave = () => {
    linkMutation.mutate(selectedIds);
  };

  const needsMoreChars = trimmedQuery.length > 0 && trimmedQuery.length < 3;
  const isEmpty = !isSearching && (needsMoreChars || displayAccounts.length === 0);
  const emptyMessage = needsMoreChars
    ? `Type ${3 - trimmedQuery.length} more character${3 - trimmedQuery.length > 1 ? "s" : ""} to search...`
    : trimmedQuery.length === 0
      ? "Type to search for accounts"
      : "No accounts found";

  return (
    <EntityPickerDialog
      open={open}
      onOpenChange={(isOpen) => {
        if (!isOpen) {
          handleClose();
        }
      }}
      title="Link Accounts"
      description="Search for social accounts to link"
      searchValue={searchQuery}
      onSearchChange={setSearchQuery}
      searchPlaceholder="Type 3+ characters to search..."
      isLoading={isSearching}
      isEmpty={isEmpty}
      emptyMessage={emptyMessage}
      maxWidthClassName="w-[95vw] max-w-sm md:max-w-lg"
      footer={
        <>
          <Button
            variant="outline"
            onClick={handleClose}
            data-testid="button-cancel"
            className="w-full md:w-auto text-xs md:text-sm"
          >
            Cancel
          </Button>
          <Button
            onClick={handleSave}
            disabled={linkMutation.isPending}
            data-testid="button-save-links"
            className="w-full md:w-auto text-xs md:text-sm"
          >
            {linkMutation.isPending ? "Saving..." : "Save"}
          </Button>
        </>
      }
    >
      <div className="space-y-1 md:space-y-2">
        {displayAccounts.map((account) => {
          const isSelected = selectedIds.includes(account.id);
          return (
            <Card
              key={account.id}
              className="p-1.5 md:p-3 cursor-pointer transition-all flex-shrink-0"
              onClick={() => handleToggle(account.id)}
              data-testid={`card-social-account-option-${account.id}`}
            >
              <div className="flex items-center gap-1.5 md:gap-3">
                <Avatar className="h-6 w-6 md:h-8 md:w-8 flex-shrink-0">
                  {account.currentProfile?.imageUrl && (
                    <AvatarImage src={account.currentProfile?.imageUrl} alt={account.username} />
                  )}
                  <AvatarFallback className="text-[0.5rem] md:text-xs">
                    {getInitials(account.username)}
                  </AvatarFallback>
                </Avatar>
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-[0.65rem] md:text-sm truncate" data-testid={`text-username-option-${account.id}`}>
                    @{account.username}
                  </p>
                  <p className="text-[0.6rem] md:text-xs text-muted-foreground truncate" data-testid={`text-url-option-${account.id}`}>
                    {account.currentProfile?.accountUrl}
                  </p>
                </div>
                <div
                  className={`h-4 w-4 md:h-5 md:w-5 rounded border flex-shrink-0 flex items-center justify-center transition-all ${
                    isSelected
                      ? "bg-primary border-primary"
                      : "border-muted-foreground"
                  }`}
                  data-testid={`checkbox-${account.id}`}
                >
                  {isSelected && (
                    <Check className="h-2.5 w-2.5 md:h-3 md:w-3 text-primary-foreground" />
                  )}
                </div>
              </div>
            </Card>
          );
        })}
      </div>
    </EntityPickerDialog>
  );
}
