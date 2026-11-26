import { useState } from "react";
import { formatPersonName, personInitials } from "@shared/person-name";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EntityPickerDialog } from "@/components/entity-picker-dialog";
import type { Person, SubGroup } from "@shared/schema";

export interface AddMembersDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  availablePeople: Person[];
  subGroups?: SubGroup[];
  onAddMembers: (memberIds: string[], subGroupIds: string[]) => void;
  isPending: boolean;
}

export function AddMembersDialog({
  open,
  onOpenChange,
  availablePeople,
  subGroups = [],
  onAddMembers,
  isPending,
}: AddMembersDialogProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [selectedSubGroupIds, setSelectedSubGroupIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState("");

  const resetState = () => {
    setSelectedIds([]);
    setSelectedSubGroupIds([]);
    setSearchQuery("");
  };

  const handleOpenChange = (isOpen: boolean) => {
    if (!isOpen) {
      resetState();
    }
    onOpenChange(isOpen);
  };

  const handleSubmit = () => {
    if (selectedIds.length > 0) {
      onAddMembers(selectedIds, selectedSubGroupIds);
      resetState();
    }
  };

  const toggleSelection = (personId: string) => {
    setSelectedIds((prev) =>
      prev.includes(personId) ? prev.filter((id) => id !== personId) : [...prev, personId],
    );
  };

  const filteredPeople = availablePeople.filter((person) => {
    const query = searchQuery.toLowerCase();
    return (
      person.firstName.toLowerCase().includes(query) ||
      person.lastName.toLowerCase().includes(query) ||
      person.email?.toLowerCase().includes(query) ||
      person.company?.toLowerCase().includes(query) ||
      person.tags?.some((tag) => tag.toLowerCase().includes(query))
    );
  });

  const emptyMessage =
    availablePeople.length === 0
      ? "All people are already members of this group"
      : `No people found matching "${searchQuery}"`;

  return (
    <EntityPickerDialog
      open={open}
      onOpenChange={handleOpenChange}
      title="Add Members"
      description={`Select people to add to this group (${selectedIds.length} selected)`}
      searchValue={searchQuery}
      onSearchChange={setSearchQuery}
      searchPlaceholder="Search people by name, company, email, or tags..."
      isEmpty={filteredPeople.length === 0}
      emptyMessage={emptyMessage}
      maxWidthClassName="max-w-lg"
      footer={
        <div className="w-full space-y-3">
          {subGroups.length > 0 && (
            <div className="space-y-2 pt-2 border-t text-left">
              <p className="text-xs font-medium text-muted-foreground">
                Assign to Subgroups (Optional)
              </p>
              <div className="flex flex-wrap gap-2">
                {subGroups.map((sg) => {
                  const isSelected = selectedSubGroupIds.includes(sg.id);
                  return (
                    <Badge
                      key={sg.id}
                      variant={isSelected ? "default" : "outline"}
                      className="cursor-pointer select-none py-1 px-2.5 text-xs flex items-center gap-1.5 transition-all"
                      onClick={() => {
                        setSelectedSubGroupIds((prev) =>
                          prev.includes(sg.id)
                            ? prev.filter((id) => id !== sg.id)
                            : [...prev, sg.id],
                        );
                      }}
                      data-testid={`badge-add-member-subgroup-${sg.id}`}
                    >
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: sg.color }}
                      />
                      <span>{sg.name}</span>
                    </Badge>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex gap-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              className="flex-1"
              data-testid="button-cancel"
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={handleSubmit}
              disabled={isPending || selectedIds.length === 0}
              className="flex-1"
              data-testid="button-add-selected"
            >
              {isPending
                ? "Adding..."
                : `Add ${selectedIds.length} Member${selectedIds.length !== 1 ? "s" : ""}`}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-2 border rounded-md p-3">
        {filteredPeople.map((person) => {
          const isSelected = selectedIds.includes(person.id);
          return (
            <div
              key={person.id}
              onClick={() => toggleSelection(person.id)}
              className={`flex items-center gap-3 p-2 rounded-md cursor-pointer hover-elevate ${
                isSelected ? "bg-primary/10" : ""
              }`}
              data-testid={`add-member-option-${person.id}`}
            >
              <Avatar className="w-8 h-8">
                {person.imageUrl && (
                  <AvatarImage src={person.imageUrl} alt={formatPersonName(person)} />
                )}
                <AvatarFallback className="text-xs">
                  {personInitials(person)}
                </AvatarFallback>
              </Avatar>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium">{formatPersonName(person)}</p>
                {person.company && (
                  <p className="text-xs text-muted-foreground truncate">{person.company}</p>
                )}
              </div>
              {isSelected && (
                <Badge variant="default" className="text-xs">
                  Selected
                </Badge>
              )}
            </div>
          );
        })}
      </div>
    </EntityPickerDialog>
  );
}
