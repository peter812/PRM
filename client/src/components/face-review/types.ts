import type { FaceReviewFace, FaceReviewKind, FaceReviewSuggestion } from "@/components/face-identify-chips";

export type FaceReviewItem = {
  photoId: string;
  imageUrl: string;
  width: number | null;
  height: number | null;
  kind: FaceReviewKind;
  postId?: string;
  slide?: number;
  messageId?: string;
  conversationId?: string;
  postedAt?: string;
  caption?: string;
  account: {
    id: string;
    username: string;
    imageUrl: string | null;
    ownerId: string | null;
    ownerName: string | null;
    noFace: boolean;
  } | null;
  faces: FaceReviewFace[];
  suggestions: FaceReviewSuggestion[];
  profileLinkReason?: string;
};

export type Rescan = { taskId: string; settled?: "completed" | "failed" };

export function contextLine(item: FaceReviewItem): string {
  if (item.kind === "story") return "Story";
  if (item.kind === "post") return item.slide !== undefined ? `Slide ${item.slide + 1}` : "Post";
  if (item.kind === "message") return item.caption ? `Conversation: ${item.caption}` : "Message";
  return "Profile image";
}
