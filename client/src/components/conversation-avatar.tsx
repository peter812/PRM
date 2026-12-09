// Who a conversation is "with" from the viewed profile's side, and the avatar that shows it.
import { Users } from "lucide-react";
import { formatPersonName } from "@shared/person-name";
import { withImageSize } from "@shared/image-size";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";

function participantName(p: any): string | null {
  if (p.person) return formatPersonName(p.person);
  if (p.socialAccount) return p.socialAccount.username;
  return null;
}

/**
 * The people across the line from the subject. `isSubject` marks the viewed profile's own
 * participant rows. In perspective mode (someone else's profile) a row with no person/account is
 * the PRM owner, a real counterpart; otherwise it is the owner themself and left out.
 */
export function conversationCounterparts(conv: any, isSubject: (p: any) => boolean, perspective: boolean) {
  const others = (conv.participants || []).filter(
    (p: any) => !isSubject(p) && (perspective || p.personId != null || p.socialAccountId != null),
  );
  const names = Array.from(
    new Set<string>(others.map((p: any) => participantName(p) ?? conv.metadata?.ownerName ?? "You")),
  );
  // Matched people come first. An SMS thread's numbers with no person yet have no participant
  // row (its title lists every number while any is unmatched), so they're counted on.
  const addresses: string[] = conv.metadata?.addresses ?? [];
  const unmatched = !perspective && conv.channelType === "phone" ? addresses.length - others.length : 0;
  const name =
    (names.length > 0 && unmatched > 0 ? `${names.join(", ")} + ${unmatched} more` : names.join(", ")) ||
    conv.title ||
    (perspective ? conv.metadata?.ownerName || "You" : "Conversation");
  const isGroup = Boolean(conv.metadata?.isGroup) || others.length > 1 || addresses.length > 1;
  // Unmatched SMS numbers have no participant row, so count addresses (+ the phone's owner) too.
  const memberCount = Math.max((conv.participants || []).length, addresses.length + 1);
  return { counterparts: others, name, isGroup, memberCount };
}

export function ConversationAvatar({
  conv,
  isSubject,
  perspective,
  className,
}: {
  conv: any;
  isSubject: (p: any) => boolean;
  perspective: boolean;
  className?: string;
}) {
  const { counterparts, name, isGroup, memberCount } = conversationCounterparts(conv, isSubject, perspective);

  if (isGroup) {
    return (
      <div
        className={cn(
          "h-12 w-12 shrink-0 rounded-full bg-gradient-to-br from-primary/25 to-primary/5 text-primary flex flex-col items-center justify-center leading-none",
          className,
        )}
        title={`${memberCount} people`}
      >
        <Users className="h-3.5 w-3.5 mb-0.5" />
        <span className="text-[11px] font-semibold">{memberCount}</span>
      </div>
    );
  }

  const other = counterparts[0];
  const imageUrl = other?.person?.imageUrl || other?.socialAccount?.imageUrl;
  const initials = name
    .split(/\s+/)
    .map((w: string) => w[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();

  return (
    <Avatar className={cn("h-12 w-12 shrink-0", className)}>
      {imageUrl && <AvatarImage src={withImageSize(imageUrl, 128)} alt={name} className="object-cover" />}
      <AvatarFallback className="bg-muted text-foreground/70 text-sm font-semibold">{initials || "?"}</AvatarFallback>
    </Avatar>
  );
}
