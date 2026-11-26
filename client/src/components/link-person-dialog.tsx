import { formatPersonName, personInitials, personSearchText } from "@shared/person-name";
import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Check, Link2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { EntityPickerDialog } from "@/components/entity-picker-dialog";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import type { Person } from "@shared/schema";

interface LinkPersonDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  socialAccountId: string;
  currentPersonId?: string | null;
}

export function LinkPersonDialog({
  open,
  onOpenChange,
  socialAccountId,
  currentPersonId,
}: LinkPersonDialogProps) {
  const { toast } = useToast();
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedPersonId, setSelectedPersonId] = useState<string | null>(currentPersonId || null);

  const { data: people = [], isLoading } = useQuery<Person[]>({
    queryKey: ["/api/people"],
    enabled: open,
  });

  const filteredPeople = people.filter((p) => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    const fullName = personSearchText(p).toLowerCase();
    const email = (p.email || "").toLowerCase();
    const company = (p.company || "").toLowerCase();
    const title = (p.title || "").toLowerCase();
    return fullName.includes(q) || email.includes(q) || company.includes(q) || title.includes(q);
  });

  const linkMutation = useMutation({
    mutationFn: async (personId: string) => {
      const targetPerson = people.find((p) => p.id === personId);
      const existingUuids = targetPerson?.socialAccountUuids || [];

      // 1. Update social account owner
      await apiRequest("PATCH", `/api/social-accounts/${socialAccountId}`, {
        ownerUuid: personId,
      });

      // 2. Add social account to new owner's socialAccountUuids
      await apiRequest("PATCH", `/api/people/${personId}`, {
        socialAccountUuids: Array.from(new Set([...existingUuids, socialAccountId])),
      });

      // 3. If previous owner was different, remove social account from previous owner
      if (currentPersonId && currentPersonId !== personId) {
        const prevPerson = people.find((p) => p.id === currentPersonId);
        if (prevPerson) {
          const prevUuids = (prevPerson.socialAccountUuids || []).filter((id) => id !== socialAccountId);
          await apiRequest("PATCH", `/api/people/${currentPersonId}`, {
            socialAccountUuids: prevUuids,
          });
        }
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/social-accounts", socialAccountId] });
      queryClient.invalidateQueries({ queryKey: ["/api/social-accounts"], exact: false });
      queryClient.invalidateQueries({ queryKey: ["/api/people"] });
      toast({
        title: "Success",
        description: "Person linked to account successfully",
      });
      onOpenChange(false);
    },
    onError: () => {
      toast({
        title: "Error",
        description: "Failed to link person to account",
        variant: "destructive",
      });
    },
  });

  const handleClose = () => {
    setSearchQuery("");
    setSelectedPersonId(currentPersonId || null);
    onOpenChange(false);
  };

  const handleSave = () => {
    if (selectedPersonId) {
      linkMutation.mutate(selectedPersonId);
    }
  };

  return (
    <EntityPickerDialog
      open={open}
      onOpenChange={(isOpen) => {
        if (!isOpen) {
          handleClose();
        }
      }}
      title={
        <span className="flex items-center gap-2">
          <Link2 className="h-5 w-5 text-primary" />
          Link Person to Account
        </span>
      }
      description="Select an existing person to link as the owner of this social account."
      searchValue={searchQuery}
      onSearchChange={setSearchQuery}
      searchPlaceholder="Search people by name, title, or company..."
      isLoading={isLoading}
      isEmpty={filteredPeople.length === 0}
      emptyMessage="No people found"
      maxWidthClassName="w-[95vw] max-w-sm md:max-w-md"
      footer={
        <>
          <Button
            variant="outline"
            size="sm"
            onClick={handleClose}
            data-testid="button-cancel-link-person"
          >
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={handleSave}
            disabled={!selectedPersonId || selectedPersonId === currentPersonId || linkMutation.isPending}
            data-testid="button-confirm-link-person"
          >
            {linkMutation.isPending ? "Linking..." : "Link Person"}
          </Button>
        </>
      }
    >
      <div className="space-y-1.5 pr-1">
        {filteredPeople.map((person) => {
          const isSelected = selectedPersonId === person.id;
          const isCurrent = currentPersonId === person.id;

          return (
            <Card
              key={person.id}
              className={`p-2.5 cursor-pointer transition-all border ${
                isSelected
                  ? "border-primary bg-primary/5"
                  : "hover:bg-muted/50"
              }`}
              onClick={() => setSelectedPersonId(person.id)}
              data-testid={`card-person-option-${person.id}`}
            >
              <div className="flex items-center gap-3">
                <Avatar className="h-8 w-8 flex-shrink-0">
                  {person.imageUrl && (
                    <AvatarImage src={person.imageUrl} alt={formatPersonName(person)} />
                  )}
                  <AvatarFallback className="text-xs">
                    {personInitials(person)}
                  </AvatarFallback>
                </Avatar>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <p className="font-medium text-xs md:text-sm truncate">
                      {formatPersonName(person)}
                    </p>
                    {isCurrent && (
                      <span className="text-[10px] bg-muted px-1.5 py-0.5 rounded text-muted-foreground">
                        Current
                      </span>
                    )}
                  </div>
                  {(person.title || person.company) && (
                    <p className="text-[11px] text-muted-foreground truncate">
                      {person.title} {person.title && person.company && "•"} {person.company}
                    </p>
                  )}
                </div>
                <div
                  className={`h-4 w-4 rounded-full border flex-shrink-0 flex items-center justify-center transition-all ${
                    isSelected
                      ? "bg-primary border-primary"
                      : "border-muted-foreground/50"
                  }`}
                >
                  {isSelected && (
                    <Check className="h-2.5 w-2.5 text-primary-foreground" />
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
