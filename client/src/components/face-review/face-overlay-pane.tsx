import { ChevronLeft, ChevronRight } from "lucide-react";
import { withImageSize } from "@shared/image-size";
import { Button } from "@/components/ui/button";
import { FaceBoxOverlay, type OverlayFace } from "@/components/face-box-overlay";
import type { FaceReviewFace } from "@/components/face-identify-chips";
import type { FaceReviewItem } from "./types";

export interface FaceOverlayPaneProps {
  item: FaceReviewItem;
  index: number;
  totalLoaded: number;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  canGoNext: boolean;
  dismissedFilter: boolean;
  profileAccountPlaced: boolean;
  onAssignProfileAccount: (faceUuid: string) => void;
  onFocusFace: (faceUuid: string) => void;
  onUnassignFace: (face: FaceReviewFace) => void;
  onPrev: () => void;
  onNext: () => void;
}

export function FaceOverlayPane({
  item,
  index,
  totalLoaded,
  hasNextPage,
  isFetchingNextPage,
  canGoNext,
  dismissedFilter,
  profileAccountPlaced,
  onAssignProfileAccount,
  onFocusFace,
  onUnassignFace,
  onPrev,
  onNext,
}: FaceOverlayPaneProps) {
  const overlayFaces: OverlayFace[] = item.faces.map((f) => ({
    key: f.faceUuid,
    box: f.box,
    color: f.color,
    label: f.identified ? f.identified.label : String(f.number),
    variant: f.dismissed ? "muted" : f.identified ? "solid" : "dashed",
    autoScore: f.autoMatchScore,
  }));

  const handleFaceClick = (key: string) => {
    // On a profile picture with several faces, clicking a box picks the account's face.
    const face = item.faces.find((f) => f.faceUuid === key);
    if (
      item.kind === "profile" &&
      !dismissedFilter &&
      !profileAccountPlaced &&
      face &&
      !face.identified &&
      !face.dismissed
    ) {
      onAssignProfileAccount(key);
    } else {
      onFocusFace(key);
    }
  };

  const handleRemove = (key: string) => {
    const face = item.faces.find((f) => f.faceUuid === key);
    if (face?.identified) {
      onUnassignFace(face);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex justify-center">
        <FaceBoxOverlay
          src={withImageSize(item.imageUrl, 1080)}
          width={item.width}
          height={item.height}
          onFaceClick={handleFaceClick}
          className="border rounded-md bg-muted"
          imgClassName="max-h-[calc(100vh-16rem)] w-auto rounded-md"
          faces={overlayFaces}
          onRemove={handleRemove}
        />
      </div>
      <div className="flex items-center justify-between">
        <Button
          variant="outline"
          size="sm"
          onClick={onPrev}
          disabled={index === 0}
          data-testid="button-back"
        >
          <ChevronLeft className="h-4 w-4 mr-1" /> Back
        </Button>
        <span className="text-xs text-muted-foreground">
          {index + 1} of {totalLoaded}
          {hasNextPage ? "+" : ""}
        </span>
        <Button
          variant="outline"
          size="sm"
          onClick={onNext}
          disabled={!canGoNext || isFetchingNextPage}
          data-testid="button-next"
        >
          {isFetchingNextPage ? "Loading…" : "Next"} <ChevronRight className="h-4 w-4 ml-1" />
        </Button>
      </div>
    </div>
  );
}
