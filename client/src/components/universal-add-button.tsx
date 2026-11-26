import { Plus, User, AtSign, Heart, BookOpen, MessageSquare, StickyNote, Image as ImageIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAddDialogs } from "@/components/add-dialog-context";

interface UniversalAddButtonProps {
  onAddPerson?: () => void;
  onAddSocialAccount?: () => void;
  onAddRelationship?: () => void;
  onAddDailyNote?: () => void;
  onAddInteraction?: () => void;
  onAddNote?: () => void;
  onAddPhoto?: () => void;
  /** Overrides for the trigger, e.g. the larger bottom-nav version. */
  className?: string;
  iconClassName?: string;
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
  testId?: string;
}

export function UniversalAddButton({
  onAddPerson,
  onAddSocialAccount,
  onAddRelationship,
  onAddDailyNote,
  onAddInteraction,
  onAddNote,
  onAddPhoto,
  className,
  iconClassName,
  side,
  align = "end",
  testId = "button-universal-add",
}: UniversalAddButtonProps) {
  const dialogs = useAddDialogs();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="default" size="icon" className={cn("h-8 w-8 rounded-full", className)} data-testid={testId} aria-label="Add">
          <Plus className={cn("h-4 w-4", iconClassName)} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side={side} align={align} data-testid="dropdown-universal-add">
        <DropdownMenuItem onClick={onAddPerson ?? dialogs.onAddPerson} data-testid="add-menu-person">
          <User className="h-4 w-4 mr-2" />
          Person
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onAddSocialAccount ?? dialogs.onAddSocialAccount} data-testid="add-menu-social-account">
          <AtSign className="h-4 w-4 mr-2" />
          Social Account
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onAddRelationship ?? dialogs.onAddRelationship} data-testid="add-menu-relationship">
          <Heart className="h-4 w-4 mr-2" />
          Relationship
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onAddDailyNote ?? dialogs.onAddDailyNote} data-testid="add-menu-daily-note">
          <BookOpen className="h-4 w-4 mr-2" />
          Daily Note
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onAddInteraction ?? dialogs.onAddInteraction} data-testid="add-menu-interaction">
          <MessageSquare className="h-4 w-4 mr-2" />
          Interaction
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onAddNote ?? dialogs.onAddNote} data-testid="add-menu-note">
          <StickyNote className="h-4 w-4 mr-2" />
          Note
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onAddPhoto ?? dialogs.onAddPhoto} data-testid="add-menu-photo">
          <ImageIcon className="h-4 w-4 mr-2" />
          Upload Photo
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
