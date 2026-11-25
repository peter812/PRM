// Owned by sub-plan 24. Replace this stub.
export interface BanAccountDialogProps {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  target:
    | { localAccountId: string }
    | { centrifugeId: string; typeSlug: string; platformUserId: string | null; username: string | null };
  onBanned?: () => void;
}

export function BanAccountDialog(_props: BanAccountDialogProps) {
  return null;
}
