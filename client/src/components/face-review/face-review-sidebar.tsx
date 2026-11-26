import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ChevronRight,
  SkipForward,
  MoreVertical,
  ScanFace,
  RefreshCw,
  Loader2,
  Ban,
  Users,
} from "lucide-react";
import { withImageSize } from "@shared/image-size";
import { cn, getInitials } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  FaceIdentifyChips,
  type FaceReviewFace,
} from "@/components/face-identify-chips";
import type { IdentityTarget } from "@/components/identity-search";
import type { ImageTask } from "@shared/schema";
import { contextLine, type FaceReviewItem, type Rescan } from "./types";

const RESCAN_LABEL: Record<string, string> = {
  pending: "Queued",
  in_progress: "Scanning…",
  completed: "Done",
  failed: "Failed",
  cancelled: "Failed",
};

/**
 * Follows one re-scan task (the global task SSE keeps ["/api/image-tasks", …] fresh), reports
 * its finish once, and shows its status chip while its photo is on screen.
 */
function RescanStatus({
  rescan,
  visible,
  onSettled,
}: {
  rescan: Rescan;
  visible: boolean;
  onSettled: (task: ImageTask) => void;
}) {
  const { data: task } = useQuery<ImageTask>({
    queryKey: ["/api/image-tasks", rescan.taskId],
    enabled: !rescan.settled,
  });
  const finished = task && ["completed", "failed", "cancelled"].includes(task.status);
  useEffect(() => {
    if (finished && !rescan.settled) onSettled(task);
  }, [finished]);

  if (!visible) return null;
  const status = rescan.settled ?? task?.status ?? "pending";
  const failed = status === "failed" || status === "cancelled";
  return (
    <Badge
      variant={failed ? "destructive" : "secondary"}
      className="shrink-0 gap-1"
      title={failed ? task?.result ?? undefined : undefined}
      data-testid="badge-rescan-status"
    >
      {status === "in_progress" && <Loader2 className="h-3 w-3 animate-spin" />}
      {RESCAN_LABEL[status] ?? status}
    </Badge>
  );
}

export interface FaceReviewSidebarProps {
  item: FaceReviewItem;
  actionableFaces: FaceReviewFace[];
  placedIds: Set<unknown>;
  focusedFace: string | null;
  dismissedFilter: boolean;
  profileAccountPlaced: boolean;
  canGoNext: boolean;
  isFetchingNextPage: boolean;
  hasEarlierUnresolved: boolean;
  rescans: Record<string, Rescan>;
  isNoFacePending: boolean;
  isBanPending: boolean;
  isRescanPending: boolean;
  onToggleNoFace: (account: NonNullable<FaceReviewItem["account"]>) => void;
  onBanFacialScan: (account: NonNullable<FaceReviewItem["account"]>) => void;
  onRescan: (photoId: string) => void;
  onRescanSettled: (photoId: string, task: ImageTask) => void;
  onFocusFace: (faceUuid: string) => void;
  onOpenCluster: (clusterId: string) => void;
  onAssignProfileAccount: (faceUuid: string) => void;
  onAssignFace: (faceUuid: string, target: IdentityTarget, label: string) => void;
  onSkipFaces: (faceUuids: string[]) => void;
  onUnskipFace: (faceUuid: string) => void;
  onHoneypotFace: (faceUuid: string) => void;
  onNext: () => void;
  onGoToNextUnresolved: () => void;
}

export function FaceReviewSidebar({
  item,
  actionableFaces,
  placedIds,
  focusedFace,
  dismissedFilter,
  profileAccountPlaced,
  canGoNext,
  isFetchingNextPage,
  hasEarlierUnresolved,
  rescans,
  isNoFacePending,
  isBanPending,
  isRescanPending,
  onToggleNoFace,
  onBanFacialScan,
  onRescan,
  onRescanSettled,
  onFocusFace,
  onOpenCluster,
  onAssignProfileAccount,
  onAssignFace,
  onSkipFaces,
  onUnskipFace,
  onHoneypotFace,
  onNext,
  onGoToNextUnresolved,
}: FaceReviewSidebarProps) {
  const account = item.account;

  return (
    <div className="flex flex-col gap-4 md:max-h-[calc(100vh-13rem)]">
      {!dismissedFilter && actionableFaces.length > 0 && (
        <Button
          variant="outline"
          size="sm"
          className="w-full"
          onClick={() => onSkipFaces(actionableFaces.map((f) => f.faceUuid))}
          data-testid="button-dismiss-all"
        >
          <SkipForward className="h-4 w-4 mr-1.5" /> Skip all ({actionableFaces.length}){" "}
          <kbd className="ml-1.5 text-[10px] opacity-60">Space</kbd>
        </Button>
      )}

      <div className="flex items-center gap-2">
        {account ? (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-6 shrink-0"
                  title="Account options"
                  data-testid="button-account-menu"
                >
                  <MoreVertical className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-64">
                <DropdownMenuItem
                  disabled={isNoFacePending}
                  onClick={() => onToggleNoFace(account)}
                  data-testid="button-toggle-no-face"
                >
                  <ScanFace className="h-4 w-4 mr-2" />
                  {account.noFace
                    ? "Match faces to this account again"
                    : "This account doesn't have a face"}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={isBanPending}
                  onClick={() => onBanFacialScan(account)}
                  data-testid="button-ban-facial-scan"
                >
                  <Ban className="h-4 w-4 mr-2" />
                  Don't scan this account's photos for faces
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={
                    isRescanPending ||
                    (!!rescans[item.photoId] && !rescans[item.photoId].settled)
                  }
                  onClick={() => onRescan(item.photoId)}
                  data-testid="button-rescan-faces"
                >
                  <RefreshCw className="h-4 w-4 mr-2" />
                  Re-scan faces in this photo
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Avatar className="h-8 w-8">
              {account.imageUrl && (
                <AvatarImage src={account.imageUrl} alt={account.username} />
              )}
              <AvatarFallback>{getInitials(account.username)}</AvatarFallback>
            </Avatar>
            <div className="min-w-0">
              <p className="text-sm font-medium truncate">@{account.username}</p>
              <p className="text-xs text-muted-foreground truncate">
                {contextLine(item)}
                {item.postedAt ? ` · ${new Date(item.postedAt).toLocaleDateString()}` : ""}
              </p>
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{contextLine(item)}</p>
        )}
        {Object.entries(rescans).map(([photoId, rescan]) => (
          <RescanStatus
            key={rescan.taskId}
            rescan={rescan}
            visible={photoId === item.photoId}
            onSettled={(task) => onRescanSettled(photoId, task)}
          />
        ))}
      </div>

      {item.caption && item.kind !== "message" && (
        <p className="text-sm text-muted-foreground line-clamp-2 shrink-0">{item.caption}</p>
      )}

      {item.profileLinkReason && (
        <p className="text-xs text-muted-foreground">{item.profileLinkReason}</p>
      )}

      {item.kind === "profile" &&
        account &&
        !dismissedFilter &&
        !profileAccountPlaced &&
        actionableFaces.length > 1 && (
          <p className="text-sm">@{account.username} is in this picture. Click their face.</p>
        )}

      {actionableFaces.length === 0 && (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">All faces in this photo are resolved.</p>
          {canGoNext && (
            <Button
              variant="secondary"
              size="sm"
              onClick={onNext}
              disabled={isFetchingNextPage}
            >
              {isFetchingNextPage ? "Loading…" : "Next photo"}{" "}
              <ChevronRight className="h-4 w-4 ml-1" />
            </Button>
          )}
          {!canGoNext && hasEarlierUnresolved && (
            <Button variant="outline" size="sm" onClick={onGoToNextUnresolved}>
              Go to next unresolved photo
            </Button>
          )}
        </div>
      )}

      <div className="space-y-4 min-h-0 overflow-y-auto p-0.5 pr-1" data-testid="list-faces">
        {actionableFaces.map((face) => {
          const isFocused = focusedFace === face.faceUuid;

          return (
            <div
              key={face.faceUuid}
              className={cn("rounded-md border p-3 space-y-2", isFocused && "ring-2 ring-primary")}
              onClick={() => onFocusFace(face.faceUuid)}
              data-testid={`row-face-${face.faceUuid}`}
            >
              <div className="flex items-center gap-2">
                <div
                  className="h-9 w-9 rounded overflow-hidden border-2 flex-shrink-0"
                  style={{ borderColor: face.color }}
                >
                  <img
                    src={withImageSize(face.cropUrl, 128)}
                    alt=""
                    className="h-full w-full object-cover"
                  />
                </div>
                <span className="text-xs text-muted-foreground">Face {face.number}</span>
                {face.noise && (
                  <Badge variant="outline" className="text-[10px]">
                    low quality
                  </Badge>
                )}
                {face.cluster && (
                  <button
                    type="button"
                    className="ml-auto text-xs px-2 py-0.5 rounded-full border hover:bg-accent flex items-center gap-1"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenCluster(face.cluster!.id);
                    }}
                    title="Name every face in this cluster at once"
                    data-testid={`chip-cluster-${face.faceUuid}`}
                  >
                    <Users className="h-3 w-3" /> in a cluster of {face.cluster.size}
                  </button>
                )}
              </div>

              {item.kind === "profile" &&
                account &&
                !dismissedFilter &&
                !profileAccountPlaced && (
                  <Button
                    size="sm"
                    variant="secondary"
                    className="w-full justify-start"
                    onClick={(e) => {
                      e.stopPropagation();
                      onAssignProfileAccount(face.faceUuid);
                    }}
                    data-testid={`button-this-is-account-${face.faceUuid}`}
                  >
                    {actionableFaces.length === 1
                      ? `Yes, this is @${account.username}`
                      : `This one is @${account.username}`}
                  </Button>
                )}

              <FaceIdentifyChips
                face={face}
                kind={item.kind}
                suggestions={item.suggestions}
                placedIds={placedIds}
                onAssign={(target, label) => onAssignFace(face.faceUuid, target, label)}
                onSkip={() => onSkipFaces([face.faceUuid])}
                onUnskip={() => onUnskipFace(face.faceUuid)}
                onHoneypot={() => onHoneypotFace(face.faceUuid)}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
